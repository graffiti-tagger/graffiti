import path from 'path'
import { checkIntegrity } from './integrity.js'
import { integrityCheckOn } from './integrityChecks.js'
import { getAudioInfo, checkFakeLossless } from './audio-info.js'
import { lookupAcoustID, type AcoustIDMatch } from './acoustid.js'
import { ACOUSTID_APP_KEY } from '../constants.js'
import { musicbrainz, musicbrainzCredentials, normalizeMusicBrainzText, type MBRecording, type MBRelease, type MBReleaseCandidate, type MBReleaseDetail } from '../musicbrainz/client.js'
import { generateFingerprint } from '../fingerprint.js'
import { addEmbeddedArt, findFolderCover } from '../art.js'
import { exactArtSource, fetchExactArt } from './exactArt.js'
import { itunes, type ITunesAlbum } from './itunes.js'
import { driverFor } from '../drivers/index.js'
import { updateTags } from '../tagWriter.js'
import { getDb, getAllTracks } from '../db.js'
import type { Config } from '../config.js'
import { errorDetails, log } from '../eventLog.js'
import { logicalTagKey } from '../tagKeys.js'
import { otherNameKey } from '../drivers/standardTags.js'
import { configRoots, isSymlinkedOut, SYMLINK_OUTSIDE } from '../pathGuard.js'
import { currentSignal, isCancelled, throwIfCancelled } from '../cancel.js'
import { hasFrontCover, healthPolicy, scoreOnceTagged, trackHealth } from './health.js'

export type StepStatus = 'pending' | 'running' | 'ok' | 'warn' | 'error'
// 'cancelled': the job was cancelled before this file finished. Tags written
// before the cancel stay written.
export type FilePhase = 'running' | 'needs-review' | 'done' | 'error' | 'cancelled'

/**
 * `message` is a short sentence for the panel. `detail` is the raw text behind
 * it (a tool's stderr, an HTTP error), shown on request and kept in the event log.
 * `reason` says why a file needs review.
 */
export type ProcessEvent =
  | { path: string; step: string; status: StepStatus; message?: string; detail?: string }
  | { path: string; phase: FilePhase; error?: string; detail?: string; reason?: string; result?: FileResult }

export interface FileResult {
  acoustidMatches: AcoustIDMatch[]
  bestMatch: MBRecording | null
  confidence: number
  /** The mandatory tags (config.tagSettings) the file lacks; cover art is in artPresent. */
  tagIssues: string[]
  artPresent: boolean
  /** The file's health score (pipeline/health.ts); absent when its tags could not be read. */
  health?: number
  /** Its score once a release's tags are written (scoreOnceTagged). */
  healthOnceTagged?: number
  isDuplicate: boolean
  duplicatePath: string | null
  existingTags: Record<string, string>
  mbSearchCandidates: MBReleaseCandidate[]
  /** The fingerprint match is only on releases other than the file's tagged album. */
  albumMismatch?: boolean
  /** Identifier tags the file already had that differ from the match; the file's values were kept. */
  idConflicts?: IdConflict[]
  /** The match is not the recording or release the file's own MusicBrainz IDs name; it needs review. */
  idMismatch?: IdConflict[]
}

export interface IdConflict {
  key: string
  file: string
  match: string
}

/** MusicBrainz IDs a file already has. */
export interface FileIdentifiers {
  recordingIds: string[]
  releaseIds: string[]
  releaseTrackIds: string[]
  releaseGroupIds: string[]
}

/**
 * The file's MusicBrainz IDs. When the standard field is empty, the recording
 * and release IDs under the names older Graffiti versions wrote
 * (MUSICBRAINZ_RECORDINGID, MUSICBRAINZ_RELEASEID) are used instead, so files
 * tagged by those versions still steer the match and are found as
 * duplicates. Those tags are only read: Graffiti fills the standard field.
 */
export function fileIdentifiers(tags: Record<string, unknown>): FileIdentifiers {
  const withOldName = (key: string) => {
    const values = fileValues(tags, key)
    return values.length ? values : fileValues(tags, otherNameKey(key))
  }
  return {
    recordingIds:    withOldName('musicbrainz_recordingid'),
    releaseIds:      withOldName('musicbrainz_releaseid'),
    releaseTrackIds: fileValues(tags, 'musicbrainz_releasetrackid'),
    releaseGroupIds: fileValues(tags, 'musicbrainz_releasegroupid'),
  }
}

/** A library track that already holds this recording. */
export function findLibraryDuplicate<T extends { tags_json: string | null }>(tracks: T[], recordingId: string | null | undefined): T | undefined {
  if (!recordingId) return undefined
  return tracks.find(t => {
    try {
      return fileIdentifiers(JSON.parse(t.tags_json ?? '{}')).recordingIds.includes(recordingId)
    } catch { return false }
  })
}

const NO_IDS: FileIdentifiers = { recordingIds: [], releaseIds: [], releaseTrackIds: [], releaseGroupIds: [] }

/**
 * Put the AcoustID result that holds the file's own recording first, with that
 * recording as its recordingId. Its confidence stays the AcoustID score of
 * that result. Order is unchanged when the file has no recording ID or
 * AcoustID doesn't link the fingerprint to it.
 */
export function rankAcoustIDMatches(
  matches: AcoustIDMatch[],
  fileRecordingIds: string[],
): { matches: AcoustIDMatch[]; usedFileRecording: boolean } {
  for (const [i, m] of matches.entries()) {
    const own = (m.recordingIds ?? []).find(id => fileRecordingIds.includes(id))
    if (own) return { matches: [{ ...m, recordingId: own }, ...matches.filter((_, j) => j !== i)], usedFileRecording: true }
  }
  return { matches, usedFileRecording: false }
}

/**
 * Pick which of a fingerprinted recording's releases applies to this file.
 * The file's own IDs come first: its release ID, then its release track ID,
 * then its release group (the release in it whose title matches the album,
 * or the only one). Otherwise a file with an album tag must match one of the
 * recording's releases by title; if not, the match disagrees with the file
 * (for example a recording reused across a reissue or compilation) and
 * nothing should be written before review. A file without an album tag only
 * gets a release when the recording is on exactly one: MusicBrainz lists
 * releases in no useful order, so the first is often a compilation.
 */
export function chooseReleaseForFile(
  recording: MBRecording,
  existingAlbum: string,
  ids: FileIdentifiers = NO_IDS,
): { release: MBRelease | undefined; agrees: boolean; by?: 'release' | 'release track' | 'release group' | 'album' } {
  const album = normalizeMusicBrainzText(existingAlbum)
  const titled = (r: MBRelease) => !!album && normalizeMusicBrainzText(r.title) === album
  const byRelease = recording.releases.find(r => ids.releaseIds.includes(r.id))
  if (byRelease) return { release: byRelease, agrees: true, by: 'release' }
  const byTrack = recording.releases.find(r => !!r.releaseTrackId && ids.releaseTrackIds.includes(r.releaseTrackId))
  if (byTrack) return { release: byTrack, agrees: true, by: 'release track' }
  const group = recording.releases.filter(r => !!r.releaseGroupId && ids.releaseGroupIds.includes(r.releaseGroupId))
  if (group.length) {
    return { release: group.find(titled) ?? (group.length === 1 ? group[0] : undefined), agrees: true, by: 'release group' }
  }
  if (!album) return { release: recording.releases.length === 1 ? recording.releases[0] : undefined, agrees: true }
  const release = recording.releases.find(titled)
  return release ? { release, agrees: true, by: 'album' } : { release: undefined, agrees: false }
}

/**
 * Where the match is not the recording or release the file's own MusicBrainz
 * IDs name. The release group is only checked when the file has no release ID.
 */
export function identifierMismatch(ids: FileIdentifiers, recording: MBRecording, release: MBRelease | undefined): IdConflict[] {
  const out: IdConflict[] = []
  if (ids.recordingIds.length && !ids.recordingIds.includes(recording.id)) {
    out.push({ key: 'musicbrainz_recordingid', file: ids.recordingIds.join('; '), match: recording.id })
  }
  if (ids.releaseIds.length) {
    if (!release || !ids.releaseIds.includes(release.id)) {
      out.push({ key: 'musicbrainz_releaseid', file: ids.releaseIds.join('; '), match: release?.id ?? '' })
    }
  } else if (ids.releaseGroupIds.length) {
    const groups = release ? [release.releaseGroupId] : recording.releases.map(r => r.releaseGroupId)
    if (!groups.some(g => ids.releaseGroupIds.includes(g))) {
      out.push({ key: 'musicbrainz_releasegroupid', file: ids.releaseGroupIds.join('; '), match: release?.releaseGroupId ?? '' })
    }
  }
  return out
}

/**
 * The release a recording is on, built from that release's tracklist. Used
 * when the file's release is missing from the recording lookup, which lists
 * a limited number of releases. Undefined when the recording isn't on it.
 */
export function releaseFromTracklist(tracklist: MBReleaseDetail, recordingId: string): MBRelease | undefined {
  const track = tracklist.tracks.find(t => t.recordingId === recordingId)
  if (!track) return undefined
  return {
    id: tracklist.id,
    title: tracklist.title,
    date: tracklist.date,
    status: '',
    trackNumber: track.number,
    trackCount: tracklist.tracks.filter(t => t.discNumber === track.discNumber).length,
    discNumber: String(track.discNumber),
    discCount: track.discCount,
    totalTracks: tracklist.tracks.length,
    labelName: null,
    labelCatalogNo: null,
    country: null,
    format: null,
    disambiguation: null,
    releaseGroupId: tracklist.releaseGroupId,
    releaseTrackId: track.trackId,
    albumArtist: tracklist.artist,
  }
}

/** MusicBrainz and AcoustID identifiers for a match. */
function matchIdentifiers(
  match: MBRecording,
  rel: MBRelease | undefined,
  acoustidId: string | undefined,
): Record<string, string> {
  const ids: Record<string, string> = { musicbrainz_recordingid: match.id }
  if (acoustidId) ids.acoustid_id = acoustidId
  if (match.artistId) ids.musicbrainz_artistid = match.artistId
  if (rel?.id) ids.musicbrainz_releaseid = rel.id
  if (rel?.releaseGroupId) ids.musicbrainz_releasegroupid = rel.releaseGroupId
  if (rel?.releaseTrackId) ids.musicbrainz_releasetrackid = rel.releaseTrackId
  return ids
}

/**
 * The file's non-empty values for a tag. The drivers give each tag under one
 * key; tags_json from scans before that may hold another name the drivers
 * accept for it (musicbrainz_albumid for the release ID, for example).
 */
function fileValues(existing: Record<string, unknown>, key: string): string[] {
  const logical = logicalTagKey(key)
  return Object.entries(existing)
    .filter(([k]) => logicalTagKey(k) === logical)
    .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
    .map(v => String(v ?? '').trim())
    .filter(Boolean)
}

/**
 * Tags written to a file whose fingerprint match is confident (step 6b), for
 * inbox imports and library "Fix" alike, without review. Tags only fill
 * gaps: a value already in the file (curated title, full date, track numbers,
 * its own MusicBrainz and AcoustID IDs) is never overwritten, because the
 * match may be another pressing of the same recording, or simply wrong.
 */
export function confidentMatchTags(
  existing: Record<string, unknown>,
  match: MBRecording,
  rel: MBRelease | undefined,
  acoustidId: string | undefined,
): Record<string, string> {
  const isEmpty = (k: string) => fileValues(existing, k).length === 0
  const out: Record<string, string> = {}
  const fill = (k: string, v: string | undefined | null) => { if (v && isEmpty(k)) out[k] = v }
  fill('title', match.title)
  fill('artist', match.artist)
  fill('albumartist', rel?.albumArtist || match.artist)
  fill('album', rel?.title)
  fill('date', rel?.date)
  fill('tracknumber', rel?.trackNumber)
  if (rel?.trackCount) fill('tracktotal', String(rel.trackCount))
  if (rel?.discCount && rel.discCount > 1) { fill('discnumber', rel.discNumber); fill('disctotal', String(rel.discCount)) }
  if (match.genres.length) fill('genre', match.genres.join('; '))
  for (const [k, v] of Object.entries(matchIdentifiers(match, rel, acoustidId))) fill(k, v)
  return out
}

/** Identifier tags in the file whose value differs from the match's. */
export function identifierConflicts(
  existing: Record<string, unknown>,
  match: MBRecording,
  rel: MBRelease | undefined,
  acoustidId: string | undefined,
): IdConflict[] {
  const conflicts: IdConflict[] = []
  for (const [key, value] of Object.entries(matchIdentifiers(match, rel, acoustidId))) {
    const values = fileValues(existing, key)
    if (values.length && !values.includes(value)) conflicts.push({ key, file: values.join('; '), match: value })
  }
  return conflicts
}

/**
 * Whether to fetch and embed cover art for this file's match: only when the
 * match is one that would be written without review (as in step 6b). A wrong
 * low-confidence match would otherwise leave permanent wrong art in the file.
 */
export function shouldFetchCoverArt(
  result: { bestMatch: MBRecording | null; albumMismatch?: boolean; idMismatch?: IdConflict[]; confidence: number; isDuplicate: boolean },
  threshold: number,
): boolean {
  return !!result.bestMatch && !result.albumMismatch && !result.idMismatch?.length && result.confidence >= threshold && !result.isDuplicate
}

/**
 * Shares one release search per artist/album between the tracks of an album.
 * A search that fails is dropped, so a later track searches again.
 */
export function sharedSearch<T>(
  search: (artist: string, album: string) => Promise<T>,
): (artist: string, album: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>()
  return (artist, album) => {
    const key = `${normalizeMusicBrainzText(artist)}\u0000${normalizeMusicBrainzText(album)}`
    let pending = cache.get(key)
    if (!pending) {
      const started = search(artist, album)
      cache.set(key, started)
      // A failed search is not kept: the next track of the album tries again
      started.catch(() => { if (cache.get(key) === started) cache.delete(key) })
      pending = started
    }
    return pending
  }
}

/** AcoustID confidence and the threshold are fractions (0.85); show them as percentages. */
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`

/** Why a processed file is left in the inbox for review, or null when it is ready. */
export function reviewReason(
  result: Pick<FileResult, 'bestMatch' | 'confidence' | 'isDuplicate' | 'duplicatePath' | 'albumMismatch' | 'idMismatch'>,
  threshold: number,
): string | null {
  if (result.isDuplicate) return `the same recording is already in the library at ${result.duplicatePath ?? 'another path'}`
  if (result.idMismatch?.length) {
    return 'the match differs from the file\'s own MusicBrainz IDs: ' + result.idMismatch
      .map(m => `${m.key} is ${m.file} in the file, ${m.match || 'not found'} in the match`).join('; ')
  }
  if (result.albumMismatch) return 'the match is from a different album than the file is tagged with'
  if (!result.bestMatch) return 'no AcoustID/MusicBrainz match was found'
  if (result.confidence < threshold) return `match confidence ${percent(result.confidence)} is below the ${percent(threshold)} threshold`
  return null
}

/** Short reason a file needs review, for the panel; null when it is ready. reviewReason has the full one. */
export function reviewSummary(
  result: Pick<FileResult, 'bestMatch' | 'confidence' | 'isDuplicate' | 'albumMismatch' | 'idMismatch'>,
  threshold: number,
): string | null {
  if (result.isDuplicate) return 'Already in the library'
  if (result.idMismatch?.length) return 'Match differs from the file\'s MusicBrainz IDs'
  if (result.albumMismatch) return 'Match is from a different album'
  if (!result.bestMatch) return 'No match found'
  if (result.confidence < threshold) return `Match confidence ${percent(result.confidence)} is below ${percent(threshold)}`
  return null
}

const MAX_DETAIL = 4000

/**
 * A failed step as a short sentence plus the raw error (message and stderr)
 * as detail. A tool that isn't installed is named, with where to set it.
 */
export function describeFailure(summary: string, err: unknown): { message: string; detail?: string } {
  const e = err as (NodeJS.ErrnoException & { stderr?: string }) | undefined
  const message = (e?.message ?? String(err)).trim()
  const stderr = e?.stderr?.trim()
  // execFile's message already ends with the tool's stderr
  const raw = stderr && !message.includes(stderr) ? `${message}\n${stderr}` : message
  const detail = raw ? (raw.length > MAX_DETAIL ? `${raw.slice(0, MAX_DETAIL - 1)}…` : raw) : undefined
  if (e?.code === 'ENOENT' && e.path && /^spawn /.test(e.message ?? '')) {
    return { message: `${path.basename(e.path)} not found. Check Settings > Backend Tools`, detail }
  }
  return { message: summary, detail }
}

/** Records a processing outcome (and failed or skipped steps) in the event log. */
export function logProcessEvent(event: ProcessEvent, threshold: number): void {
  if ('step' in event) {
    // A step with a detail failed: log it where it is seen, with the raw text
    if (event.status === 'error' || event.detail) {
      log.warn('process', `${event.step}: ${event.message ?? 'failed'}`, { path: event.path, details: event.detail ? { detail: event.detail } : null })
    } else if (event.status !== 'running') log.debug('process', `${event.step}: ${event.status}${event.message ? ` (${event.message})` : ''}`, { path: event.path })
    return
  }
  const r = event.result
  const matched = r?.bestMatch ? `"${r.bestMatch.title}" by ${r.bestMatch.artist} (${percent(r.confidence)})` : null
  if (event.phase === 'done') {
    log.info('process', matched ? `Ready: matched ${matched}` : 'Ready', { path: event.path })
  } else if (event.phase === 'needs-review') {
    log.warn('process', `Left for review: ${r ? reviewReason(r, threshold) ?? 'see the file in the inbox' : 'see the file in the inbox'}`, {
      path: event.path,
      details: matched ? { match: matched, recordingId: r?.bestMatch?.id, ...(r?.idMismatch?.length ? { idMismatch: r.idMismatch } : {}) } : null,
    })
  } else if (event.phase === 'cancelled') {
    log.info('process', 'Stopped: the job was cancelled before this file finished', { path: event.path })
  } else if (event.phase === 'error') {
    log.error('process', `Processing failed: ${event.error ?? 'unknown error'}`, { path: event.path, details: event.detail ? { detail: event.detail } : null })
  }
}

export const CONCURRENCY = 5

/** The picture types embedded in a file; [] (with a warning) when they can't be read. */
export async function embeddedPictureTypes(filePath: string): Promise<number[]> {
  try {
    return await driverFor(filePath).readPictureTypes(filePath)
  } catch (err) {
    log.warn('art', `Could not check for embedded cover art: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return []
  }
}

/** Whether the file has an embedded front cover, by the rule health uses (hasFrontCover). */
export async function hasEmbeddedArt(filePath: string): Promise<boolean> {
  return hasFrontCover(await embeddedPictureTypes(filePath))
}

export async function processFiles(
  filePaths: string[],
  config: Config,
  emit: (event: ProcessEvent) => void
): Promise<void> {
  const report = emit
  emit = event => { logProcessEvent(event, config.acoustidConfidenceThreshold); report(event) }
  const db = getDb()
  const libraryTracks = getAllTracks(db)

  // Determine which pipeline steps to skip based on tag settings
  const ts = config.tagSettings ?? {}
  const policy = healthPolicy(config)
  const skipAcoustid = ['acoustid_id', 'acoustid_fingerprint']
    .every(k => (ts[k] ?? 'optional') === 'ignored')
  const skipMusicbrainz = ['musicbrainz_recordingid', 'musicbrainz_releaseid', 'musicbrainz_artistid', 'musicbrainz_releasegroupid', 'musicbrainz_releasetrackid']
    .every(k => (ts[k] ?? 'optional') === 'ignored')

  const mbCreds = musicbrainzCredentials(config)

  // One MusicBrainz release search per artist/album in this run, shared by
  // every track of the album, instead of one search per track.
  const searchReleases = sharedSearch((artist: string, album: string) =>
    musicbrainz.searchReleases(artist, album, { limit: 10, creds: mbCreds }))

  // Cover art from Apple (itunesArt on, the archive has none): one barcode
  // lookup per release and per barcode in this run, shared by its tracks.
  const releaseBarcodes = new Map<string, Promise<string | null>>()
  const releaseBarcode = (releaseId: string) => {
    let pending = releaseBarcodes.get(releaseId)
    if (!pending) {
      pending = musicbrainz.getRelease(releaseId, mbCreds).then(r => r.barcode ?? null, (e: unknown) => {
        log.debug('process', `No barcode for release ${releaseId}: ${(e as Error).message}`)
        return null
      })
      releaseBarcodes.set(releaseId, pending)
    }
    return pending
  }
  const upcLookups = new Map<string, Promise<ITunesAlbum | null>>()
  const exactArtITunes = {
    lookupUpc: (upc: string, country: string) => {
      const key = `${upc}\u0000${country}`
      let pending = upcLookups.get(key)
      if (!pending) {
        const started = itunes.lookupUpc(upc, country)
        // A failed lookup is not kept: the next track tries again
        started.catch(() => { if (upcLookups.get(key) === started) upcLookups.delete(key) })
        upcLookups.set(key, pending = started)
      }
      return pending
    },
    fetchArtwork: (url: string, size: Parameters<typeof itunes.fetchArtwork>[1]) => itunes.fetchArtwork(url, size),
  }

  const roots = configRoots(config)
  // The job's cancel (see jobs.ts): files not started are left alone, and a
  // file part way through stops at the next step. Tag and art writes finish.
  const signal = currentSignal()
  const checkpoint = () => throwIfCancelled(signal)

  async function processOne(filePath: string): Promise<void> {
    // Callers other than the API (the folder watcher) reach here unchecked.
    // Refuse a symlink to elsewhere whole, before any step writes through it.
    if (await isSymlinkedOut(filePath, roots)) {
      emit({ path: filePath, phase: 'error', error: `Not processed: ${SYMLINK_OUTSIDE}` })
      return
    }
    const result: FileResult = {
      acoustidMatches: [],
      bestMatch: null,
      confidence: 0,
      tagIssues: [],
      artPresent: false,
      isDuplicate: false,
      duplicatePath: null,
      existingTags: {},
      mbSearchCandidates: [],
    }

    try {
      emit({ path: filePath, phase: 'running' })

      // ── 1. Integrity ────────────────────────────────────────────────
      emit({ path: filePath, step: 'integrity', status: 'running' })
      const integrity = await checkIntegrity(filePath, {
        ffprobe: config.bins.ffprobe,
        ffmpeg: config.bins.ffmpeg,
        flac: config.bins.flac,
      }, config.healthChecks)
      // A cancel kills the decode, which looks like a damaged file
      checkpoint()
      if (!integrity.ok) {
        const message = integrity.toolMissing ? integrity.message! : 'The file is damaged or can\'t be decoded'
        const detail = integrity.toolMissing ? undefined : integrity.message
        emit({ path: filePath, step: 'integrity', status: 'error', message, detail })
        emit({ path: filePath, phase: 'error', error: message, detail })
        return
      }
      if (integrity.warnings?.length) emit({ path: filePath, step: 'integrity', status: 'warn', message: integrity.warnings.join('; ') })
      else emit({ path: filePath, step: 'integrity', status: 'ok' })
      checkpoint()

      // ── 2. Audio stream info ────────────────────────────────────────
      emit({ path: filePath, step: 'audio', status: 'running' })
      try {
        const { info, flags } = await getAudioInfo(filePath, config.bins.ffprobe)

        if (integrityCheckOn('fake_lossless', config.healthChecks)) {
          const minDropDb = Number(policy.checks.integrity.fake_lossless?.minDropDb ?? 25)
          const fake = await checkFakeLossless(filePath, config.bins.ffmpeg, { codec: info.codec, minDropDb })
          if (fake.suspicious) flags.push({ id: 'fake_lossless', message: fake.message! })
        }

        const ext = path.extname(filePath).slice(1).toUpperCase()
        const summary = `${ext} · ${(info.sampleRate / 1000).toFixed(1)} kHz`
          + (info.bitDepth ? ` · ${info.bitDepth}-bit` : '')
          + (info.bitrate && !['FLAC', 'WAV', 'AIFF'].includes(ext)
            ? ` · ${Math.round(info.bitrate / 1000)} kbps` : '')

        emit({
          path: filePath, step: 'audio',
          status: flags.length > 0 ? 'warn' : 'ok',
          message: flags.length > 0 ? flags.map(f => f.message).join('; ') : summary,
        })
      } catch (e: unknown) {
        emit({ path: filePath, step: 'audio', status: 'warn', ...describeFailure('Could not read the audio stream', e) })
      }

      checkpoint()
      // ── 3. Fingerprint ──────────────────────────────────────────────
      let fingerprint: string | null = null
      let duration: number | null = null
      if (skipAcoustid) {
        emit({ path: filePath, step: 'fingerprint', status: 'ok', message: 'Skipped: AcoustID tags are ignored' })
      } else {
        emit({ path: filePath, step: 'fingerprint', status: 'running' })
        try {
          const fp = await generateFingerprint(filePath, config.bins.fpcalc)
          fingerprint = fp.fingerprint
          duration = fp.duration
          emit({ path: filePath, step: 'fingerprint', status: 'ok' })
        } catch (e: unknown) {
          emit({ path: filePath, step: 'fingerprint', status: 'warn', ...describeFailure('Could not fingerprint the audio', e) })
        }
      }

      checkpoint()
      // The file's own tags: its MusicBrainz IDs steer which recording and
      // release are chosen; its album is searched and checked against the match.
      const fileTags = await driverFor(filePath).readTags(filePath).catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>
      const fileIds = fileIdentifiers(fileTags)
      const usedIds: string[] = []

      // ── 4. AcoustID ─────────────────────────────────────────────────
      let bestRecordingId: string | null = null

      if (skipAcoustid) {
        emit({ path: filePath, step: 'acoustid', status: 'ok', message: 'Skipped: AcoustID tags are ignored' })
      } else if (fingerprint && duration) {
        emit({ path: filePath, step: 'acoustid', status: 'running' })
        try {
          const ranked = rankAcoustIDMatches(await lookupAcoustID(fingerprint, duration, ACOUSTID_APP_KEY), fileIds.recordingIds)
          const matches = ranked.matches
          result.acoustidMatches = matches
          if (ranked.usedFileRecording) usedIds.push(`recording ${matches[0].recordingId}`)

          if (matches.length === 0) {
            emit({ path: filePath, step: 'acoustid', status: 'warn', message: 'No match found' })
          } else {
            const best = matches[0]
            bestRecordingId = best.recordingId
            result.confidence = best.confidence
            const pct = Math.round(best.confidence * 100)
            emit({
              path: filePath, step: 'acoustid',
              status: best.confidence >= 0.5 ? 'ok' : 'warn',
              message: `${pct}% confidence`,
            })
          }
        } catch (e: unknown) {
          emit({ path: filePath, step: 'acoustid', status: 'warn', ...describeFailure('AcoustID lookup failed', e) })
        }
      } else {
        emit({ path: filePath, step: 'acoustid', status: 'warn', message: 'Skipped: no fingerprint' })
      }

      checkpoint()
      // ── 5. Duplicate check ──────────────────────────────────────────
      emit({ path: filePath, step: 'duplicate', status: 'running' })
      const dupTrack = findLibraryDuplicate(libraryTracks, bestRecordingId)
      if (dupTrack) {
        result.isDuplicate = true
        result.duplicatePath = dupTrack.path
        emit({ path: filePath, step: 'duplicate', status: 'warn', message: `Already in library: ${path.basename(dupTrack.path)}` })
      } else {
        emit({ path: filePath, step: 'duplicate', status: 'ok' })
      }

      // ── 6. MusicBrainz ──────────────────────────────────────────────
      const n = (v: unknown) => String(Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim()
      const searchArtist = n(fileTags['albumartist']) || n(fileTags['artist'])
      const searchAlbum  = n(fileTags['album'])
      let chosenRelease: MBRelease | undefined
      let mbMessage = ''

      if (skipMusicbrainz) {
        emit({ path: filePath, step: 'musicbrainz', status: 'ok', message: 'Skipped: MusicBrainz tags are ignored' })
      } else {
        emit({ path: filePath, step: 'musicbrainz', status: 'running' })
        let message = ''
        let detail: string | undefined
        let status: StepStatus = 'ok'

        // Album search by the file's tags. Runs even when the fingerprint
        // matched, so review always has album-level candidates. Shared per album.
        if (searchArtist || searchAlbum) {
          try {
            result.mbSearchCandidates = await searchReleases(searchArtist, searchAlbum)
          } catch (e: unknown) {
            if (!bestRecordingId) { status = 'warn'; ({ message, detail } = describeFailure('MusicBrainz search failed', e)) }
          }
        }

        if (bestRecordingId) {
          try {
            const recording = await musicbrainz.getRecording(bestRecordingId, mbCreds)
            result.bestMatch = recording
            // The recording lookup lists a limited number of releases. If the
            // file's release isn't among them, ask MusicBrainz for that one
            // release and keep it when it has this recording.
            const ownRelease = fileIds.releaseIds[0]
            if (ownRelease && !recording.releases.some(r => fileIds.releaseIds.includes(r.id))) {
              try {
                const found = releaseFromTracklist(await musicbrainz.getRelease(ownRelease, mbCreds), recording.id)
                if (found) recording.releases.push(found)
              } catch (e: unknown) {
                log.debug('process', `Could not look up the file's release ${ownRelease}: ${(e as Error).message}`, { path: filePath })
              }
            }
            const choice = chooseReleaseForFile(recording, searchAlbum, fileIds)
            chosenRelease = choice.release
            if (choice.release && choice.by && choice.by !== 'album') {
              usedIds.push(`release ${choice.release.id} (by its ${choice.by} ID)`)
            }
            const year = (choice.release ?? recording.releases[0])?.date?.slice(0, 4)
            message = year
              ? `${recording.artist} - ${recording.title} (${year})`
              : `${recording.artist} - ${recording.title}`
            const mismatch = identifierMismatch(fileIds, recording, choice.release)
            if (mismatch.length) {
              result.idMismatch = mismatch
              status = 'warn'
              message += ` — differs from the file's ${mismatch.map(m => m.key).join(', ')}, needs review`
            } else if (!choice.agrees) {
              result.albumMismatch = true
              status = 'warn'
              message += ` — not on "${searchAlbum}", needs review`
            }
            if (usedIds.length) {
              log.info('process', `Used the file's MusicBrainz IDs to pick the match: ${usedIds.join(', ')}`, { path: filePath })
            }
          } catch (e: unknown) {
            status = 'warn'; ({ message, detail } = describeFailure('MusicBrainz lookup failed', e))
          }
        } else if (!message) {
          if (!searchArtist && !searchAlbum) {
            status = 'warn'; message = 'No embedded tags to search'
          } else {
            const count = result.mbSearchCandidates.length
            status = count > 0 ? 'ok' : 'warn'
            message = count > 0 ? `${count} candidate${count !== 1 ? 's' : ''}` : 'No candidates found'
          }
        }
        mbMessage = message
        emit({ path: filePath, step: 'musicbrainz', status, message, detail })
      }

      checkpoint()
      // ── 6b. Write identifier tags for confident matches ─────────────
      // Without this, files that skip manual review never get MB/AcoustID tags.
      // Only when the match agrees with the file's album: a fingerprint that
      // matches the same performance on another release must not overwrite the
      // file's album, year or track numbers before anyone has reviewed it.
      // Nor when it isn't the recording or release the file's own IDs name.
      if (result.bestMatch && !result.albumMismatch && !result.idMismatch?.length && result.confidence >= config.acoustidConfidenceThreshold && !result.isDuplicate) {
        try {
          const rel = chosenRelease
          const match = result.bestMatch
          const acoustidId = result.acoustidMatches[0]?.acoustidId
          const { before } = await updateTags(filePath, existing => confidentMatchTags(existing, match, rel, acoustidId),
            { source: 'tags', reason: 'MusicBrainz tags written for a confident match' })
          // The file's own IDs are kept; say so when the match disagrees with them.
          const conflicts = identifierConflicts(before, match, rel, acoustidId)
          if (conflicts.length) {
            result.idConflicts = conflicts
            const keys = conflicts.map(c => c.key).join(', ')
            emit({ path: filePath, step: 'musicbrainz', status: 'warn', message: `${mbMessage} — kept the file's ${keys} (the match has different values)` })
            log.warn('process', `Match IDs differ from the file's; kept the file's ${keys}`, { path: filePath, details: { conflicts } })
          }
        } catch (e: unknown) {
          emit({ path: filePath, step: 'musicbrainz', status: 'warn', ...describeFailure('Could not write the MusicBrainz tags', e) })
        }
      }

      checkpoint()
      // ── 7. Tag quality ──────────────────────────────────────────────
      // The tags as they are now, after any writes above
      let tagsNow: Record<string, unknown> | undefined
      emit({ path: filePath, step: 'tags', status: 'running' })
      try {
        const driver = driverFor(filePath)
        const tags = await driver.readTags(filePath)
        const norm = (v: unknown): string => {
          if (v == null) return ''
          return String(Array.isArray(v) ? v[0] : v).trim()
        }
        result.existingTags = Object.fromEntries(
          ['title', 'artist', 'albumartist', 'album', 'date', 'tracknumber', 'discnumber']
            .map(k => [k, norm(tags[k])])
        )
        // The release the file is tagged with, so review can show and preselect it
        // and its release group, so review can rank releases in that group next
        const ownIds = fileIdentifiers(tags)
        if (ownIds.releaseIds[0]) result.existingTags.musicbrainz_releaseid = ownIds.releaseIds[0]
        if (ownIds.releaseGroupIds[0]) result.existingTags.musicbrainz_releasegroupid = ownIds.releaseGroupIds[0]
        tagsNow = tags
        // Tags only: art and length are their own steps
        const missing = trackHealth(tags, null, policy).issues.filter(i => i.kind === 'missing_tag').map(i => i.key)
        result.tagIssues = missing
        emit({
          path: filePath, step: 'tags',
          status: missing.length === 0 ? 'ok' : 'warn',
          message: missing.length > 0 ? `Missing: ${missing.join(', ')}` : undefined,
        })
      } catch (e: unknown) {
        emit({ path: filePath, step: 'tags', status: 'warn', ...describeFailure('Could not read the tags', e) })
      }

      checkpoint()
      // ── 8. Cover art ────────────────────────────────────────────────
      let pictureTypes: number[] | null = null
      emit({ path: filePath, step: 'art', status: 'running' })
      try {
        pictureTypes = await embeddedPictureTypes(filePath)
        let hasArt = hasFrontCover(pictureTypes)
        if (!hasArt && chosenRelease && shouldFetchCoverArt(result, config.acoustidConfidenceThreshold)) {
          const rel = chosenRelease
          try {
            // The release's own art, else (iTunes on) Apple's album with its barcode
            const cover = await fetchExactArt({ releaseId: rel.id, releaseGroupId: rel.releaseGroupId }, config,
              { tag: tagsNow?.barcode ?? fileTags.barcode, release: () => releaseBarcode(rel.id) },
              { itunes: exactArtITunes, warn: message => log.warn('process', message, { path: filePath, details: { releaseId: rel.id } }) })
            if (cover) {
              await addEmbeddedArt(filePath, cover.data, cover.mimeType, 3, config.bins)
              hasArt = true
              pictureTypes = [...pictureTypes, 3]
              log.info('process', `Cover art added${cover.source === 'itunes' ? ' from Apple iTunes (barcode match)' : ''}`,
                { path: filePath, details: { source: exactArtSource(cover, rel.id) } })
            }
          } catch (e: unknown) {
            // Cover art is best-effort: processing goes on without it
            log.warn('process', `Cover art not added: ${(e as Error).message}`, { path: filePath, details: { releaseId: rel.id, ...errorDetails(e) } })
          }
        }
        result.artPresent = hasArt
        emit({
          path: filePath, step: 'art',
          status: hasArt ? 'ok' : 'warn',
          message: hasArt ? undefined : 'No embedded cover art',
        })
      } catch (e: unknown) {
        emit({ path: filePath, step: 'art', status: 'warn', ...describeFailure('Could not check the cover art', e) })
      }

      if (tagsNow) {
        // The same facts as Health: the picture types, and a folder cover when that counts
        const album = tagsNow.album === undefined ? null : String(Array.isArray(tagsNow.album) ? tagsNow.album[0] : tagsNow.album)
        const folderCover = policy.folderCover ? (await findFolderCover(path.dirname(filePath), album)) !== null : false
        const health = trackHealth(tagsNow, pictureTypes ? { pictureTypes, folderCover } : { pictureTypes: null, hasCoverArt: result.artPresent, folderCover }, policy)
        result.health = health.score
        result.healthOnceTagged = scoreOnceTagged(health)
      }

      checkpoint()
      // ── Determine final phase ───────────────────────────────────────
      // The same rules as the event log's reason, so the two never disagree
      const reason = reviewSummary(result, config.acoustidConfidenceThreshold)
      emit(reason
        ? { path: filePath, phase: 'needs-review', reason, result }
        : { path: filePath, phase: 'done', result })

    } catch (e: unknown) {
      if (isCancelled(e) || signal?.aborted) {
        emit({ path: filePath, phase: 'cancelled' })
        return
      }
      const { message, detail } = describeFailure('Processing stopped unexpectedly', e)
      emit({ path: filePath, phase: 'error', error: message, detail })
    }
  }

  let idx = 0
  async function worker(): Promise<void> {
    while (idx < filePaths.length && !signal?.aborted) {
      await processOne(filePaths[idx++])
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, filePaths.length) }, worker)
  )
}

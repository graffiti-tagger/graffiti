import path from 'path'
import { checkIntegrity } from './integrity.js'
import { getAudioInfo, checkFakeLossless } from './audio-info.js'
import { lookupAcoustID, type AcoustIDMatch } from './acoustid.js'
import { ACOUSTID_APP_KEY } from '../constants.js'
import { lookupRecording, lookupReleasesTextWithRetry, normalizeMusicBrainzText, type MBRecording, type MBRelease, type MBReleaseCandidate } from './musicbrainz.js'
import { generateFingerprint } from '../fingerprint.js'
import { extractAllFlacArt, extractAllMp3Art, addEmbeddedArt } from '../art.js'
import { fetchCoverArt } from './coverart.js'
import { driverFor } from '../drivers/index.js'
import { getDb, getAllTracks } from '../db.js'
import type { Config } from '../config.js'
import { errorDetails, log } from '../eventLog.js'
import { logicalTagKey } from '../tagKeys.js'
import { configRoots, isSymlinkedOut, SYMLINK_COPY_ONLY } from '../pathGuard.js'

export type StepStatus = 'pending' | 'running' | 'ok' | 'warn' | 'error'
export type FilePhase = 'running' | 'needs-review' | 'done' | 'error'

export type ProcessEvent =
  | { path: string; step: string; status: StepStatus; message?: string }
  | { path: string; phase: FilePhase; error?: string; result?: FileResult }

export interface FileResult {
  acoustidMatches: AcoustIDMatch[]
  bestMatch: MBRecording | null
  confidence: number
  tagIssues: string[]
  artPresent: boolean
  isDuplicate: boolean
  duplicatePath: string | null
  existingTags: Record<string, string>
  mbSearchCandidates: MBReleaseCandidate[]
  /** The fingerprint match is only on releases other than the file's tagged album. */
  albumMismatch?: boolean
  /** Identifier tags the file already had that differ from the match; the file's values were kept. */
  idConflicts?: IdConflict[]
}

export interface IdConflict {
  key: string
  file: string
  match: string
}

/**
 * Pick which of a fingerprinted recording's releases applies to this file.
 * A file with an album tag must match one of the recording's releases by
 * title; otherwise the match disagrees with the file (for example a recording
 * reused across a reissue or compilation) and nothing should be written
 * before review. A file without an album tag only gets a release when the
 * recording is on exactly one: MusicBrainz lists releases in no useful order,
 * so the first is often a compilation.
 */
export function chooseReleaseForFile(
  recording: MBRecording,
  existingAlbum: string,
): { release: MBRelease | undefined; agrees: boolean } {
  const album = normalizeMusicBrainzText(existingAlbum)
  if (!album) return { release: recording.releases.length === 1 ? recording.releases[0] : undefined, agrees: true }
  const release = recording.releases.find(r => normalizeMusicBrainzText(r.title) === album)
  return release ? { release, agrees: true } : { release: undefined, agrees: false }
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
 * The file's non-empty values for a tag, under its own name or another name
 * for the same tag (MUSICBRAINZ_ALBUMID for the release ID, for example).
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
  result: { bestMatch: MBRecording | null; albumMismatch?: boolean; confidence: number; isDuplicate: boolean },
  threshold: number,
): boolean {
  return !!result.bestMatch && !result.albumMismatch && result.confidence >= threshold && !result.isDuplicate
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
  result: Pick<FileResult, 'bestMatch' | 'confidence' | 'isDuplicate' | 'duplicatePath' | 'albumMismatch'>,
  threshold: number,
): string | null {
  if (result.isDuplicate) return `the same recording is already in the library at ${result.duplicatePath ?? 'another path'}`
  if (result.albumMismatch) return 'the match is from a different album than the file is tagged with'
  if (!result.bestMatch) return 'no AcoustID/MusicBrainz match was found'
  if (result.confidence < threshold) return `match confidence ${percent(result.confidence)} is below the ${percent(threshold)} threshold`
  return null
}

/** Records a processing outcome (and failed or skipped steps) in the event log. */
export function logProcessEvent(event: ProcessEvent, threshold: number): void {
  if ('step' in event) {
    if (event.status === 'error') log.warn('process', `${event.step}: ${event.message ?? 'failed'}`, { path: event.path })
    else if (event.status !== 'running') log.debug('process', `${event.step}: ${event.status}${event.message ? ` (${event.message})` : ''}`, { path: event.path })
    return
  }
  const r = event.result
  const matched = r?.bestMatch ? `"${r.bestMatch.title}" by ${r.bestMatch.artist} (${percent(r.confidence)})` : null
  if (event.phase === 'done') {
    log.info('process', matched ? `Ready: matched ${matched}` : 'Ready', { path: event.path })
  } else if (event.phase === 'needs-review') {
    log.warn('process', `Left for review: ${r ? reviewReason(r, threshold) ?? 'see the file in the inbox' : 'see the file in the inbox'}`, {
      path: event.path, details: matched ? { match: matched, recordingId: r?.bestMatch?.id } : null,
    })
  } else if (event.phase === 'error') {
    log.error('process', `Processing failed: ${event.error ?? 'unknown error'}`, { path: event.path })
  }
}

const REQUIRED_TAGS = ['title', 'artist', 'album', 'albumartist', 'tracknumber', 'date']

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

// Returns an acquire function. Each call waits until at least minGapMs has
// passed since the previous call, serialising external API requests across all
// concurrent workers without a sleep on every individual track.
export function makeRateLimiter(minGapMs: number): () => Promise<void> {
  let gate: Promise<void> = Promise.resolve()
  return () => {
    const slot = gate
    gate = slot.then(() => sleep(minGapMs))
    return slot
  }
}

export const CONCURRENCY = 5

export async function hasEmbeddedArt(filePath: string): Promise<boolean> {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  try {
    if (ext === 'flac') return (await extractAllFlacArt(filePath)).length > 0
    if (ext === 'mp3') return (await extractAllMp3Art(filePath)).length > 0
    // OGG and M4A art is not checked yet (see ROADMAP.md); count it as present
    return true
  } catch (err) {
    log.warn('art', `Could not check for embedded cover art: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return false
  }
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
  const skipAcoustid = ['acoustid_id', 'acoustid_fingerprint']
    .every(k => (ts[k] ?? 'optional') === 'ignored')
  const skipMusicbrainz = ['musicbrainz_recordingid', 'musicbrainz_releaseid', 'musicbrainz_artistid', 'musicbrainz_releasegroupid', 'musicbrainz_trackid']
    .every(k => (ts[k] ?? 'optional') === 'ignored')

  const acquireAcoustID = makeRateLimiter(400)
  const acquireMB = makeRateLimiter(config.musicbrainz.username ? 250 : 1100)
  const mbCreds = config.musicbrainz.username
    ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
    : undefined

  // One MusicBrainz release search per artist/album in this run, shared by
  // every track of the album, instead of one search per track.
  const searchReleases = sharedSearch((artist: string, album: string) =>
    lookupReleasesTextWithRetry(artist, album, mbCreds, 10, acquireMB))

  const roots = configRoots(config)

  async function processOne(filePath: string): Promise<void> {
    // Processing writes tags and cover art. A symlink in the inbox points at a
    // file Graffiti must not change, so it is refused whole, not half-processed.
    if (await isSymlinkedOut(filePath, roots)) {
      emit({ path: filePath, phase: 'error', error: `Not processed: processing writes tags to the file, and ${SYMLINK_COPY_ONLY}. Promote it with Copy instead.` })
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
      })
      emit({ path: filePath, step: 'integrity', status: integrity.ok ? 'ok' : 'error', message: integrity.message })
      if (!integrity.ok) {
        emit({ path: filePath, phase: 'error', error: `Integrity check failed${integrity.message ? `: ${integrity.message}` : ''}` })
        return
      }

      // ── 2. Audio stream info ────────────────────────────────────────
      emit({ path: filePath, step: 'audio', status: 'running' })
      try {
        const { info, flags } = await getAudioInfo(filePath, config.bins.ffprobe)

        if (config.fakeLosslessDetection) {
          const fake = await checkFakeLossless(filePath, config.bins.ffmpeg)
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
        emit({ path: filePath, step: 'audio', status: 'warn', message: (e as Error).message })
      }

      // ── 3. Fingerprint ──────────────────────────────────────────────
      let fingerprint: string | null = null
      let duration: number | null = null
      if (skipAcoustid) {
        emit({ path: filePath, step: 'fingerprint', status: 'ok', message: 'Skipped — AcoustID tags ignored' })
      } else {
        emit({ path: filePath, step: 'fingerprint', status: 'running' })
        try {
          const fp = await generateFingerprint(filePath, config.bins.fpcalc)
          fingerprint = fp.fingerprint
          duration = fp.duration
          emit({ path: filePath, step: 'fingerprint', status: 'ok' })
        } catch (e: unknown) {
          emit({ path: filePath, step: 'fingerprint', status: 'warn', message: (e as Error).message })
        }
      }

      // ── 4. AcoustID ─────────────────────────────────────────────────
      let bestRecordingId: string | null = null

      if (skipAcoustid) {
        emit({ path: filePath, step: 'acoustid', status: 'ok', message: 'Skipped — AcoustID tags ignored' })
      } else if (fingerprint && duration) {
        emit({ path: filePath, step: 'acoustid', status: 'running' })
        try {
          const matches = await lookupAcoustID(fingerprint, duration, ACOUSTID_APP_KEY)
          result.acoustidMatches = matches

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
          emit({ path: filePath, step: 'acoustid', status: 'warn', message: (e as Error).message })
        }
        await acquireAcoustID()
      } else {
        emit({ path: filePath, step: 'acoustid', status: 'warn', message: 'Skipped — no fingerprint' })
      }

      // ── 5. Duplicate check ──────────────────────────────────────────
      emit({ path: filePath, step: 'duplicate', status: 'running' })
      const dupTrack = libraryTracks.find(t => {
        if (bestRecordingId) {
          try {
            const tags = JSON.parse(t.tags_json ?? '{}')
            if (tags.musicbrainz_recordingid === bestRecordingId) return true
          } catch { /* ignore */ }
        }
        return false
      })
      if (dupTrack) {
        result.isDuplicate = true
        result.duplicatePath = dupTrack.path
        emit({ path: filePath, step: 'duplicate', status: 'warn', message: `Already in library: ${path.basename(dupTrack.path)}` })
      } else {
        emit({ path: filePath, step: 'duplicate', status: 'ok' })
      }

      // ── 6. MusicBrainz ──────────────────────────────────────────────
      // The file's own tags: used to search MusicBrainz by album and to check
      // that a fingerprint match belongs to the album the file says it's on.
      const n = (v: unknown) => String(Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim()
      const fileTags = await driverFor(filePath).readTags(filePath).catch(() => ({}) as Record<string, unknown>)
      const searchArtist = n((fileTags as Record<string, unknown>)['albumartist']) || n((fileTags as Record<string, unknown>)['artist'])
      const searchAlbum  = n((fileTags as Record<string, unknown>)['album'])
      let chosenRelease: MBRelease | undefined
      let mbMessage = ''

      if (skipMusicbrainz) {
        emit({ path: filePath, step: 'musicbrainz', status: 'ok', message: 'Skipped — MusicBrainz tags ignored' })
      } else {
        emit({ path: filePath, step: 'musicbrainz', status: 'running' })
        let message = ''
        let status: StepStatus = 'ok'

        // Album search by the file's tags. Runs even when the fingerprint
        // matched, so review always has album-level candidates. Shared per album.
        if (searchArtist || searchAlbum) {
          try {
            result.mbSearchCandidates = await searchReleases(searchArtist, searchAlbum)
          } catch (e: unknown) {
            if (!bestRecordingId) { status = 'warn'; message = (e as Error).message }
          }
        }

        if (bestRecordingId) {
          try {
            await acquireMB()
            const recording = await lookupRecording(bestRecordingId, mbCreds)
            result.bestMatch = recording
            const choice = chooseReleaseForFile(recording, searchAlbum)
            chosenRelease = choice.release
            const year = (choice.release ?? recording.releases[0])?.date?.slice(0, 4)
            message = year
              ? `${recording.artist} - ${recording.title} (${year})`
              : `${recording.artist} - ${recording.title}`
            if (!choice.agrees) {
              result.albumMismatch = true
              status = 'warn'
              message += ` — not on "${searchAlbum}", needs review`
            }
          } catch (e: unknown) {
            status = 'warn'; message = (e as Error).message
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
        emit({ path: filePath, step: 'musicbrainz', status, message })
      }

      // ── 6b. Write identifier tags for confident matches ─────────────
      // Without this, files that skip manual review never get MB/AcoustID tags.
      // Only when the match agrees with the file's album: a fingerprint that
      // matches the same performance on another release must not overwrite the
      // file's album, year or track numbers before anyone has reviewed it.
      if (result.bestMatch && !result.albumMismatch && result.confidence >= config.acoustidConfidenceThreshold && !result.isDuplicate) {
        try {
          const rel = chosenRelease
          const driver = driverFor(filePath)
          const existing = await driver.readTags(filePath).catch(() => ({}) as Record<string, string>)
          const acoustidId = result.acoustidMatches[0]?.acoustidId
          await driver.writeTags(filePath, { ...existing as Record<string, string>, ...confidentMatchTags(existing, result.bestMatch, rel, acoustidId) })
          // The file's own IDs are kept; say so when the match disagrees with them.
          const conflicts = identifierConflicts(existing, result.bestMatch, rel, acoustidId)
          if (conflicts.length) {
            result.idConflicts = conflicts
            const keys = conflicts.map(c => c.key).join(', ')
            emit({ path: filePath, step: 'musicbrainz', status: 'warn', message: `${mbMessage} — kept the file's ${keys} (the match has different values)` })
            log.warn('process', `Match IDs differ from the file's; kept the file's ${keys}`, { path: filePath, details: { conflicts } })
          }
        } catch (e: unknown) {
          emit({ path: filePath, step: 'musicbrainz', status: 'warn', message: `Could not write MB tags: ${(e as Error).message}` })
        }
      }

      // ── 7. Tag quality ──────────────────────────────────────────────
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
        const missing = REQUIRED_TAGS.filter(k => !String(tags[k] ?? '').trim())
        result.tagIssues = missing
        emit({
          path: filePath, step: 'tags',
          status: missing.length === 0 ? 'ok' : 'warn',
          message: missing.length > 0 ? `Missing: ${missing.join(', ')}` : undefined,
        })
      } catch (e: unknown) {
        emit({ path: filePath, step: 'tags', status: 'warn', message: (e as Error).message })
      }

      // ── 8. Cover art ────────────────────────────────────────────────
      emit({ path: filePath, step: 'art', status: 'running' })
      try {
        let hasArt = await hasEmbeddedArt(filePath)
        if (!hasArt && chosenRelease && shouldFetchCoverArt(result, config.acoustidConfidenceThreshold)) {
          const rel = chosenRelease
          try {
            const cover = await fetchCoverArt({ releaseId: rel.id, releaseGroupId: rel.releaseGroupId })
            if (cover) {
              await addEmbeddedArt(filePath, cover.data, cover.mimeType, 3, config.bins)
              hasArt = true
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
        emit({ path: filePath, step: 'art', status: 'warn', message: (e as Error).message })
      }

      // ── Determine final phase ───────────────────────────────────────
      const needsReview =
        result.isDuplicate ||
        !!result.albumMismatch ||
        result.confidence < config.acoustidConfidenceThreshold

      emit({ path: filePath, phase: needsReview ? 'needs-review' : 'done', result })

    } catch (e: unknown) {
      emit({ path: filePath, phase: 'error', error: (e as Error).message })
    }
  }

  let idx = 0
  async function worker(): Promise<void> {
    while (idx < filePaths.length) {
      await processOne(filePaths[idx++])
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, filePaths.length) }, worker)
  )
}

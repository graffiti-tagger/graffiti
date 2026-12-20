import path from 'path'
import { formatArtistCredit, lookupReleasesTextWithRetry, normalizeMusicBrainzText, type MBReleaseCandidate } from './musicbrainz.js'
import { fetchCoverArt } from './coverart.js'
import { fetchWithTimeout, MUSICBRAINZ_TIMEOUT_MS } from '../fetchWithTimeout.js'
import { addEmbeddedArt } from '../art.js'
import { driverFor } from '../drivers/index.js'
import { updateTags } from '../tagWriter.js'
import { getDb, getTagPrefs, getTrackByPath, TrackRow } from '../db.js'
import { computeHealth } from './health.js'
import { fileIdentifiers, makeRateLimiter } from './process.js'
import { rescanFile } from '../scanner.js'
import type { Config } from '../config.js'
import { errorDetails, log } from '../eventLog.js'
import { currentSignal, uncancellable } from '../cancel.js'

export type RefetchStep = 'resolve' | 'tags' | 'coverart' | 'health' | 'write'

export type RefetchEvent =
  // 'warn': some files were written and some failed; 'error' covers an album
  // where no file could be written. `failed` lists the files that failed.
  // 'cancelled': the job was cancelled before this album was written; nothing in it changed.
  | { path: string; phase: 'album'; album: string; status: 'running' | 'done' | 'warn' | 'skipped' | 'error' | 'cancelled'; message?: string; failed?: FailedWrite[] }
  | { path: string; step: RefetchStep; status: 'running' | 'ok' | 'warn' | 'error'; message?: string }
  | { path: string; phase: 'done'; album: string; albumartist: string; paths: string[]; healthBefore: number; healthAfter: number; nWritten: number; nSkipped: number; diff: number }

export interface FailedWrite { path: string; error: string }

function inReleaseGroups(candidates: MBReleaseCandidate[], releaseGroupIds: string[]): MBReleaseCandidate[] {
  if (!releaseGroupIds.length) return candidates
  return candidates.filter(c => !!c.releaseGroupId && releaseGroupIds.includes(c.releaseGroupId))
}

/**
 * The release for a manual refetch (no score threshold). Same checks as
 * automatic refetch: exact artist and album, the album's track count, and no
 * tie at the top score. When the files carry a release group ID, only
 * releases in that group are considered.
 */
export function findExactReleaseCandidate(
  candidates: MBReleaseCandidate[],
  artist: string,
  album: string,
  trackCount: number,
  releaseGroupIds: string[] = []
): MBReleaseCandidate | undefined {
  return findConfidentReleaseCandidate(inReleaseGroups(candidates, releaseGroupIds), artist, album, trackCount, -Infinity)
}

/** Why findExactReleaseCandidate found nothing. */
export function explainExactRejection(
  candidates: MBReleaseCandidate[], artist: string, album: string, trackCount: number, releaseGroupIds: string[] = []
): string {
  if (!candidates.length) return 'No MusicBrainz search results'
  const inGroup = inReleaseGroups(candidates, releaseGroupIds)
  if (!inGroup.length) return `No search result is in the release group the files are tagged with (release group ${releaseGroupIds.join(', ')})`
  const named = inGroup.filter(c =>
    normalizeMusicBrainzText(c.title) === normalizeMusicBrainzText(album) &&
    normalizeMusicBrainzText(c.artist) === normalizeMusicBrainzText(artist)
  )
  if (!named.length) return 'No exact artist and album match'
  return explainReleaseRejection(named, artist, album, trackCount, -Infinity)
}

export function findConfidentReleaseCandidate(
  candidates: MBReleaseCandidate[], artist: string, album: string, trackCount: number, minScore: number
): MBReleaseCandidate | undefined {
  const matches = candidates.filter(candidate =>
    Number.isFinite(candidate.score) && candidate.score > minScore && candidate.score <= 100 &&
    candidate.totalTracks === trackCount &&
    normalizeMusicBrainzText(candidate.title) === normalizeMusicBrainzText(album) &&
    normalizeMusicBrainzText(candidate.artist) === normalizeMusicBrainzText(artist)
  ).sort((a, b) => b.score - a.score)
  // Equally good matches are usually different pressings of the same album
  // (CD, remaster, vinyl). Picking one would write the wrong release's IDs,
  // date, label and cover, so leave the album for review instead.
  if (matches.length > 1 && matches[1].score === matches[0].score) return undefined
  return matches[0]
}

export function explainReleaseRejection(
  candidates: MBReleaseCandidate[], artist: string, album: string, trackCount: number, minScore: number
): string {
  if (!candidates.length) return 'No MusicBrainz search results'
  const scored = candidates.filter(c => Number.isFinite(c.score) && c.score > minScore && c.score <= 100)
  if (!scored.length) return `No search score above ${minScore}%`
  const named = scored.filter(c =>
    normalizeMusicBrainzText(c.title) === normalizeMusicBrainzText(album) &&
    normalizeMusicBrainzText(c.artist) === normalizeMusicBrainzText(artist)
  )
  if (!named.length) return 'No exact artist and album match above the search score threshold'
  const complete = named.filter(c => c.totalTracks === trackCount)
  if (!complete.length) return `No exact match with ${trackCount} tracks`
  const top = Math.max(...complete.map(c => c.score))
  const tied = complete.filter(c => c.score === top).length
  return `${tied} equally good releases; choose the release manually`
}

export function preserveMorePreciseDate(existing: string | undefined, proposed: string): string {
  const precision = (date: string) => /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(date) ? date.length : 0
  return existing && precision(existing) > precision(proposed) ? existing : proposed
}

function firstStr(tags: Record<string, unknown>, key: string): string | null {
  const v = tags[key]
  if (v == null) return null
  return Array.isArray(v) ? (v[0] ?? null) : String(v)
}

interface ReleaseDetails {
  id: string
  title: string
  date: string
  releaseGroupId: string
  albumArtist: string
  labelName: string | null
  labelCatalogNo: string | null
  country: string | null
  totalTracks: number
}

interface AlbumGroup {
  releaseId: string | null
  releaseIds: string[]
  releaseGroupIds: string[]
  albumartist: string
  album: string
  paths: string[]
  tracks: TrackRow[]
}

export function groupByAlbum(tracks: TrackRow[]): AlbumGroup[] {
  const byName = new Map<string, AlbumGroup>()

  for (const t of tracks) {
    let tags: Record<string, unknown> = {}
    try { tags = JSON.parse(t.tags_json || '{}') } catch { /* keep empty */ }
    // Read through the canonical keys (Picard's MUSICBRAINZ_ALBUMID too)
    const ids = fileIdentifiers(tags)
    const albumartist = t.albumartist || t.artist || 'Unknown Artist'
    const album = t.album || 'Unknown Album'

    // Same names in different folders are different copies (or different
    // albums, like Weezer's self-titled ones): keep them apart.
    const key = `${path.dirname(t.path)}\u0000${albumartist}\u0000${album}`
    let group = byName.get(key)
    if (!group) {
      group = {
        releaseId: null,
        releaseIds: [],
        releaseGroupIds: [],
        albumartist,
        album,
        paths: [],
        tracks: [],
      }
      byName.set(key, group)
    }
    for (const releaseId of ids.releaseIds) {
      if (group.releaseIds.includes(releaseId)) continue
      group.releaseIds.push(releaseId)
      if (!group.releaseId) group.releaseId = releaseId
    }
    for (const id of ids.releaseGroupIds) {
      if (!group.releaseGroupIds.includes(id)) group.releaseGroupIds.push(id)
    }
    group.paths.push(t.path)
    group.tracks.push(t)
  }

  return [...byName.values()]
}

async function fetchReleaseDetails(
  releaseId: string,
  creds: { username: string; password: string } | undefined,
  acquireMB: () => Promise<void>
): Promise<ReleaseDetails | null> {
  const headers: Record<string, string> = {
    'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
    Accept: 'application/json',
  }
  if (creds?.username && creds?.password) {
    headers['Authorization'] = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  }
  await acquireMB()
  const res = await fetchWithTimeout(
    `https://musicbrainz.org/ws/2/release/${releaseId}?inc=artist-credits+release-groups+labels+media&fmt=json`,
    { headers }, MUSICBRAINZ_TIMEOUT_MS, { source: 'musicbrainz' }
  )
  // null only when MusicBrainz has no such release; other failures throw
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`MusicBrainz HTTP ${res.status} for release ${releaseId}`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rel: any = await res.json()

  const ac: any[] = rel['artist-credit'] ?? []
  const albumArtist = formatArtistCredit(ac)

  const labelInfo: any[] = rel['label-info'] ?? []
  const firstLabel = labelInfo.find((li: any) => li.label?.name)
  const labelName = firstLabel?.label?.name ?? null
  const labelCatalogNo = firstLabel?.['catalog-number'] ?? null

  return {
    id: rel.id,
    title: rel.title ?? '',
    date: rel.date ?? '',
    releaseGroupId: rel['release-group']?.id ?? '',
    albumArtist,
    labelName,
    labelCatalogNo,
    country: rel.country ?? null,
    totalTracks: (rel.media ?? []).reduce((s: number, m: any) => s + (m['track-count'] ?? 0), 0),
  }
}

interface RefetchResult {
  album: string
  albumartist: string
  releaseId: string | null
  healthBefore: number
  healthAfter: number
  nWritten: number
  nSkipped: number
  diff: number
  skippedPaths: string[]
  error?: string
}

export async function refetchAlbums(
  filePaths: string[],
  config: Config,
  emit: (event: RefetchEvent) => void,
  dryRun = false,
  minScore?: number,
  opts: { onProgress?: (doneAlbums: number, totalAlbums: number) => void } = {},
): Promise<RefetchResult[]> {
  // The job's cancel (see jobs.ts) stops before the next album, or before
  // the current album's files are written; an album being written finishes.
  const signal = currentSignal()
  const db = getDb()
  const ts = config.tagSettings ?? {}
  const creds = config.musicbrainz?.username
    ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
    : undefined

  // Rate limit MusicBrainz: 1 req/s anonymous, 250ms authenticated
  const acquireMB = makeRateLimiter(creds ? 250 : 1100)

  // Load current DB rows for all paths
  const rows: TrackRow[] = []
  for (const p of filePaths) {
    const row = getTrackByPath(db, p)
    if (row) rows.push(row)
  }

  const groups = groupByAlbum(rows)
  const results: RefetchResult[] = []
  opts.onProgress?.(0, groups.length)

  for (const group of groups) {
    if (signal?.aborted) break
    emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'running' })

    let result: RefetchResult = {
      album: group.album,
      albumartist: group.albumartist,
      releaseId: group.releaseId,
      healthBefore: 100,
      healthAfter: 100,
      nWritten: 0,
      nSkipped: 0,
      diff: 0,
      skippedPaths: [],
    }

    try {
      // ── Step 1: resolve MusicBrainz release ─────────────────────────
      emit({ path: group.paths[0], step: 'resolve', status: 'running' })

      let release: ReleaseDetails | null = null
      let resolveMessage = minScore === undefined ? 'No MusicBrainz release found' : 'No MusicBrainz release found above the score threshold'

      // Try every release ID seen in this album group (tracks from different
      // pressings of the same album may carry different MusicBrainz release IDs).
      // A release ID already in the tags (e.g. from Picard) beats any search,
      // in automatic mode too.
      for (const rid of group.releaseIds) {
        try {
          release = await fetchReleaseDetails(rid, creds, acquireMB)
          if (release) break
          log.warn('refetch', `Release ${rid} from the tags is not on MusicBrainz`, { path: group.paths[0] })
        } catch (e) {
          // try the next release ID
          log.warn('refetch', `Could not fetch release ${rid}: ${(e as Error).message}`, { path: group.paths[0], details: errorDetails(e) })
        }
      }

      // Fall back to a text search when no stored release ID resolved.
      if (!release && (minScore !== undefined || group.releaseIds.length === 0)) {
        // (automatic mode still searches when stored IDs don't resolve)
        try {
          const candidates = await lookupReleasesTextWithRetry(group.albumartist, group.album, creds, minScore === undefined ? 10 : 100, acquireMB)
          const best = minScore === undefined
            ? findExactReleaseCandidate(candidates, group.albumartist, group.album, group.tracks.length, group.releaseGroupIds)
            : findConfidentReleaseCandidate(candidates, group.albumartist, group.album, group.tracks.length, minScore)
          if (best) {
            try {
              release = await fetchReleaseDetails(best.id, creds, acquireMB)
              if (!release) resolveMessage = `MusicBrainz release ${best.id} not found`
            } catch (e) {
              resolveMessage = `Could not fetch MusicBrainz release details: ${(e as Error).message}`
            }
          } else {
            resolveMessage = minScore === undefined
              ? explainExactRejection(candidates, group.albumartist, group.album, group.tracks.length, group.releaseGroupIds)
              : explainReleaseRejection(candidates, group.albumartist, group.album, group.tracks.length, minScore)
          }
        } catch (e) {
          resolveMessage = `MusicBrainz search failed: ${(e as Error).message}`
        }
      }

      if (signal?.aborted) {
        emit({ path: group.paths[0], step: 'resolve', status: 'warn', message: 'Cancelled' })
        emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'cancelled', message: 'Cancelled before any file was written' })
        break
      }

      if (!release) {
        emit({ path: group.paths[0], step: 'resolve', status: 'error', message: resolveMessage })
        result.skippedPaths = group.paths
        result.nSkipped = group.paths.length
        emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'skipped', message: resolveMessage })
        results.push(result)
        opts.onProgress?.(results.length, groups.length)
        continue
      }

      emit({ path: group.paths[0], step: 'resolve', status: 'ok', message: release.title })

      // ── Step 2: build proposed tags from release ─────────────────────
      emit({ path: group.paths[0], step: 'tags', status: 'running' })

      const releaseDate = release.date || ''
      const proposedTags: Record<string, string> = {
        album: release.title,
        albumartist: release.albumArtist || group.albumartist,
        date: releaseDate,
      }
      if (release.labelName) proposedTags.label = release.labelName
      if (release.labelCatalogNo) proposedTags.catalognumber = release.labelCatalogNo

      emit({ path: group.paths[0], step: 'tags', status: 'ok' })

      // ── Step 3: cover art ───────────────────────────────────────────
      emit({ path: group.paths[0], step: 'coverart', status: 'running' })

      let coverFetched = false
      const coverEmbeddedPaths = new Set<string>()
      const coverFailedPaths: string[] = []
      let cover: Awaited<ReturnType<typeof fetchCoverArt>> = null
      try {
        cover = await fetchCoverArt(
          { releaseId: release.id, releaseGroupId: release.releaseGroupId || null },
          '-1200'
        )
      } catch (e) {
        if (!signal?.aborted) emit({ path: group.paths[0], step: 'coverart', status: 'warn', message: (e as Error).message })
      }
      if (signal?.aborted) {
        emit({ path: group.paths[0], step: 'coverart', status: 'warn', message: 'Cancelled' })
        emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'cancelled', message: 'Cancelled before any file was written' })
        break
      }
      // From here the album is written in full, even if the job is cancelled
      await uncancellable(async () => {
        if (cover) {
          coverFetched = true
          if (!dryRun) {
            for (const p of group.paths) {
              try {
                await addEmbeddedArt(p, cover.data, cover.mimeType, 3, config.bins)
                coverEmbeddedPaths.add(p)
              } catch (e) {
                coverFailedPaths.push(p)
                emit({ path: p, step: 'coverart', status: 'warn', message: 'Cover art embedding failed: ' + (e as Error).message })
              }
            }
          }
        }
        const coverStatus = coverFetched && (dryRun || coverFailedPaths.length === 0) ? 'ok' : 'warn'
        const coverMessage = !coverFetched
          ? 'No cover art found'
          : dryRun
            ? 'Cover art found (preview)'
            : coverFailedPaths.length > 0
              ? 'Cover art embedded for ' + coverEmbeddedPaths.size + '/' + group.paths.length + ' tracks; ' + coverFailedPaths.length + ' failed'
              : 'Cover art embedded'
        emit({ path: group.paths[0], step: 'coverart', status: coverStatus, message: coverMessage })

        // ── Step 4 & 5: write tags + recompute health ───────────────────
        emit({ path: group.paths[0], step: 'write', status: 'running' })

        let nWritten = 0
        let nSkipped = 0
        const skippedPaths: string[] = []
        const failed: FailedWrite[] = []

        for (const t of group.tracks) {
          try {
            let tags: Record<string, unknown> = {}
            try { tags = JSON.parse(t.tags_json || '{}') } catch { /* keep empty */ }

            // Merge proposed album-level tags
            const merged = { ...tags }
            const changes: Record<string, string> = {}
            const prefs = minScore === undefined ? new Set<string>() : (getTagPrefs(db, [t.path]).get(t.path) ?? new Set<string>())
            for (const [k, v] of Object.entries(proposedTags)) {
              if (v === '' || v === null || v === undefined || prefs.has(k)) continue
              const existing = firstStr(tags, k) ?? undefined
              changes[k] = k === 'date' ? preserveMorePreciseDate(existing, v) : v
            }

            // Ensure MusicBrainz IDs are present
            if (release.id) changes.musicbrainz_releaseid = release.id
            if (release.releaseGroupId) changes.musicbrainz_releasegroupid = release.releaseGroupId
            Object.assign(merged, changes)

            const tagsJson = JSON.stringify(merged)

            // Health before (from existing DB row)
            const hasCoverArtBefore = t.has_cover_art === 1
            const healthBefore = computeHealth(t.tags_json, hasCoverArtBefore, ts)
            result.healthBefore = Math.min(result.healthBefore, healthBefore)

            if (!dryRun) {
              const { after: written } = await updateTags(t.path, changes, { source: 'tags', reason: 'Tags written from MusicBrainz (refetch)' })

              // Verify the tags were actually persisted
              const persisted = Object.entries(changes).every(([k, v]) => {
                const got = written[k]
                if (got == null) return false
                return Array.isArray(got) ? got.includes(v) : String(got) === v
              })
              if (!persisted) {
                throw new Error(`Tags not persisted for ${t.path}`)
              }
              await rescanFile(t.path, driverFor(t.path))
            }

            // Health after
            const hasCoverArtAfter = (dryRun && coverFetched) || coverEmbeddedPaths.has(t.path) || t.has_cover_art === 1
            const healthAfter = computeHealth(tagsJson, hasCoverArtAfter, ts)
            result.healthAfter = Math.min(result.healthAfter, healthAfter)

            nWritten++
          } catch (e) {
            nSkipped++
            skippedPaths.push(t.path)
            failed.push({ path: t.path, error: (e as Error).message })
            emit({ path: t.path, step: 'write', status: 'error', message: (e as Error).message })
          }
        }

        result.nWritten = nWritten
        result.nSkipped = nSkipped
        if (nWritten === 0) { result.healthBefore = 0; result.healthAfter = 0 }
        result.skippedPaths = skippedPaths
        result.diff = result.healthAfter - result.healthBefore

        const total = group.tracks.length
        if (nWritten === 0 && nSkipped > 0) {
          // Nothing was written: the album failed, whatever the earlier steps did.
          const message = `No files written: ${nSkipped} of ${total} failed`
          result.error = message
          emit({ path: group.paths[0], step: 'write', status: 'error', message })
          emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'error', message, failed })
        } else if (nSkipped > 0) {
          const message = `${nWritten} of ${total} files written; ${nSkipped} failed`
          emit({ path: group.paths[0], step: 'write', status: 'warn', message })
          emit({ path: group.paths[0], phase: 'done', album: group.album, albumartist: group.albumartist, paths: group.paths, healthBefore: result.healthBefore, healthAfter: result.healthAfter, nWritten, nSkipped, diff: result.diff })
          emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'warn', message, failed })
        } else {
          emit({ path: group.paths[0], step: 'write', status: 'ok', message: `${nWritten} written, ${nSkipped} skipped` })
          emit({ path: group.paths[0], phase: 'done', album: group.album, albumartist: group.albumartist, paths: group.paths, healthBefore: result.healthBefore, healthAfter: result.healthAfter, nWritten, nSkipped, diff: result.diff })
          emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'done' })
        }
      })

    } catch (e) {
      emit({ path: group.paths[0], phase: 'album', album: group.album, status: 'error', message: (e as Error).message })
    }

    results.push(result)
    opts.onProgress?.(results.length, groups.length)
  }

  return results
}

/**
 * Event log entries for a refetch run: skipped and failed albums, albums
 * where only some files were written, and (outside dry runs) albums that
 * were written in full.
 */
export function logRefetchEvent(event: RefetchEvent, dryRun: boolean): void {
  if (!('phase' in event)) return
  if (event.phase === 'album' && (event.status === 'skipped' || event.status === 'error' || event.status === 'warn')) {
    const outcome = event.status === 'error' ? 'failed' : event.status === 'skipped' ? 'skipped' : 'partly written'
    log[event.status === 'error' ? 'error' : 'warn']('refetch', `${event.album || 'Album'} ${outcome}${event.message ? `: ${event.message}` : ''}`, {
      path: event.path || null,
      details: event.failed?.length ? { failed: event.failed } : null,
    })
  } else if (event.phase === 'done' && !dryRun && event.nSkipped === 0) {
    log.info('refetch', `${event.albumartist} - ${event.album}: ${event.nWritten} written, ${event.nSkipped} skipped`, { path: path.dirname(event.paths[0] ?? event.path) })
  }
}

// The routes behind the release picker: candidates for an album (fingerprint
// lookup plus the album's own release), the album search, the tag preview
// for one release, and writing the chosen tags. Dependencies are passed in
// so tests can mock MusicBrainz, AcoustID and the files.
import path from 'path'
import type { FastifyPluginAsync } from 'fastify'
import type { MusicBrainzClient, MusicBrainzCredentials, MBRelease } from '../musicbrainz/client.js'
import { MusicBrainzNotFoundError } from '../musicbrainz/client.js'
import type { AcoustIDMatch } from '../pipeline/acoustid.js'
import { fileIdentifiers, rankAcoustIDMatches } from '../pipeline/process.js'
import { previewRelease } from '../musicbrainz/releasePreview.js'
import { blockedReadOnlyKeys, upsertTagPrefs, deleteTagPrefs } from '../db.js'
import type { TagMap } from '../drivers/index.js'
import { HttpError } from '../httpError.js'
import { errorDetails } from '../eventLog.js'
import { startJob, type JobHandle } from '../jobs.js'
import { throwIfCancelled } from '../cancel.js'
import { conflictReply } from './sse.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { object, pathList, pathString, shortString, tagMap, MAX_PATHS, MAX_TAG_KEY_LENGTH } from './schemas.js'

export interface MusicBrainzRouteDeps extends CoreDeps, Pick<TagIoDeps, 'updateTags' | 'rescanFile'> {
  musicbrainz: Pick<MusicBrainzClient, 'getRecording' | 'getRelease' | 'searchReleases'>
  credentials: () => Promise<MusicBrainzCredentials | undefined>
  fingerprint: (filePath: string) => Promise<{ fingerprint: string; duration: number }>
  acoustid: (fingerprint: string, duration: number) => Promise<AcoustIDMatch[]>
  /** The file's tags as the driver reads them. */
  readTags: (filePath: string) => Promise<Record<string, unknown>>
  /** Saved tag preferences: tags the user chose to keep. */
  tagPrefs: (paths: string[]) => Map<string, Set<string>>
}

/** The track's title, or its file name, for progress. */
function trackName(tags: Record<string, unknown>, filePath: string): string {
  const title = tags.title
  const value = Array.isArray(title) ? title[0] : title
  return typeof value === 'string' && value.trim() ? value.trim() : path.basename(filePath)
}

/** At most this many of the album's own releases are looked up directly. */
const MAX_OWN_RELEASES = 3

const mbid = { type: 'string', minLength: 1, maxLength: 100 } as const
const nullableId = { type: ['string', 'null'], maxLength: 100 } as const
const tagPref = object({ path: pathString, tagKey: { type: 'string', minLength: 1, maxLength: MAX_TAG_KEY_LENGTH } }, ['path', 'tagKey'])
const tagPrefs = { type: 'array', maxItems: MAX_PATHS * 10, items: tagPref } as const

const previewBody = object({
  releaseId: mbid,
  paths: pathList,
  matches: {
    type: 'array',
    maxItems: MAX_PATHS,
    items: object({ path: pathString, recordingId: nullableId, acoustidId: nullableId }, ['path']),
  },
}, ['releaseId', 'paths'])

const applyBody = object({
  writes: { type: 'array', maxItems: MAX_PATHS, items: object({ path: pathString, tags: tagMap }, ['path']) },
  prefsToSet: tagPrefs,
  prefsToClear: tagPrefs,
})

export const musicbrainzRoutes: FastifyPluginAsync<MusicBrainzRouteDeps> = async (app, deps) => {
  const log = deps.log
  const readTagsSafe = async (filePath: string) => {
    try { return await deps.readTags(filePath) } catch (err) {
      log.debug('musicbrainz', `Could not read tags: ${(err as Error).message}`, { path: filePath })
      return {}
    }
  }

  // Candidates for an album: each file's fingerprint → AcoustID → recording
  // and the releases it is on, steered by the file's own recording ID; plus
  // the album's own releases (from the files' release IDs) when no recording
  // lookup listed them.
  //
  // A job: 202 at once; the candidates are the job's result. Its events say
  // which step it is on, for the release picker to show:
  //   { stage: 'track', step: 'fingerprint' | 'acoustid' | 'musicbrainz', index, total, path, name }
  //   { stage: 'releases', index, total }
  // A cancel stops before the next track or request.
  const lookupCandidates = async (filePaths: string[], job: JobHandle) => {
    const creds = await deps.credentials()
    const fileReleaseIds: string[] = []
    const fileReleaseGroupIds: string[] = []
    const add = (list: string[], ids: string[]) => { for (const id of ids) if (!list.includes(id)) list.push(id) }
    const total = filePaths.length
    job.progress(0, total)

    const perPath = []
    for (const [i, filePath] of filePaths.entries()) {
      throwIfCancelled(job.signal)
      const tags = await readTagsSafe(filePath)
      const ids = fileIdentifiers(tags)
      add(fileReleaseIds, ids.releaseIds)
      add(fileReleaseGroupIds, ids.releaseGroupIds)
      const name = trackName(tags, filePath)
      const step = (s: 'fingerprint' | 'acoustid' | 'musicbrainz') => {
        throwIfCancelled(job.signal)
        job.emit({ stage: 'track', step: s, index: i + 1, total, path: filePath, name })
      }
      const entry = {
        path: filePath,
        acoustidId: null as string | null,
        recordingId: null as string | null,
        artistId: null as string | null,
        recordingTitle: null as string | null,
        recordingArtist: null as string | null,
        releases: [] as MBRelease[],
        error: undefined as string | undefined,
      }
      try {
        step('fingerprint')
        const fp = await deps.fingerprint(filePath)
        step('acoustid')
        // The AcoustID result holding the file's own recording goes first
        const { matches } = rankAcoustIDMatches(await deps.acoustid(fp.fingerprint, fp.duration), ids.recordingIds)
        entry.acoustidId = matches[0]?.acoustidId ?? null
        if (matches[0]?.recordingId) {
          step('musicbrainz')
          const recording = await deps.musicbrainz.getRecording(matches[0].recordingId, creds)
          Object.assign(entry, {
            recordingId: recording.id,
            artistId: recording.artistId,
            recordingTitle: recording.title,
            recordingArtist: recording.artist,
            releases: recording.releases,
          })
        }
      } catch (err) {
        if (job.signal.aborted) throw err
        log.warn('musicbrainz', `Lookup failed: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
        entry.error = (err as Error).message
      }
      perPath.push(entry)
      job.progress(i + 1)
    }

    // A recording lookup lists a limited number of releases, and nothing
    // when the fingerprint didn't match: look up the album's own release
    // (one request each) so it can be offered and ranked first.
    const listed = new Set(perPath.flatMap(p => p.releases.map(r => r.id)))
    const albumReleases = []
    const own = fileReleaseIds.filter(id => !listed.has(id)).slice(0, MAX_OWN_RELEASES)
    for (const [i, releaseId] of own.entries()) {
      throwIfCancelled(job.signal)
      job.emit({ stage: 'releases', index: i + 1, total: own.length })
      try {
        const r = await deps.musicbrainz.getRelease(releaseId, creds)
        albumReleases.push({
          id: r.id, title: r.title, artist: r.artist, date: r.date, country: r.country, status: r.status,
          releaseGroupId: r.releaseGroupId, totalTracks: r.totalTracks, discCount: r.discCount,
        })
      } catch (err) {
        if (job.signal.aborted) throw err
        if (!(err instanceof MusicBrainzNotFoundError)) {
          log.warn('musicbrainz', `Could not look up the album's release ${releaseId}: ${(err as Error).message}`, { path: filePaths[0] })
        }
      }
    }

    return { perPath, albumReleases, fileReleaseIds, fileReleaseGroupIds, totalPaths: filePaths.length }
  }

  app.post<{ Body: { paths: string[] } }>('/api/library/musicbrainz/lookup', {
    schema: { body: object({ paths: pathList }, ['paths']) },
  }, async (req, reply) => {
    const { paths: filePaths } = req.body
    await deps.guardPaths(filePaths)
    const n = filePaths.length
    try {
      const { job } = startJob({
        kind: 'lookup', label: `MusicBrainz lookup (${n} track${n === 1 ? '' : 's'})`, paths: filePaths, access: 'read', unit: 'tracks',
      }, async job => {
        try {
          return await lookupCandidates(filePaths, job)
        } catch (err) {
          if (job.signal.aborted) throw err
          throw HttpError.wrap(err, 'musicbrainz', { message: 'MusicBrainz lookup failed' })
        }
      })
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // Album search by artist and album name
  app.post<{ Body: { artist?: string; album?: string } }>('/api/library/musicbrainz/search', {
    schema: { body: object({ artist: shortString, album: shortString }) },
  }, async (req, reply) => {
    const { artist, album } = req.body
    if (!artist && !album) { reply.code(400); return { error: 'artist or album required' } }
    try {
      const releases = await deps.musicbrainz.searchReleases(artist ?? '', album ?? '', { limit: 25, creds: await deps.credentials() })
      return { releases }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'MusicBrainz search failed', details: { artist, album } })
    }
  })

  // The tags one release would give each file, next to the file's current
  // values. Read-only. Files are matched to tracks by recording (`matches`
  // from a fingerprint, or the file's own recording ID), disc/track number or
  // title, never by list order.
  app.post<{ Body: {
    releaseId: string
    paths: string[]
    matches?: Array<{ path: string; recordingId?: string | null; acoustidId?: string | null }>
  } }>('/api/library/musicbrainz/preview', { schema: { body: previewBody } }, async req => {
    const { releaseId, paths: filePaths, matches } = req.body
    await deps.guardPaths(filePaths)
    try {
      const release = await deps.musicbrainz.getRelease(releaseId, await deps.credentials())
      const byPath = new Map((matches ?? []).map(m => [m.path, m]))
      const files = []
      for (const filePath of filePaths) {
        const m = byPath.get(filePath)
        files.push({ path: filePath, tags: await readTagsSafe(filePath), recordingId: m?.recordingId || undefined, acoustidId: m?.acoustidId || undefined })
      }
      return previewRelease(release, files, deps.tagPrefs(filePaths))
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'Could not load the MusicBrainz release', details: { releaseId } })
    }
  })

  // Write the tags chosen in the release picker, and save which tags the
  // user chose to keep (prefsToSet) or no longer keeps (prefsToClear)
  app.post<{ Body: {
    writes?: Array<{ path: string; tags?: TagMap }>
    prefsToSet?: Array<{ path: string; tagKey: string }>
    prefsToClear?: Array<{ path: string; tagKey: string }>
  } }>('/api/library/musicbrainz/apply-tags', { schema: { body: applyBody } }, async (req, reply) => {
    const { writes = [], prefsToSet = [], prefsToClear = [] } = req.body
    await deps.guardPaths(writes.map(w => w.path))
    const db = deps.db()
    for (const w of writes) {
      const blocked = blockedReadOnlyKeys(db, Object.keys(w.tags ?? {}))
      if (blocked.length) { reply.code(400); return { error: 'read-only tag(s) cannot be modified: ' + blocked.join(', ') } }
    }
    let current: string | undefined
    try {
      for (const { path: filePath, tags } of writes) {
        current = filePath
        await deps.updateTags(filePath, tags ?? {}, { source: 'tags', reason: 'MusicBrainz tags written' })
        await deps.rescanFile(filePath)
      }
      current = undefined
      upsertTagPrefs(db, prefsToSet)
      deleteTagPrefs(db, prefsToClear)
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'tags', { message: 'MusicBrainz tags not written', path: current })
    }
  })
}

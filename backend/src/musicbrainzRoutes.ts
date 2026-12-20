// The routes behind the release picker: candidates for an album (fingerprint
// lookup plus the album's own release), the album search, and the tag preview
// for one release. Dependencies are passed in so tests can mock MusicBrainz,
// AcoustID and the files.
import type { FastifyInstance } from 'fastify'
import type { MusicBrainzClient, MusicBrainzCredentials, MBRelease } from './musicbrainz/client.js'
import { MusicBrainzNotFoundError } from './musicbrainz/client.js'
import type { AcoustIDMatch } from './pipeline/acoustid.js'
import { fileIdentifiers, rankAcoustIDMatches } from './pipeline/process.js'
import { previewRelease } from './musicbrainz/releasePreview.js'
import { HttpError } from './httpError.js'
import { errorDetails, log } from './eventLog.js'

export interface MusicBrainzRouteDeps {
  guardPaths: (paths: unknown) => Promise<void>
  musicbrainz: Pick<MusicBrainzClient, 'getRecording' | 'getRelease' | 'searchReleases'>
  credentials: () => Promise<MusicBrainzCredentials | undefined>
  fingerprint: (filePath: string) => Promise<{ fingerprint: string; duration: number }>
  acoustid: (fingerprint: string, duration: number) => Promise<AcoustIDMatch[]>
  /** The file's tags as the driver reads them. */
  readTags: (filePath: string) => Promise<Record<string, unknown>>
  /** Saved tag preferences: tags the user chose to keep. */
  tagPrefs: (paths: string[]) => Map<string, Set<string>>
}

/** At most this many of the album's own releases are looked up directly. */
const MAX_OWN_RELEASES = 3

export function registerMusicBrainzRoutes(app: FastifyInstance, deps: MusicBrainzRouteDeps): void {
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
  app.post<{ Body: { paths: string[] } }>('/api/library/musicbrainz/lookup', async (req, reply) => {
    const { paths: filePaths } = req.body ?? {}
    if (!Array.isArray(filePaths) || !filePaths.length) { reply.code(400); return { error: 'paths required' } }
    await deps.guardPaths(filePaths)
    try {
      const creds = await deps.credentials()
      const fileReleaseIds: string[] = []
      const fileReleaseGroupIds: string[] = []
      const add = (list: string[], ids: string[]) => { for (const id of ids) if (!list.includes(id)) list.push(id) }

      const perPath = []
      for (const filePath of filePaths) {
        const ids = fileIdentifiers(await readTagsSafe(filePath))
        add(fileReleaseIds, ids.releaseIds)
        add(fileReleaseGroupIds, ids.releaseGroupIds)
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
          const fp = await deps.fingerprint(filePath)
          // The AcoustID result holding the file's own recording goes first
          const { matches } = rankAcoustIDMatches(await deps.acoustid(fp.fingerprint, fp.duration), ids.recordingIds)
          entry.acoustidId = matches[0]?.acoustidId ?? null
          if (matches[0]?.recordingId) {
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
          log.warn('musicbrainz', `Lookup failed: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
          entry.error = (err as Error).message
        }
        perPath.push(entry)
      }

      // A recording lookup lists a limited number of releases, and nothing
      // when the fingerprint didn't match: look up the album's own release
      // (one request each) so it can be offered and ranked first.
      const listed = new Set(perPath.flatMap(p => p.releases.map(r => r.id)))
      const albumReleases = []
      for (const releaseId of fileReleaseIds.filter(id => !listed.has(id)).slice(0, MAX_OWN_RELEASES)) {
        try {
          const r = await deps.musicbrainz.getRelease(releaseId, creds)
          albumReleases.push({
            id: r.id, title: r.title, artist: r.artist, date: r.date, country: r.country, status: r.status,
            releaseGroupId: r.releaseGroupId, totalTracks: r.totalTracks, discCount: r.discCount,
          })
        } catch (err) {
          if (!(err instanceof MusicBrainzNotFoundError)) {
            log.warn('musicbrainz', `Could not look up the album's release ${releaseId}: ${(err as Error).message}`, { path: filePaths[0] })
          }
        }
      }

      return { perPath, albumReleases, fileReleaseIds, fileReleaseGroupIds, totalPaths: filePaths.length }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'MusicBrainz lookup failed' })
    }
  })

  // Album search by artist and album name
  app.post<{ Body: { artist?: string; album?: string } }>('/api/library/musicbrainz/search', async (req, reply) => {
    const { artist, album } = req.body ?? {}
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
  } }>('/api/library/musicbrainz/preview', async (req, reply) => {
    const { releaseId, paths: filePaths, matches } = req.body ?? {}
    if (!releaseId || !Array.isArray(filePaths) || !filePaths.length) { reply.code(400); return { error: 'releaseId and paths required' } }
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
}

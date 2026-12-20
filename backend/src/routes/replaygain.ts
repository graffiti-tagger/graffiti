// ReplayGain: for chosen inbox or library files, and the library-wide job.
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import path from 'path'
import type Database from 'better-sqlite3'
import { albumGainExplanation, albumGroupsOf, type runReplayGain } from '../pipeline/replaygain.js'
import { ALBUM_GAIN_DIFFERS, albumIssues, healthPolicy } from '../pipeline/health.js'
import { getTrackByPath, healthAlbumRows } from '../db.js'
import type { Config } from '../config.js'
import type { startLibraryReplayGain, LibraryReplayGainState } from '../jobKinds.js'
import { latestJob, startJob } from '../jobs.js'
import { uncancellable } from '../cancel.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { conflictReply, isRunning } from './sse.js'
import { noBodyIsEmpty, object, pathList } from './schemas.js'

export interface ReplayGainRouteDeps extends CoreDeps, Pick<TagIoDeps, 'rescanFile' | 'driverFor'> {
  runReplayGain: typeof runReplayGain
  startLibraryReplayGain: typeof startLibraryReplayGain
}

const pathsBody = object({ paths: pathList }, ['paths'])

/**
 * album: true runs: one group per album as Health counts it, with every
 * indexed track of it. Tracks without an album tag are not one album to
 * Health, so they are run as asked (the files given, together), as are files
 * not in the index.
 */
function albumRunGroups(db: Database.Database, paths: string[]): Array<{ paths: string[]; album: string | null }> {
  const asked = new Set(paths)
  const groups: Array<{ paths: string[]; album: string | null }> = []
  const covered = new Set<string>()
  for (const rows of healthAlbumRows(db, paths)) {
    const album = rows[0]?.album ?? null
    const group = album ? rows.map(r => r.path) : rows.map(r => r.path).filter(p => asked.has(p))
    for (const p of group) covered.add(p)
    if (group.length) groups.push({ paths: group, album })
  }
  const rest = paths.filter(p => !covered.has(p))
  if (rest.length) groups.push({ paths: rest, album: null })
  return groups
}

/** After an album run: why the album's gain still differs (albumGainExplanation), or '' when it is the same throughout. */
function albumGainStillDiffers(db: Database.Database, paths: string[], config: Config): string {
  const rows = paths.flatMap(p => getTrackByPath(db, p) ?? [])
  if (!rows.length || !rows.every(r => r.album)) return ''
  const issues = albumIssues(rows.map(r => ({ album: r.album, album_gain: r.album_gain ?? null })), healthPolicy(config))
  if (!issues.some(i => i.key === ALBUM_GAIN_DIFFERS)) return ''
  return albumGainExplanation(rows.map(r => ({ path: r.path, tags_json: r.tags_json, album_gain: r.album_gain ?? null })))
}

export const replayGainRoutes: FastifyPluginAsync<ReplayGainRouteDeps> = async (app, deps) => {
  const readTags = (p: string) => deps.driverFor(p).readTags(p)

  /**
   * ReplayGain on these files as a job, one rsgain run per group: by default
   * per album as groupByAlbum splits them (folder, album tags, release ID),
   * so album gain covers the album and not other albums in the same folder.
   * With `album`, one run per album as Health counts it (healthAlbumRows):
   * every indexed track of the album, whatever its folder or release ID, so
   * a fix from Health leaves one album gain. Afterwards each album is checked
   * again; if its album gain still differs the job ends with a warning that
   * says why. Answers 202 with the job at once: rsgain can take minutes,
   * and a request held that long ties up one of the browser's few
   * connections (#1). The page follows the job on GET /api/jobs/stream.
   * A failed album doesn't stop the others; the job fails at the end,
   * naming the first failed folder.
   */
  const startReplayGain = async (requested: string[], opts: { rescan: boolean; album?: boolean }, reply: FastifyReply) => {
    await deps.guardPaths(requested)
    const config = await deps.config()
    const db = deps.db()
    const healthAlbums = opts.album ? albumRunGroups(db, requested) : null
    const filePaths = healthAlbums ? healthAlbums.flatMap(a => a.paths) : requested
    if (healthAlbums) await deps.guardPaths(filePaths)
    const folders = [...new Set(filePaths.map(p => path.dirname(p)))]
    const name = healthAlbums?.length === 1 && healthAlbums[0].album ? healthAlbums[0].album : null
    const label = name ? `ReplayGain: ${name}` : folders.length === 1 ? `ReplayGain: ${path.basename(folders[0])}` : `ReplayGain (${folders.length} folders)`
    try {
      // The key says which album, for pages that show its ReplayGain as
      // running: the folder of the first file asked for (as the pages tag it)
      const key = folders.length === 1 || healthAlbums ? `replaygain:${path.dirname(requested[0])}` : undefined
      const { job } = startJob({ kind: 'replaygain', label, paths: filePaths, unit: 'files', key }, async job => {
        job.progress(0, filePaths.length)
        let done = 0
        let firstError: string | null = null
        const warnings: string[] = []
        const groups = healthAlbums ?? (await albumGroupsOf(filePaths, readTags)).map(paths => ({ paths, album: null }))
        for (const group of groups) {
          if (job.signal.aborted) break
          const groupPaths = group.paths
          const dir = path.dirname(groupPaths[0])
          try {
            await deps.runReplayGain(groupPaths, config.bins.rsgain, config.replaygainStandard, job.signal,
              () => job.report({ note: 'Queued behind another ReplayGain run' }))
            job.report(undefined)
            deps.log.info('replaygain', `ReplayGain written to ${groupPaths.length} file(s)`, { path: dir })
            if (opts.rescan) await uncancellable(() => Promise.all(groupPaths.map(p => deps.rescanFile(p))))
            if (healthAlbums) {
              const still = albumGainStillDiffers(db, groupPaths, config)
              if (still) warnings.push(`${group.album ? `"${group.album}": a` : 'A'}lbum gain still differs. ${still}`)
            }
          } catch (err) {
            if (job.signal.aborted) break
            firstError ??= `ReplayGain failed for ${dir}: ${(err as Error).message}`
          }
          done += groupPaths.length
          job.progress(done)
        }
        if (firstError) throw new Error(firstError)
        if (warnings.length) {
          job.warn(warnings.join(' '))
          return { warning: warnings.join(' ') }
        }
      })
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  }

  // Library files: the tracks' rows are read again after. album: true when
  // fixing albums (Health, Fix, the album page): one run per Health album.
  app.post<{ Body: { paths: string[]; album?: boolean } }>('/api/library/replaygain', {
    schema: { body: object({ paths: pathList, album: { type: 'boolean' } }, ['paths']) },
  }, async (req, reply) => startReplayGain(req.body.paths, { rescan: true, album: req.body.album }, reply))

  // The library ReplayGain job, in the shape this endpoint has always had,
  // plus the job's id and status (for cancelling it)
  app.get('/api/library/replaygain/batch', async () => {
    const job = latestJob('replaygain', j => j.group === 'library-replaygain')
    if (!job) return { running: false, total: 0, done: 0, failed: 0, errors: [] }
    const state = (job.result ?? { failed: 0, errors: [] }) as LibraryReplayGainState
    return { running: isRunning(job), total: job.total, done: job.done, failed: state.failed, errors: state.errors, jobId: job.id, status: job.status }
  })

  // Background ReplayGain for the whole library, or only folders with a track missing it
  app.post<{ Body: { scope?: 'missing' | 'all' } }>('/api/library/replaygain/batch', {
    preValidation: noBodyIsEmpty,
    schema: { body: object({ scope: { type: 'string', enum: ['missing', 'all'] } }) },
  }, async (req, reply) => {
    const scope = req.body.scope ?? 'missing'
    try {
      const started = deps.startLibraryReplayGain(scope, await deps.config())
      if (!started) return { ok: true, total: 0 }
      return { ok: true, total: started.total, jobId: started.job.id }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // Inbox files: as for library files, without the index
  app.post<{ Body: { paths: string[] } }>('/api/inbox/replaygain', { schema: { body: pathsBody } },
    async (req, reply) => startReplayGain(req.body.paths, { rescan: false }, reply))
}

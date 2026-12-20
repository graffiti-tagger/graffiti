// ReplayGain: for chosen inbox or library files, and the library-wide job.
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import path from 'path'
import fs from 'fs/promises'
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

/**
 * After a library run: for each album (as Health counts it) of these files
 * whose album gain still differs, what differs, why and the fix.
 */
function albumGainStillDiffers(db: Database.Database, paths: string[], config: Config): string[] {
  const policy = healthPolicy(config)
  return healthAlbumRows(db, paths).flatMap(rows => {
    if (!rows.length || !rows.every(r => r.album)) return []
    const issues = albumIssues(rows.map(r => ({ album: r.album, album_gain: r.album_gain ?? null })), policy)
    if (!issues.some(i => i.key === ALBUM_GAIN_DIFFERS)) return []
    const why = albumGainExplanation(rows.map(r => ({ path: r.path, tags_json: r.tags_json, album_gain: r.album_gain ?? null })))
    return why ? [`"${rows[0].album}": album gain still differs. ${why.detail} ${why.fix}`] : []
  })
}

const exists = (p: string) => fs.access(p).then(() => true, () => false)

export const replayGainRoutes: FastifyPluginAsync<ReplayGainRouteDeps> = async (app, deps) => {
  const readTags = (p: string) => deps.driverFor(p).readTags(p)

  /**
   * ReplayGain on these files as a job, one rsgain run per group: by default
   * per album as groupByAlbum splits them (folder, album tags, release ID),
   * so album gain covers the album and not other albums in the same folder.
   * With `album`, one run per album as Health counts it (healthAlbumRows):
   * every indexed track of the album, whatever its folder or release ID, so
   * a fix from Health leaves one album gain. Afterwards each library album
   * is checked again; if its album gain still differs, or files asked for no
   * longer exist, the job ends done with a warning that says why. Answers 202 with the job at once: rsgain can take minutes,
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
        // A page loaded before files were moved or deleted (the duplicates
        // fix) can still send them: leave them out, and say so
        const gone = new Set<string>()
        for (const p of filePaths) if (!(await exists(p))) gone.add(p)
        if (gone.size === filePaths.length) throw new Error(`${gone.size === 1 ? 'The file no longer exists' : 'None of the files exist any more'} (moved or deleted?): reload the page and try again`)
        if (gone.size) {
          const names = [...gone].map(p => path.basename(p))
          warnings.push(`${gone.size === 1 ? '1 file no longer exists' : `${gone.size} files no longer exist`} (${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}), so ${gone.size === 1 ? 'it was' : 'they were'} left out.`)
        }
        const present = filePaths.filter(p => !gone.has(p))
        const groups = healthAlbums
          ? healthAlbums.map(g => g.paths.filter(p => !gone.has(p))).filter(g => g.length)
          : await albumGroupsOf(present, readTags)
        for (const groupPaths of groups) {
          if (job.signal.aborted) break
          const dir = path.dirname(groupPaths[0])
          try {
            await deps.runReplayGain(groupPaths, config.bins.rsgain, config.replaygainStandard, job.signal,
              () => job.report({ note: 'Queued behind another ReplayGain run' }))
            job.report(undefined)
            deps.log.info('replaygain', `ReplayGain written to ${groupPaths.length} file(s)`, { path: dir })
            if (opts.rescan) await uncancellable(() => Promise.all(groupPaths.map(p => deps.rescanFile(p))))
          } catch (err) {
            if (job.signal.aborted) break
            firstError ??= `ReplayGain failed for ${dir}: ${(err as Error).message}`
          }
          done += groupPaths.length
          job.progress(done)
        }
        if (firstError) throw new Error(firstError)
        // Library files: check their albums again, as Health will
        if (opts.rescan && !job.signal.aborted) warnings.push(...albumGainStillDiffers(db, present, config))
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

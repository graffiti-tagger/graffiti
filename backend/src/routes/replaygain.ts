// ReplayGain: for chosen inbox or library files, and the library-wide job.
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import path from 'path'
import { albumGroupsOf, type runReplayGain } from '../pipeline/replaygain.js'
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

export const replayGainRoutes: FastifyPluginAsync<ReplayGainRouteDeps> = async (app, deps) => {
  const readTags = (p: string) => deps.driverFor(p).readTags(p)

  /**
   * ReplayGain on these files as a job, one rsgain run per album (folder plus
   * album tags), so album gain covers the album and not other albums in the
   * same folder. Answers 202 with the job at once: rsgain can take minutes,
   * and a request held that long ties up one of the browser's few
   * connections (#1). The page follows the job on GET /api/jobs/stream.
   * A failed album doesn't stop the others; the job fails at the end,
   * naming the first failed folder.
   */
  const startReplayGain = async (filePaths: string[], rescan: boolean, reply: FastifyReply) => {
    await deps.guardPaths(filePaths)
    const config = await deps.config()
    const folders = [...new Set(filePaths.map(p => path.dirname(p)))]
    const label = folders.length === 1 ? `ReplayGain: ${path.basename(folders[0])}` : `ReplayGain (${folders.length} folders)`
    try {
      // The key says which album, for pages that show its ReplayGain as running
      const key = folders.length === 1 ? `replaygain:${folders[0]}` : undefined
      const { job } = startJob({ kind: 'replaygain', label, paths: filePaths, unit: 'files', key }, async job => {
        job.progress(0, filePaths.length)
        let done = 0
        let firstError: string | null = null
        for (const groupPaths of await albumGroupsOf(filePaths, readTags)) {
          if (job.signal.aborted) break
          const dir = path.dirname(groupPaths[0])
          try {
            await deps.runReplayGain(groupPaths, config.bins.rsgain, config.replaygainStandard, job.signal,
              () => job.report({ note: 'Queued behind another ReplayGain run' }))
            job.report(undefined)
            deps.log.info('replaygain', `ReplayGain written to ${groupPaths.length} file(s)`, { path: dir })
            if (rescan) await uncancellable(() => Promise.all(groupPaths.map(p => deps.rescanFile(p))))
          } catch (err) {
            if (job.signal.aborted) break
            firstError ??= `ReplayGain failed for ${dir}: ${(err as Error).message}`
          }
          done += groupPaths.length
          job.progress(done)
        }
        if (firstError) throw new Error(firstError)
      })
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  }

  // Library files: the tracks' rows are read again after
  app.post<{ Body: { paths: string[] } }>('/api/library/replaygain', { schema: { body: pathsBody } },
    async (req, reply) => startReplayGain(req.body.paths, true, reply))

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
    async (req, reply) => startReplayGain(req.body.paths, false, reply))
}

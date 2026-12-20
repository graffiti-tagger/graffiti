// ReplayGain: for chosen inbox or library files, and the library-wide job.
import type { FastifyPluginAsync } from 'fastify'
import path from 'path'
import type { runReplayGain } from '../pipeline/replaygain.js'
import type { startLibraryReplayGain, LibraryReplayGainState } from '../jobKinds.js'
import { latestJob } from '../jobs.js'
import { HttpError } from '../httpError.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { conflictReply, isRunning } from './sse.js'
import { noBodyIsEmpty, object, pathList } from './schemas.js'

export interface ReplayGainRouteDeps extends CoreDeps, Pick<TagIoDeps, 'rescanFile'> {
  runReplayGain: typeof runReplayGain
  startLibraryReplayGain: typeof startLibraryReplayGain
}

const pathsBody = object({ paths: pathList }, ['paths'])

export const replayGainRoutes: FastifyPluginAsync<ReplayGainRouteDeps> = async (app, deps) => {
  // Library files: one rsgain run per folder, so album gain covers the album
  app.post<{ Body: { paths: string[] } }>('/api/library/replaygain', { schema: { body: pathsBody } }, async req => {
    const { paths: filePaths } = req.body
    await deps.guardPaths(filePaths)
    try {
      const config = await deps.config()
      const byDir = new Map<string, string[]>()
      for (const p of filePaths) {
        const dir = path.dirname(p)
        if (!byDir.has(dir)) byDir.set(dir, [])
        byDir.get(dir)!.push(p)
      }
      for (const [dir, groupPaths] of byDir) {
        try {
          await deps.runReplayGain(groupPaths, config.bins.rsgain, config.replaygainStandard)
        } catch (err) {
          throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed', path: dir })
        }
        deps.log.info('replaygain', `ReplayGain written to ${groupPaths.length} file(s)`, { path: dir })
        await Promise.all(groupPaths.map(p => deps.rescanFile(p)))
      }
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed' })
    }
  })

  // The library ReplayGain job, in the shape this endpoint has always had,
  // plus the job's id and status (for cancelling it)
  app.get('/api/library/replaygain/batch', async () => {
    const job = latestJob('replaygain')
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

  // Inbox files: one rsgain run over all of them
  app.post<{ Body: { paths: string[] } }>('/api/inbox/replaygain', { schema: { body: pathsBody } }, async req => {
    const { paths: filePaths } = req.body
    await deps.guardPaths(filePaths)
    try {
      const config = await deps.config()
      await deps.runReplayGain(filePaths, config.bins.rsgain, config.replaygainStandard)
      deps.log.info('replaygain', `ReplayGain written to ${filePaths.length} file(s)`, { path: path.dirname(filePaths[0]) })
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed', path: path.dirname(filePaths[0]) })
    }
  })
}

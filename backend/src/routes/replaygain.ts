// ReplayGain: for chosen inbox or library files, and the library-wide job.
import type { FastifyPluginAsync } from 'fastify'
import path from 'path'
import { albumGroupsOf, type runReplayGain } from '../pipeline/replaygain.js'
import type { startLibraryReplayGain, LibraryReplayGainState } from '../jobKinds.js'
import { latestJob } from '../jobs.js'
import { HttpError } from '../httpError.js'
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

  // Library files: one rsgain run per album (folder plus album tags), so
  // album gain covers the album and not other albums in the same folder
  app.post<{ Body: { paths: string[] } }>('/api/library/replaygain', { schema: { body: pathsBody } }, async req => {
    const { paths: filePaths } = req.body
    await deps.guardPaths(filePaths)
    try {
      const config = await deps.config()
      for (const groupPaths of await albumGroupsOf(filePaths, readTags)) {
        const dir = path.dirname(groupPaths[0])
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

  // Inbox files: one rsgain run per album, as for library files
  app.post<{ Body: { paths: string[] } }>('/api/inbox/replaygain', { schema: { body: pathsBody } }, async req => {
    const { paths: filePaths } = req.body
    await deps.guardPaths(filePaths)
    const config = await deps.config()
    for (const groupPaths of await albumGroupsOf(filePaths, readTags)) {
      const dir = path.dirname(groupPaths[0])
      try {
        await deps.runReplayGain(groupPaths, config.bins.rsgain, config.replaygainStandard)
      } catch (err: unknown) {
        throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed', path: dir })
      }
      deps.log.info('replaygain', `ReplayGain written to ${groupPaths.length} file(s)`, { path: dir })
    }
    return { ok: true }
  })
}

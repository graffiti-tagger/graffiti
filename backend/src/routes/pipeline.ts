// Processing (inbox), Fix (library), refetch albums, and removing ignored
// tags. Each starts a job and answers 202 at once; the page follows the job's
// events on GET /api/jobs/stream.
import { isArtKey } from '../pipeline/health.js'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { getAllTracks } from '../db.js'
import type { ProcessEvent } from '../pipeline/process.js'
import { logRefetchEvent, type RefetchEvent } from '../pipeline/refetchAlbums.js'
import type { startProcessRun, startRefetchRun, startRemoveIgnoredTags } from '../jobKinds.js'
import type { CoreDeps } from './types.js'
import { startJobReply } from './sse.js'
import { object, pathList } from './schemas.js'

export interface PipelineRouteDeps extends CoreDeps {
  startProcessRun: typeof startProcessRun
  startRefetchRun: typeof startRefetchRun
  startRemoveIgnoredTags: typeof startRemoveIgnoredTags
}

const pathsBody = object({ paths: pathList }, ['paths'])

export const pipelineRoutes: FastifyPluginAsync<PipelineRouteDeps> = async (app, deps) => {
  /** Processing or Fix as a job. */
  const streamProcessRun = async (kind: 'process' | 'fix', paths: string[], reply: FastifyReply) => {
    await deps.guardPaths(paths)
    const config = await deps.config()
    return startJobReply<ProcessEvent>(reply, send => deps.startProcessRun(kind, paths, config, send))
  }

  app.post<{ Body: { paths: string[] } }>('/api/inbox/process', { schema: { body: pathsBody } },
    async (req, reply) => streamProcessRun('process', req.body.paths, reply))

  // Run the pipeline on library files, without promoting
  app.post<{ Body: { paths: string[] } }>('/api/library/fix', { schema: { body: pathsBody } },
    async (req, reply) => streamProcessRun('fix', req.body.paths, reply))

  // Targeted MusicBrainz + cover art refetch per album (no fingerprinting)
  app.post<{ Body: { paths: string[]; dryRun?: boolean; minScore?: number } }>('/api/library/refetch-albums', {
    schema: {
      body: object({
        paths: pathList,
        dryRun: { type: 'boolean' },
        minScore: { type: 'number', minimum: 0, exclusiveMaximum: 100 },
      }, ['paths']),
    },
  }, async (req, reply) => {
    const { paths, dryRun = false, minScore } = req.body
    await deps.guardPaths(paths)
    const config = await deps.config()
    return startJobReply<RefetchEvent>(reply, send =>
      deps.startRefetchRun(paths, config, event => { logRefetchEvent(event, dryRun); send(event) }, dryRun, minScore))
  })

  // Sweep: remove 'ignored' tags from all library files (the job's progress counts files)
  app.post('/api/library/remove-ignored-tags', async (_req, reply) => {
    const config = await deps.config()
    const ts = config.tagSettings ?? {}
    const ignoredKeys = Object.entries(ts)
      // Art types are not tags: ignoring one removes nothing
      .filter(([k, v]) => v === 'ignored' && !isArtKey(k))
      .map(([k]) => k)

    if (ignoredKeys.length === 0) {
      return { removed: 0, message: 'No ignored tags configured' }
    }

    const paths = getAllTracks(deps.db()).map(r => r.path)
    return startJobReply(reply, () => deps.startRemoveIgnoredTags(paths, ignoredKeys, () => {}))
  })
}

// The jobs that stream their progress as server-sent events: processing
// (inbox), Fix (library), refetch albums, and removing ignored tags.
import { isArtKey } from '../pipeline/health.js'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { getAllTracks } from '../db.js'
import type { ProcessEvent } from '../pipeline/process.js'
import { logRefetchEvent, type RefetchEvent } from '../pipeline/refetchAlbums.js'
import type { startProcessRun, startRefetchRun, startRemoveIgnoredTags } from '../jobKinds.js'
import type { CoreDeps } from './types.js'
import { streamJob } from './sse.js'
import { object, pathList } from './schemas.js'

export interface PipelineRouteDeps extends CoreDeps {
  startProcessRun: typeof startProcessRun
  startRefetchRun: typeof startRefetchRun
  startRemoveIgnoredTags: typeof startRemoveIgnoredTags
}

const pathsBody = object({ paths: pathList }, ['paths'])

export const pipelineRoutes: FastifyPluginAsync<PipelineRouteDeps> = async (app, deps) => {
  /** Processing or Fix as a job, streamed as server-sent events until it finishes. */
  const streamProcessRun = async (kind: 'process' | 'fix', paths: string[], reply: FastifyReply) => {
    await deps.guardPaths(paths)
    const config = await deps.config()
    return streamJob<ProcessEvent>(reply, send => deps.startProcessRun(kind, paths, config, send))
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
    return streamJob<RefetchEvent>(reply, send =>
      deps.startRefetchRun(paths, config, event => { logRefetchEvent(event, dryRun); send(event) }, dryRun, minScore))
  })

  // Sweep: remove 'ignored' tags from all library files (SSE progress stream)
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
    return streamJob<unknown>(reply, send =>
      deps.startRemoveIgnoredTags(paths, ignoredKeys, (done, total, p) => send({ done, total, path: p })))
  })
}

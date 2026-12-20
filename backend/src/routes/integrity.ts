// Integrity runs on the library (pipeline/integrityRuns.ts): what each would
// check and how long it should take, starting one, and a file's spectrogram.
// Cancelling and progress go through the job routes (routes/jobs.ts).
import type { FastifyPluginAsync } from 'fastify'
import { RUN_IDS, recheckTracks, runPlan, startIntegrityRun, RunRefusedError, type RunId } from '../pipeline/integrityRuns.js'
import { INTEGRITY_CHECKS } from '../pipeline/integrityChecks.js'
import { spectrogramPng } from '../pipeline/spectrum.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { conflictReply } from './sse.js'
import { object, pathList, pathString } from './schemas.js'

export interface IntegrityRouteDeps extends CoreDeps, Pick<TagIoDeps, 'rescanFile'> {
  startIntegrityRun: typeof startIntegrityRun
  spectrogram: (filePath: string, ffmpegBin: string) => Promise<Buffer>
}

export const integrityRoutes: FastifyPluginAsync<IntegrityRouteDeps> = async (app, deps) => {
  // Each run with its cost, what is left to check, an estimate and its latest job
  app.get('/api/integrity/runs', async () => {
    const config = await deps.config()
    return { runs: RUN_IDS.map(id => runPlan(id, config, deps.db())) }
  })

  // Starting a run is always a choice made in the UI, after its estimate was
  // shown: the request must say it was confirmed.
  app.post<{ Params: { id: RunId }; Body: { confirmed: true } }>('/api/integrity/runs/:id', {
    schema: {
      params: object({ id: { type: 'string', enum: RUN_IDS } }, ['id']),
      body: object({ confirmed: { type: 'boolean', const: true } }, ['confirmed']),
    },
  }, async (req, reply) => {
    try {
      const { job, plan } = deps.startIntegrityRun(req.params.id, await deps.config())
      reply.code(202)
      return { job, plan }
    } catch (err) {
      if (err instanceof RunRefusedError) { reply.code(409); return { error: err.message } }
      return conflictReply(err, reply)
    }
  })

  // Runs checks again on some tracks (the Fix dialog's Re-check): the
  // tracks that fail them, after the file was replaced or to confirm a hit
  app.post<{ Body: { paths: string[]; checks: string[] } }>('/api/integrity/recheck', {
    schema: {
      body: object({
        paths: pathList,
        checks: { type: 'array', minItems: 1, maxItems: INTEGRITY_CHECKS.length, items: { type: 'string', enum: INTEGRITY_CHECKS.map(c => c.id) } },
      }, ['paths', 'checks']),
    },
  }, async req => {
    await deps.guardPaths(req.body.paths)
    return recheckTracks(req.body.paths, req.body.checks, await deps.config(), deps.rescanFile)
  })

  // A spectrogram (PNG) of a library or inbox file, for fake lossless hits
  app.get<{ Querystring: { path: string } }>('/api/integrity/spectrogram', {
    schema: { querystring: object({ path: pathString }, ['path']) },
  }, async (req, reply) => {
    await deps.guardPaths([req.query.path])
    const config = await deps.config()
    try {
      const png = await deps.spectrogram(req.query.path, config.bins.ffmpeg)
      reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-store')
      return reply.send(png)
    } catch (err) {
      deps.log.warn('integrity', `Spectrogram failed: ${(err as Error).message}`, { path: req.query.path })
      reply.code(500)
      return { error: `Could not draw the spectrogram: ${(err as Error).message}` }
    }
  })
}

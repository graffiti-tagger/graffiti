// Integrity runs on the library (pipeline/integrityRuns.ts): what each would
// check and how long it should take, starting one, and a file's spectrogram.
// Cancelling and progress go through the job routes (routes/jobs.ts).
import type { FastifyPluginAsync } from 'fastify'
import { RUN_IDS, recheckTracks, runPlan, startIntegrityRun, RunRefusedError, type RunId } from '../pipeline/integrityRuns.js'
import { INTEGRITY_CHECKS } from '../pipeline/integrityChecks.js'
import { spectrogramPng } from '../pipeline/spectrum.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { conflictReply } from './sse.js'
import { startJob } from '../jobs.js'
import { object, pathList, pathString } from './schemas.js'
import { configReadError } from '../config.js'
import { previewRepairs, runRepairs, type RepairMode } from '../pipeline/decodeRepair.js'

export interface IntegrityRouteDeps extends CoreDeps, Pick<TagIoDeps, 'rescanFile'> {
  startIntegrityRun: typeof startIntegrityRun
  spectrogram: (filePath: string, ffmpegBin: string) => Promise<Buffer>
}

/** Files per repair preview request: each is read whole. */
export const MAX_REPAIR_PREVIEW = 50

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
  }, async (req, reply) => {
    await deps.guardPaths(req.body.paths)
    const config = await deps.config()
    const n = new Set(req.body.paths).size
    // A job: 202 at once; { checked, failed } is the job's result
    try {
      const { job } = startJob({
        kind: 'recheck', label: `Re-check ${n} track${n === 1 ? '' : 's'}`, unit: 'tracks', paths: req.body.paths,
      }, async job => {
        job.progress(0, n)
        const result = await recheckTracks(req.body.paths, req.body.checks, config, deps.rescanFile)
        job.progress(n)
        return result
      })
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // Repairs of FLAC files the full decode flags (pipeline/decodeRepair.ts).
  // The preview reads each file and says what would change, what is lost and
  // why a file is refused; the repair runs only as previewed (each file's
  // size, mtime and the preview's token: its bytes and its plan), once the
  // user confirmed, as a job. A preview reads whole files: at most
  // MAX_REPAIR_PREVIEW per request.
  const modeSchema = { type: 'string', enum: ['lossless', 'salvage'] }
  app.post<{ Body: { paths: string[]; mode: RepairMode } }>('/api/integrity/repair/preview', {
    schema: { body: object({ paths: { ...pathList, maxItems: MAX_REPAIR_PREVIEW }, mode: modeSchema }, ['paths', 'mode']) },
  }, async req => {
    await deps.guardPaths(req.body.paths)
    return { files: await previewRepairs(deps.db(), req.body.paths, req.body.mode) }
  })

  const repairFileItem = object({
    path: pathString, size: { type: 'integer', minimum: 0 }, mtime: { type: 'integer', minimum: 0 }, token: { type: 'string', pattern: '^[0-9a-f]{64}$' },
  }, ['path', 'size', 'mtime', 'token'])
  app.post<{ Body: { files: Array<{ path: string; size: number; mtime: number; token: string }>; mode: RepairMode; keepOriginal?: boolean; confirmed: true } }>('/api/integrity/repair', {
    schema: {
      body: object({
        files: { type: 'array', items: repairFileItem, minItems: 1, maxItems: 500 },
        mode: modeSchema, keepOriginal: { type: 'boolean' }, confirmed: { type: 'boolean', const: true },
      }, ['files', 'mode', 'confirmed']),
    },
  }, async (req, reply) => {
    const paths = req.body.files.map(f => f.path)
    await deps.guardPaths(paths)
    const config = await deps.config()
    // The holding folder comes from the settings: don't guess it
    const readError = configReadError(config)
    if (readError) { reply.code(500); return { error: `Repair refused: settings could not be read (${readError})` } }
    const n = req.body.files.length
    const what = req.body.mode === 'salvage' ? 'Salvage' : 'Repair'
    try {
      const { job } = startJob({ kind: 'repair', label: `${what} ${n} file${n === 1 ? '' : 's'}`, unit: 'files', paths }, async job => {
        job.progress(0, n)
        return runRepairs(req.body, { db: deps.db(), config, rescanFile: deps.rescanFile }, done => job.progress(done), job.signal)
      })
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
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

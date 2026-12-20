// Jobs: list, get, cancel, their events, and the one event stream the UI
// follows every job on (the job runner is jobs.ts).
//
// Long actions start a job and answer 202 at once; the page then follows the
// job here. Only this one stream stays open, so a browser's few connections
// per server (6 on HTTP/1.1) are always free for page loads.
import type { FastifyPluginAsync } from 'fastify'
import { listJobs, getJob, jobPaths, cancelJob, jobEvents, onJobMessage, type JobMessage } from '../jobs.js'
import { digits, idParams } from './schemas.js'
import { SSE_HEADERS } from './sse.js'

/** A comment line now and then keeps proxies from closing an idle stream. */
const HEARTBEAT_MS = 25_000

export const jobRoutes: FastifyPluginAsync = async app => {
  app.get('/api/jobs', async () => listJobs())

  // Every job now, then each job's changes and events as they happen
  app.get('/api/jobs/stream', async (req, reply) => {
    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, SSE_HEADERS)
    const write = (m: JobMessage | { type: 'jobs'; jobs: unknown }) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(m)}\n\n`)
    }
    write({ type: 'jobs', jobs: listJobs() })
    const stop = onJobMessage(write)
    const beat = setInterval(() => { if (!raw.writableEnded) raw.write(': ping\n\n') }, HEARTBEAT_MS)
    req.raw.on('close', () => { stop(); clearInterval(beat) })
  })

  // A job's events after a seq (what the stream sent before the page was following it)
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/jobs/:id/events', {
    schema: { params: idParams, querystring: { type: 'object', properties: { after: digits } } },
  }, async (req, reply) => {
    const events = jobEvents(req.params.id, Number(req.query.after) || 0)
    if (!events) { reply.code(404); return { error: 'job not found' } }
    return { job: getJob(req.params.id), events }
  })

  app.get<{ Params: { id: string } }>('/api/jobs/:id', { schema: { params: idParams } }, async (req, reply) => {
    const job = getJob(req.params.id)
    if (!job) { reply.code(404); return { error: 'job not found' } }
    return { ...job, paths: jobPaths(job.id) }
  })

  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', { schema: { params: idParams } }, async (req, reply) => {
    const outcome = cancelJob(req.params.id)
    if (outcome === 'not-found') { reply.code(404); return { error: 'job not found' } }
    if (outcome === 'finished') { reply.code(409); return { error: 'The job has already finished', job: getJob(req.params.id) } }
    reply.code(202)
    return getJob(req.params.id)
  })
}

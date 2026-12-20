// Jobs: list, get, cancel (the job runner is jobs.ts).
import type { FastifyPluginAsync } from 'fastify'
import { listJobs, getJob, jobPaths, cancelJob } from '../jobs.js'
import { idParams } from './schemas.js'

export const jobRoutes: FastifyPluginAsync = async app => {
  app.get('/api/jobs', async () => listJobs())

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

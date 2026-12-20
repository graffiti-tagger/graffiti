// Helpers shared by the routes that start jobs.
import { JobConflictError, emitJobEvent, type JobInfo } from '../jobs.js'

export const isRunning = (job: JobInfo | undefined) => job?.status === 'running' || job?.status === 'cancelling'

/** Answers a job conflict with 409 and the running job; anything else is rethrown. */
export function conflictReply(err: unknown, reply: { code: (n: number) => unknown }) {
  if (!(err instanceof JobConflictError)) throw err
  reply.code(409)
  return { error: err.message, job: err.conflict }
}

export const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' }

/**
 * Starts a job whose code reports events through `send`, and answers 202
 * with the job at once (409 when it conflicts with a running job). The
 * events go to the job (GET /api/jobs/stream and /api/jobs/:id/events); the
 * request is not held open while the job runs.
 */
export function startJobReply<T>(
  reply: { code: (n: number) => unknown },
  start: (send: (event: T) => void) => { job: JobInfo },
) {
  // Events sent before start() returns (a job starts at once) wait for its id
  let jobId: string | null = null
  const early: T[] = []
  const send = (event: T) => { if (jobId) emitJobEvent(jobId, event); else early.push(event) }
  let job: JobInfo
  try {
    job = start(send).job
  } catch (err) {
    return conflictReply(err, reply)
  }
  jobId = job.id
  for (const event of early.splice(0)) emitJobEvent(jobId, event)
  reply.code(202)
  return { jobId, job }
}

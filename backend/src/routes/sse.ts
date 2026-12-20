// Helpers shared by the routes that start jobs.
import type { FastifyReply } from 'fastify'
import { JobConflictError, type JobInfo } from '../jobs.js'

export const isRunning = (job: JobInfo | undefined) => job?.status === 'running' || job?.status === 'cancelling'

/** Answers a job conflict with 409 and the running job; anything else is rethrown. */
export function conflictReply(err: unknown, reply: { code: (n: number) => unknown }) {
  if (!(err instanceof JobConflictError)) throw err
  reply.code(409)
  return { error: err.message, job: err.conflict }
}

export const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' }

/**
 * A server-sent event stream for a job's events. Events sent before open()
 * (a job starts at once) are held until then. The X-Job-Id response header
 * names the job, for POST /api/jobs/:id/cancel.
 */
export function sseStream<T>(reply: FastifyReply) {
  const raw = reply.raw
  let opened = false
  const pending: T[] = []
  const write = (event: T) => { if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(event)}\n\n`) }
  return {
    send: (event: T) => { if (opened) write(event); else pending.push(event) },
    open(jobId: string) {
      reply.hijack()
      raw.writeHead(200, { ...SSE_HEADERS, 'X-Job-Id': jobId })
      opened = true
      for (const event of pending.splice(0)) write(event)
    },
    end: () => { if (!raw.writableEnded) raw.end() },
  }
}

/** Runs a job behind a server-sent event stream until it finishes. */
export async function streamJob<T>(
  reply: FastifyReply,
  start: (send: (event: T) => void) => { job: JobInfo; done: Promise<void> },
) {
  const stream = sseStream<T>(reply)
  let started
  try {
    started = start(stream.send)
  } catch (err) {
    return conflictReply(err, reply)
  }
  stream.open(started.job.id)
  await started.done
  stream.end()
}

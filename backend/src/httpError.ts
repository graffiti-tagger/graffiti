// One way for API routes to fail: throw an HttpError (or let any error
// escape) and the error handler logs it to the event log and replies with
// { error, details? } plus any extra fields the route needs (errors, warnings).
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { log } from './eventLog.js'

export interface HttpErrorOptions {
  /** Event log source, e.g. "musicbrainz", "tags". Defaults to "api". */
  source?: string
  /** The file or folder the failure is about. */
  path?: string | null
  /** Sent in the reply and stored with the event. */
  details?: Record<string, unknown>
  /** Extra reply fields, e.g. per-file `errors` and `warnings`. */
  body?: Record<string, unknown>
  cause?: unknown
}

export class HttpError extends Error {
  readonly status: number
  readonly source?: string
  readonly path?: string | null
  readonly details?: Record<string, unknown>
  readonly body?: Record<string, unknown>

  constructor(status: number, message: string, opts: HttpErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = 'HttpError'
    this.status = status
    this.source = opts.source
    this.path = opts.path
    this.details = opts.details
    this.body = opts.body
  }

  /**
   * An HttpError for a caught error. An HttpError, or an error that already
   * carries a 4xx status (such as a path refusal), passes through unchanged.
   * `message` is prefixed to the error's own message.
   */
  static wrap(err: unknown, source: string, opts: Omit<HttpErrorOptions, 'source' | 'cause'> & { status?: number; message?: string } = {}): Error {
    if (err instanceof HttpError) return err
    const statusCode = (err as { statusCode?: unknown } | null)?.statusCode
    if (err instanceof Error && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) return err
    const own = (err as Error)?.message ?? String(err)
    const { status = 500, message, ...rest } = opts
    return new HttpError(status, message ? `${message}: ${own}` : own, { ...rest, source, cause: err })
  }
}

function errorCode(err: unknown): Record<string, unknown> {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code ? { code } : {}
}

/** Logs a failed request and sends the { error, details? } reply. */
export function handleError(err: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) {
  const route = `${req.method} ${req.url.split('?')[0]}`
  if (err instanceof HttpError) {
    const level = err.status >= 500 ? 'error' : 'warn'
    log[level](err.source ?? 'api', err.message, {
      path: err.path,
      details: { route, status: err.status, ...errorCode(err.cause), ...err.details },
    })
    return reply.code(err.status).send({ error: err.message, ...(err.details ? { details: err.details } : {}), ...err.body })
  }
  // Anything else: keep Fastify's client-error status (bad JSON, body too large), else 500
  const e = err as Error & { statusCode?: number }
  const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500
  log[status >= 500 ? 'error' : 'warn']('api', `${route} failed: ${e.message}`, {
    details: { route, status, ...errorCode(e) },
  })
  return reply.code(status).send({ error: e.message })
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler(handleError)
}

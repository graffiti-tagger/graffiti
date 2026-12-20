import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { PathAccessError } from './pathGuard.js'
import { log } from './eventLog.js'

type Warn = (source: string, message: string, extra?: { path?: string | null; details?: Record<string, unknown> | null }) => void

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function firstHeader(v: string | string[] | undefined): string | undefined {
  const s = Array.isArray(v) ? v[0] : v
  return s?.split(',')[0].trim() || undefined
}

/**
 * Why a state-changing request looks like it came from another website, or
 * null if it is fine. Browsers send Sec-Fetch-Site; older ones only Origin.
 * Requests with neither (curl, scripts) are not from a web page.
 */
export function crossSiteReason(req: Pick<FastifyRequest, 'method' | 'headers'>): string | null {
  if (SAFE_METHODS.has(req.method)) return null
  const site = firstHeader(req.headers['sec-fetch-site'])
  if (site) return site === 'same-origin' || site === 'none' ? null : `Sec-Fetch-Site: ${site}`
  const origin = firstHeader(req.headers.origin)
  if (!origin) return null
  let originHost: string
  try { originHost = new URL(origin).host } catch { return `Origin: ${origin}` }
  const hosts = [firstHeader(req.headers['x-forwarded-host']), firstHeader(req.headers.host)].filter(Boolean)
  return hosts.includes(originHost) ? null : `Origin: ${origin}`
}

/**
 * The API has no login, so it must not be usable from other websites:
 * - no CORS headers, so other sites cannot read responses or send JSON;
 * - only JSON (and multipart, where a route reads it) bodies are parsed, so
 *   text/plain and form posts get 415;
 * - writes from another site (Sec-Fetch-Site / Origin) get 403.
 * Also turns PathAccessError into a 400/403 `{error}` reply. Other errors go
 * to `onError` (the app's error handler), or Fastify's default.
 */
export function registerSecurity(app: FastifyInstance, opts: {
  warn?: Warn
  onError?: (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => unknown
} = {}): void {
  const warn: Warn = opts.warn ?? log.warn

  app.removeContentTypeParser('text/plain')

  app.addHook('onRequest', async (req, reply) => {
    const reason = crossSiteReason(req)
    if (!reason) return
    warn('security', `Refused cross-site ${req.method} ${req.url.split('?')[0]}`, { details: { reason } })
    return reply.code(403).send({ error: 'cross-site request refused' })
  })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof PathAccessError) {
      warn('security', `Refused ${req.method} ${req.url.split('?')[0]}: ${err.message}`, {
        path: typeof err.path === 'string' ? err.path : null,
        details: { method: req.method, url: req.url.split('?')[0], status: err.statusCode },
      })
      return reply.code(err.statusCode).send({ error: err.message })
    }
    if (opts.onError) return opts.onError(err as FastifyError, req, reply)
    throw err
  })
}

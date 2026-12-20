// The Fastify instance the API runs on, before any route is added. server.ts
// and the route tests both start from here, so the tests see the same
// validation, security checks and error replies as the running app.
import Fastify, { type FastifyServerOptions } from 'fastify'
import multipart from '@fastify/multipart'
import { registerSecurity } from './security.js'
import { handleError } from './httpError.js'
import { MAX_INGEST_BYTES } from './inbox-ingest.js'

/**
 * Request schemas check types as sent: a string where an array or number is
 * expected is a 400, not quietly turned into one. Query strings are declared
 * as strings for this reason. A type may be a list (e.g. string or null).
 */
export const AJV_OPTIONS = { customOptions: { coerceTypes: false, allowUnionTypes: true } } as const

export async function createApp(opts: FastifyServerOptions = {}) {
  const app = Fastify({ ...opts, ajv: AJV_OPTIONS })
  // No CORS: the UI is served from the same origin. See security.ts.
  // Any request that fails (thrown HttpError, invalid input or unexpected
  // error) is in the event log; path refusals are logged as security warnings.
  registerSecurity(app, { onError: handleError })
  await app.register(multipart, { limits: { fileSize: MAX_INGEST_BYTES } })
  return app
}

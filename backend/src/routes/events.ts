// The event log: list, sources, the nav marker's summary, and clear.
import type { FastifyPluginAsync } from 'fastify'
import { LOG_LEVELS, queryEvents, eventSources, clearEvents, errorsSince, type LogLevel } from '../eventLog.js'
import type { CoreDeps } from './types.js'
import { digits, shortString } from './schemas.js'

export type EventRouteDeps = CoreDeps

const listQuery = {
  type: 'object',
  properties: {
    level: { type: 'string', enum: [...LOG_LEVELS] },
    source: shortString,
    q: shortString,
    before: digits,
    limit: digits,
  },
} as const

export const eventRoutes: FastifyPluginAsync<EventRouteDeps> = async (app, deps) => {
  app.get<{ Querystring: { level?: LogLevel; source?: string; q?: string; before?: string; limit?: string } }>(
    '/api/events', { schema: { querystring: listQuery } }, async req => {
      const { level, source, q, before, limit } = req.query
      return queryEvents(deps.db(), {
        minLevel: level,
        source: source || undefined,
        q: q || undefined,
        before: before ? Number(before) : undefined,
        limit: limit ? Number(limit) : undefined,
      })
    })

  app.get('/api/events/sources', async () => ({ sources: eventSources(deps.db()) }))

  // New errors/warnings since the user last looked at the log (for the nav marker)
  app.get<{ Querystring: { after?: string } }>('/api/events/summary', {
    schema: { querystring: { type: 'object', properties: { after: digits } } },
  }, async req => errorsSince(deps.db(), Number(req.query.after) || 0))

  app.delete('/api/events', async (_req, reply) => {
    clearEvents(deps.db())
    deps.log.info('system', 'Event log cleared')
    reply.code(204).send()
  })
}

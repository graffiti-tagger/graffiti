// The event log routes.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { eventRoutes } from '../events.js'
import { log } from '../../eventLog.js'
import { setupEnv, routeApp, badRequest } from './routeHelpers.js'

const env = await setupEnv('events')
after(env.cleanup)

test('list, sources, summary and clear', async () => {
  log.warn('test', 'first warning')
  log.error('test', 'an error')
  const app = await routeApp(eventRoutes)
  const list = (await app.inject({ url: '/api/events?level=error&source=test&limit=10' })).json()
  assert.deepEqual(list.events.map((e: { message: string }) => e.message), ['an error'])
  assert.ok((await app.inject({ url: '/api/events/sources' })).json().sources.includes('test'))
  const summary = (await app.inject({ url: '/api/events/summary?after=0' })).json()
  assert.ok(summary.errors >= 1 && summary.warnings >= 1)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/events' })).statusCode, 204)
  assert.deepEqual((await app.inject({ url: '/api/events?source=test' })).json().events, [])
})

test('invalid query strings are refused', async () => {
  const app = await routeApp(eventRoutes)
  assert.match(badRequest(await app.inject({ url: '/api/events?level=loud' })), /level must be equal to one of the allowed values/)
  assert.match(badRequest(await app.inject({ url: '/api/events?limit=ten' })), /limit must match pattern/)
  assert.match(badRequest(await app.inject({ url: '/api/events/summary?after=-1' })), /after must match pattern/)
})

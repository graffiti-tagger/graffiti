// Every API route is registered once, from its module (the README's HTTP
// API section documents these).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../../app.js'
import { appDeps, registerRoutes } from '../index.js'
import { setupEnv } from './routeHelpers.js'

const env = await setupEnv('index')
after(env.cleanup)

const ROUTES: Array<[string, string]> = [
  ['GET', '/api/tools/status'], ['GET', '/api/version'], ['GET', '/api/settings'], ['PUT', '/api/settings'],
  ['GET', '/api/events'], ['GET', '/api/events/sources'], ['GET', '/api/events/summary'], ['DELETE', '/api/events'],
  ['GET', '/api/fs/ls'],
  ['GET', '/api/jobs'], ['GET', '/api/jobs/:id'], ['POST', '/api/jobs/:id/cancel'],
  ['GET', '/api/art'], ['GET', '/api/art/list'], ['POST', '/api/art/embed'], ['DELETE', '/api/art/embed'], ['POST', '/api/art/embed-job'], ['POST', '/api/art/remove-job'], ['GET', '/api/art/fetch'],
  ['GET', '/api/art/file'], ['POST', '/api/art/file'], ['DELETE', '/api/art/file'],
  ['GET', '/api/tags/schema'], ['PUT', '/api/tags/schema/definitions'], ['DELETE', '/api/tags/schema/definitions'],
  ['PUT', '/api/tags/schema/vocabularies'], ['GET', '/api/tags'], ['PUT', '/api/tags'],
  ['GET', '/api/inbox'], ['POST', '/api/inbox/add-url'], ['POST', '/api/inbox/upload'], ['POST', '/api/inbox/apply-tags'],
  ['POST', '/api/inbox/promote'], ['POST', '/api/inbox/batch'], ['GET', '/api/inbox/batch'], ['GET', '/api/inbox/batch/:id'],
  ['DELETE', '/api/inbox/batch/:id'],
  ['POST', '/api/inbox/process'], ['POST', '/api/library/fix'], ['POST', '/api/library/refetch-albums'], ['POST', '/api/library/remove-ignored-tags'],
  ['POST', '/api/library/replaygain'], ['GET', '/api/library/replaygain/batch'], ['POST', '/api/library/replaygain/batch'], ['POST', '/api/inbox/replaygain'],
  ['POST', '/api/library/acoustid-submit'],
  ['POST', '/api/library/musicbrainz/lookup'], ['POST', '/api/library/musicbrainz/search'], ['POST', '/api/library/musicbrainz/preview'],
  ['POST', '/api/library/musicbrainz/apply-tags'],
  ['GET', '/api/library/rebuild/status'], ['POST', '/api/library/rebuild'], ['POST', '/api/library/scan'], ['GET', '/api/library/tracks'], ['GET', '/api/library/values'],
  ['GET', '/api/library/stats'], ['GET', '/api/library/albums/paths'], ['POST', '/api/library/track-albums'],
  ['GET', '/api/library/tree'], ['GET', '/api/library/tree/albums'], ['GET', '/api/library/tree/tracks'],
  ['GET', '/api/library/tree/paths'], ['GET', '/api/library/tree/search'], ['GET', '/api/library/albums'], ['GET', '/api/library/path-review'], ['POST', '/api/library/path-review'],
  ['POST', '/api/library/audit-tags'], ['POST', '/api/library/recompute-health'], ['POST', '/api/library/health-issues'], ['POST', '/api/library/delete'],
  ['POST', '/api/library/duplicates'], ['POST', '/api/library/duplicates/resolve'],
]

test('every route is registered', async () => {
  const app = await createApp()
  await registerRoutes(app, appDeps())
  for (const [method, url] of ROUTES) assert.ok(app.hasRoute({ method, url }), `${method} ${url}`)
  await app.close()
})

test('the whole app answers 404 for an unknown API route', async () => {
  const app = await createApp()
  await registerRoutes(app, appDeps())
  assert.equal((await app.inject({ url: '/api/nope' })).statusCode, 404)
  await app.close()
})

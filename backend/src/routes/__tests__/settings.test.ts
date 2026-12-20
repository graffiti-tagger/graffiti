// Settings, version and tools status.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { settingsRoutes } from '../settings.js'
import { readConfig } from '../../config.js'
import { setupEnv, routeApp, badRequest } from './routeHelpers.js'

const env = await setupEnv('settings')
after(env.cleanup)

test('GET /api/version and /api/tools/status', async () => {
  const app = await routeApp(settingsRoutes)
  assert.match((await app.inject({ url: '/api/version' })).json().version, /\S/)
  const status = (await app.inject({ url: '/api/tools/status' })).json()
  assert.deepEqual(Object.keys(status).sort(), ['AtomicParsley', 'ffmpeg', 'ffprobe', 'flac', 'fpcalc', 'metaflac', 'rsgain', 'vorbiscomment'])
  assert.equal(typeof status.metaflac.ok, 'boolean')
})

test('GET /api/settings hides secrets; PUT saves and applies the bins', async () => {
  let applied: unknown
  const app = await routeApp(settingsRoutes, { applyBins: bins => { applied = bins } })
  const before = (await app.inject({ url: '/api/settings' })).json()
  assert.equal(before.libraryPath, env.library)
  const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { replaygainStandard: 'ebu', musicbrainz: { acoustidUserKey: 'secret' } } })
  assert.equal(res.statusCode, 204)
  const saved = await readConfig()
  assert.equal(saved.replaygainStandard, 'ebu')
  assert.equal(saved.musicbrainz.acoustidUserKey, 'secret')
  assert.deepEqual(applied, saved.bins)
  const after = (await app.inject({ url: '/api/settings' })).json()
  assert.equal(after.musicbrainz.acoustidUserKey, '')
  assert.equal(after.musicbrainz.acoustidUserKeySet, true)
})

test('PUT /api/settings refuses a body that is not an object, and bad bins', async () => {
  const app = await routeApp(settingsRoutes)
  assert.equal(badRequest(await app.inject({ method: 'PUT', url: '/api/settings', payload: [1, 2] })), 'body must be object')
  assert.match(badRequest(await app.inject({ method: 'PUT', url: '/api/settings', payload: { bins: 'nope' } })), /bins/)
})

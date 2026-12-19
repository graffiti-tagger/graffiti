import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { HttpError, handleError, registerErrorHandler } from '../httpError.js'
import { registerSecurity } from '../security.js'
import { PathAccessError } from '../pathGuard.js'
import { getDb } from '../db.js'
import { queryEvents } from '../eventLog.js'

process.env.GT_DATA_DIR = await mkdtemp(join(tmpdir(), 'gt-http-error-'))
after(() => getDb().close())

async function app() {
  const a = Fastify()
  registerErrorHandler(a)
  a.post('/api/mb', async () => {
    try {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    } catch (err) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'MusicBrainz lookup failed', path: '/music/A/01.flac' })
    }
  })
  a.post('/api/promote', async () => {
    throw new HttpError(500, 'Nothing was moved', { source: 'promote', body: { errors: [{ path: '/x', error: 'EACCES' }], warnings: [] } })
  })
  a.post('/api/missing', async () => { throw new HttpError(404, 'job not found', { source: 'batch' }) })
  a.post('/api/boom', async () => { throw new Error('unexpected') })
  a.post('/api/json', async () => ({ ok: true }))
  a.post('/api/refused', async () => {
    try {
      throw Object.assign(new Error('path is outside the library'), { statusCode: 403 })
    } catch (err) {
      throw HttpError.wrap(err, 'tags', { message: 'Tags not written' })
    }
  })
  await a.ready()
  return a
}

const latest = () => queryEvents(getDb(), { limit: 1 }).events[0]

test('a handled 5xx error is logged at error level and replied as {error, details}', async () => {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/mb?x=1' })
  assert.equal(res.statusCode, 500)
  const body = res.json()
  assert.equal(body.error, 'MusicBrainz lookup failed: connect ECONNREFUSED')
  assert.equal(body.stack, undefined)
  const e = latest()
  assert.equal(e.level, 'error')
  assert.equal(e.source, 'musicbrainz')
  assert.equal(e.path, '/music/A/01.flac')
  assert.match(e.message, /MusicBrainz lookup failed: connect ECONNREFUSED/)
  assert.equal(e.details?.code, 'ECONNREFUSED')
  assert.equal(e.details?.route, 'POST /api/mb')
})

test('extra body fields (errors, warnings) are kept in the reply', async () => {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/promote' })
  assert.equal(res.statusCode, 500)
  assert.deepEqual(res.json(), { error: 'Nothing was moved', errors: [{ path: '/x', error: 'EACCES' }], warnings: [] })
  assert.equal(latest().source, 'promote')
})

test('4xx errors are logged as warnings', async () => {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/missing' })
  assert.equal(res.statusCode, 404)
  assert.deepEqual(res.json(), { error: 'job not found' })
  assert.equal(latest().level, 'warn')
  assert.equal(latest().source, 'batch')
})

test('unexpected errors become 500 {error} and are logged under "api"', async () => {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/boom' })
  assert.equal(res.statusCode, 500)
  assert.deepEqual(res.json(), { error: 'unexpected' })
  assert.equal(latest().level, 'error')
  assert.equal(latest().source, 'api')
  assert.match(latest().message, /POST \/api\/boom failed: unexpected/)
})

test("Fastify's own client errors (bad JSON) keep their status", async () => {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/json', headers: { 'content-type': 'application/json' }, payload: '{bad' })
  assert.equal(res.statusCode, 400)
  assert.equal(typeof res.json().error, 'string')
  assert.equal(latest().level, 'warn')
})

test('wrap leaves errors that already carry a 4xx status alone', async () => {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/refused' })
  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.json(), { error: 'path is outside the library' })
})

test('with registerSecurity, path refusals stay security warnings and other errors reach handleError', async () => {
  const a = Fastify()
  registerSecurity(a, { onError: handleError })
  a.get('/api/guarded', async () => { throw new PathAccessError('path is outside the library and inbox folders', 403, '/etc/passwd') })
  a.get('/api/mb', async () => { throw new HttpError(502, 'MusicBrainz is down', { source: 'musicbrainz' }) })
  await a.ready()
  const refused = await a.inject({ method: 'GET', url: '/api/guarded' })
  assert.equal(refused.statusCode, 403)
  assert.equal(latest().source, 'security')
  const failed = await a.inject({ method: 'GET', url: '/api/mb' })
  assert.equal(failed.statusCode, 502)
  assert.deepEqual(failed.json(), { error: 'MusicBrainz is down' })
  assert.equal(latest().source, 'musicbrainz')
})

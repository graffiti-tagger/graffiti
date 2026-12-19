import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { registerSecurity } from '../security.js'
import { PathAccessError } from '../pathGuard.js'

type Warning = { source: string; message: string; extra?: { path?: string | null; details?: Record<string, unknown> | null } }

async function makeApp() {
  const warnings: Warning[] = []
  const app = Fastify()
  registerSecurity(app, { warn: (source, message, extra) => warnings.push({ source, message, extra }) })
  let hits = 0
  app.post<{ Body: { paths?: string[] } }>('/api/write', async (req, reply) => {
    if (!Array.isArray(req.body?.paths)) return reply.code(400).send({ error: 'paths required' })
    hits++
    return { ok: true }
  })
  app.get('/api/read', async () => ({ ok: true }))
  app.get('/api/guarded', async () => { throw new PathAccessError('path is outside the library and inbox folders', 403, '/etc/passwd') })
  app.get('/api/bad', async () => { throw new PathAccessError('path must be absolute', 400, 'x') })
  app.get('/api/boom', async () => { throw new Error('boom') })
  await app.ready()
  return { app, warnings, hits: () => hits }
}

const json = { 'content-type': 'application/json' }
const body = JSON.stringify({ paths: ['/music/a.flac'] })

test('same-origin JSON writes are allowed', async () => {
  const { app, hits } = await makeApp()
  for (const headers of [
    { ...json },
    { ...json, 'sec-fetch-site': 'same-origin', origin: 'http://nas:3001', host: 'nas:3001' },
    { ...json, origin: 'http://nas:3001', host: 'nas:3001' },
    { ...json, 'sec-fetch-site': 'none' },
  ]) {
    const res = await app.inject({ method: 'POST', url: '/api/write', headers, payload: body })
    assert.equal(res.statusCode, 200, JSON.stringify(headers))
  }
  assert.equal(hits(), 4)
})

test('cross-site writes are refused with 403', async () => {
  const { app, warnings, hits } = await makeApp()
  for (const headers of [
    { ...json, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example', host: 'nas:3001' },
    { ...json, 'sec-fetch-site': 'same-site', origin: 'http://nas:8080', host: 'nas:3001' },
    // older browsers without Sec-Fetch-*: Origin must match Host
    { ...json, origin: 'https://evil.example', host: 'nas:3001' },
    { ...json, origin: 'null', host: 'nas:3001' },
  ]) {
    const res = await app.inject({ method: 'POST', url: '/api/write', headers, payload: body })
    assert.equal(res.statusCode, 403, JSON.stringify(headers))
    assert.ok(res.json().error)
  }
  assert.equal(hits(), 0)
  assert.equal(warnings.length, 4)
  assert.equal(warnings[0].source, 'security')
})

test('a reverse proxy that rewrites Host still works when X-Forwarded-Host matches', async () => {
  const { app } = await makeApp()
  const res = await app.inject({
    method: 'POST', url: '/api/write', payload: body,
    headers: { ...json, origin: 'https://music.example', host: 'graffiti:3001', 'x-forwarded-host': 'music.example' },
  })
  assert.equal(res.statusCode, 200)
})

test('cross-site "simple" requests (text/plain, form posts) cannot drive write endpoints', async () => {
  const { app, hits } = await makeApp()
  // Even without Origin or Sec-Fetch-* headers, only JSON bodies are parsed
  for (const [type, payload] of [
    ['text/plain', body],
    ['text/plain;charset=UTF-8', body],
    ['application/x-www-form-urlencoded', 'paths=%2Fmusic%2Fa.flac'],
  ]) {
    const res = await app.inject({ method: 'POST', url: '/api/write', headers: { 'content-type': type }, payload })
    assert.equal(res.statusCode, 415, type)
  }
  assert.equal(hits(), 0)
})

test('no CORS headers are sent', async () => {
  const { app } = await makeApp()
  const res = await app.inject({ method: 'GET', url: '/api/read', headers: { origin: 'https://evil.example' } })
  assert.equal(res.headers['access-control-allow-origin'], undefined)
  const pre = await app.inject({ method: 'OPTIONS', url: '/api/write', headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT' } })
  assert.equal(pre.headers['access-control-allow-origin'], undefined)
})

test('PathAccessError becomes 403 or 400 with an {error} body and a security warning', async () => {
  const { app, warnings } = await makeApp()
  const res = await app.inject({ method: 'GET', url: '/api/guarded' })
  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.json(), { error: 'path is outside the library and inbox folders' })
  assert.equal(warnings[0].source, 'security')
  assert.equal(warnings[0].extra?.path, '/etc/passwd')

  const bad = await app.inject({ method: 'GET', url: '/api/bad' })
  assert.equal(bad.statusCode, 400)
  assert.deepEqual(bad.json(), { error: 'path must be absolute' })
})

test('other errors keep the default 500 handling', async () => {
  const { app, warnings } = await makeApp()
  const res = await app.inject({ method: 'GET', url: '/api/boom' })
  assert.equal(res.statusCode, 500)
  assert.equal(warnings.length, 0)
})

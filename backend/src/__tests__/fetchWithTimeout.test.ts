import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchWithTimeout, FetchTimeoutError, idleTimeout } from '../fetchWithTimeout.js'
import { getDb } from '../db.js'

let dir: string
let server: http.Server
let base: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-fetch-'))
  process.env.GT_DATA_DIR = dir
  server = http.createServer((req, res) => {
    if (req.url === '/ok') { res.setHeader('content-type', 'application/json'); res.end('{"a":1}') }
    else if (req.url === '/missing') { res.statusCode = 404; res.end('nope') }
    else if (req.url === '/slow-body') { res.writeHead(200); res.write('{"a":') } // body never finishes
    // anything else: never respond
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(async () => {
  server.closeAllConnections()
  await new Promise(r => server.close(r))
  await rm(dir, { recursive: true, force: true })
})

test('returns the response when the server answers in time', async () => {
  const res = await fetchWithTimeout(`${base}/ok`, {}, 2000)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/json')
  assert.deepEqual(await res.json(), { a: 1 })
  const missing = await fetchWithTimeout(`${base}/missing`, {}, 2000)
  assert.equal(missing.status, 404)
  assert.equal(await missing.text(), 'nope')
})

test('aborts when the server never responds, and logs it', async () => {
  const started = Date.now()
  await assert.rejects(fetchWithTimeout(`${base}/hang?key=secret`, {}, 200, { source: 'musicbrainz' }), (err: Error) => {
    assert.ok(err instanceof FetchTimeoutError)
    assert.match(err.message, /^127\.0\.0\.1:\d+ request timed out after 0\.2s$/)
    return true
  })
  assert.ok(Date.now() - started < 2000)
  const events = getDb().prepare("SELECT details FROM events WHERE source = 'musicbrainz'").all() as { details: string }[]
  assert.equal(events.length, 1)
  assert.ok(!events[0].details.includes('secret'), 'query string is not logged')
})

test('aborts when the body stalls after the headers', async () => {
  await assert.rejects(fetchWithTimeout(`${base}/slow-body`, {}, 300, { logTimeout: false }), FetchTimeoutError)
})

test('idleTimeout fires only after a quiet period', async () => {
  const idle = idleTimeout(150)
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 80))
    idle.touch()
  }
  assert.equal(idle.signal.aborted, false)
  await new Promise(r => setTimeout(r, 250))
  assert.equal(idle.signal.aborted, true)
  assert.ok(idle.signal.reason instanceof FetchTimeoutError)
  idle.clear()
})

test('the current job\'s cancel aborts a request with CancelledError, not a timeout', async () => {
  const { withSignal, CancelledError } = await import('../cancel.js')
  const ctrl = new AbortController()
  const p = withSignal(ctrl.signal, () => fetchWithTimeout(`${base}/never`, {}, 10_000))
  setTimeout(() => ctrl.abort(), 50)
  await assert.rejects(p, CancelledError)
  await assert.rejects(withSignal(ctrl.signal, () => fetchWithTimeout(`${base}/ok`, {}, 10_000)), CancelledError)
})

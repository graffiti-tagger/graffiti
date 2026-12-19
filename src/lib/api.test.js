import { strict as assert } from 'node:assert'
import { test, afterEach } from 'node:test'
import { getJSON, sendJSON, ApiError, errorMessage } from './api.js'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

function stubFetch(status, body, calls = []) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return new Response(text, { status, headers: { 'Content-Type': 'application/json' } })
  }
  return calls
}

test('getJSON returns the parsed body on 2xx', async () => {
  stubFetch(200, { a: 1 })
  assert.deepEqual(await getJSON('/api/x'), { a: 1 })
})

test('getJSON throws ApiError with the server error message and body on non-2xx', async () => {
  stubFetch(500, { error: 'boom', errors: [{ path: '/a', error: 'x' }] })
  await assert.rejects(getJSON('/api/x'), err => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.message, 'boom')
    assert.equal(err.status, 500)
    assert.deepEqual(err.body.errors, [{ path: '/a', error: 'x' }])
    return true
  })
})

test('getJSON falls back to the status when the error body has no message', async () => {
  stubFetch(404, {})
  await assert.rejects(getJSON('/api/x'), /404/)
})

test('getJSON throws on an unparseable body, even with 2xx', async () => {
  stubFetch(200, '<html>proxy error</html>')
  await assert.rejects(getJSON('/api/x'), err => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.status, 200)
    assert.match(err.message, /invalid response/i)
    return true
  })
})

test('non-JSON error body still reports the status', async () => {
  stubFetch(502, 'Bad Gateway')
  await assert.rejects(getJSON('/api/x'), err => err.status === 502 && /502/.test(err.message))
})

test('network failure is wrapped in ApiError with status 0', async () => {
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await assert.rejects(getJSON('/api/x'), err => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.status, 0)
    assert.match(err.message, /Failed to fetch/)
    return true
  })
})

test('aborts are rethrown untouched', async () => {
  const abort = new DOMException('aborted', 'AbortError')
  globalThis.fetch = async () => { throw abort }
  await assert.rejects(getJSON('/api/x'), err => err === abort)
})

test('sendJSON sends a JSON body with the method and returns the parsed response', async () => {
  const calls = stubFetch(200, { ok: true })
  assert.deepEqual(await sendJSON('/api/x', 'PUT', { b: 2 }), { ok: true })
  assert.equal(calls[0].init.method, 'PUT')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
  assert.equal(calls[0].init.body, '{"b":2}')
})

test('sendJSON returns null for an empty 2xx body', async () => {
  globalThis.fetch = async () => new Response(null, { status: 204 })
  assert.equal(await sendJSON('/api/x', 'DELETE'), null)
})

test('sendJSON throws ApiError on non-2xx', async () => {
  stubFetch(400, { error: 'bad value' })
  await assert.rejects(sendJSON('/api/x', 'POST', {}), err => err.message === 'bad value' && err.status === 400)
})

test('errorMessage reads Error, string and unknown values', () => {
  assert.equal(errorMessage(new Error('x')), 'x')
  assert.equal(errorMessage('y'), 'y')
  assert.equal(errorMessage(null), 'Unknown error')
})

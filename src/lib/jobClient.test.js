import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJobClient, jobProgressText, isActiveJob } from './jobClient.js'

// A fake EventSource the test drives by hand
function fakeStream() {
  const opened = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.readyState = 1; opened.push(this) }
    send(message) { this.onmessage?.({ data: JSON.stringify(message) }) }
    close() { this.readyState = 2 }
  }
  return { FakeEventSource, opened }
}

const job = (id, status = 'running', extra = {}) => ({ id, kind: 'replaygain', label: 'RG', status, done: 0, total: 2, unit: 'files', ...extra })
const tick = () => new Promise(r => setTimeout(r, 0))

test('one shared stream for every job; the jobs list follows it', async () => {
  const { FakeEventSource, opened } = fakeStream()
  const client = createJobClient({ EventSource: FakeEventSource, getJSON: async () => ({}), sendJSON: async () => ({}) })
  const seen = []
  const stop1 = client.subscribe(list => seen.push(list.map(j => `${j.id}:${j.status}`)))
  const stop2 = client.subscribe(() => {})
  assert.equal(opened.length, 1)
  assert.equal(opened[0].url, '/api/jobs/stream')
  opened[0].send({ type: 'jobs', jobs: [job('a')] })
  opened[0].send({ type: 'job', job: job('b') })
  opened[0].send({ type: 'job', job: job('a', 'done') })
  assert.deepEqual(seen.at(-1), ['a:done', 'b:running'])
  stop1(); stop2()
})

test('follow: backlog first, then live events, without repeats, until the job ends', async () => {
  const { FakeEventSource, opened } = fakeStream()
  let release
  const backlog = new Promise(r => { release = r })
  const client = createJobClient({
    EventSource: FakeEventSource,
    getJSON: async url => { assert.equal(url, '/api/jobs/j1/events?after=0'); await backlog; return { job: job('j1'), events: [{ seq: 1, event: 'a' }, { seq: 2, event: 'b' }] } },
    sendJSON: async () => ({}),
  })
  const got = []
  const updates = []
  const done = client.follow('j1', { onEvent: e => got.push(e), onUpdate: j => updates.push(j.done) })
  await tick()
  // Live events that arrive while the backlog is loading: 2 repeats it, 3 is new
  opened[0].send({ type: 'event', jobId: 'j1', seq: 2, event: 'b' })
  opened[0].send({ type: 'event', jobId: 'j1', seq: 3, event: 'c' })
  opened[0].send({ type: 'event', jobId: 'other', seq: 1, event: 'x' })
  release()
  await tick(); await tick()
  opened[0].send({ type: 'event', jobId: 'j1', seq: 4, event: 'd' })
  opened[0].send({ type: 'job', job: job('j1', 'running', { done: 1 }) })
  opened[0].send({ type: 'job', job: job('j1', 'done', { done: 2 }) })
  const final = await done
  assert.equal(final.status, 'done')
  assert.deepEqual(got, ['a', 'b', 'c', 'd'])
  assert.ok(updates.includes(1))
})

test('follow a job that has already finished: its backlog, then done', async () => {
  const { FakeEventSource } = fakeStream()
  const client = createJobClient({
    EventSource: FakeEventSource,
    getJSON: async () => ({ job: job('j2', 'failed', { error: 'rsgain broke' }), events: [{ seq: 1, event: 'a' }] }),
    sendJSON: async () => ({}),
  })
  const got = []
  const final = await client.follow('j2', { onEvent: e => got.push(e) })
  assert.equal(final.status, 'failed')
  assert.deepEqual(got, ['a'])
})

test('run: starts the job (202), follows it, and returns its result; a failed job throws', async () => {
  const { FakeEventSource, opened } = fakeStream()
  const posted = []
  const client = createJobClient({
    EventSource: FakeEventSource,
    getJSON: async url => url.includes('ok')
      ? { job: job('ok', 'done', { result: { n: 3 } }), events: [] }
      : { job: job('bad', 'failed', { error: 'rsgain broke' }), events: [] },
    sendJSON: async (url, method, body) => { posted.push([url, method, body]); return { jobId: body.which, job: job(body.which) } },
  })
  const result = await client.run('/api/x', { which: 'ok' })
  assert.deepEqual(result, { n: 3 })
  assert.deepEqual(posted[0], ['/api/x', 'POST', { which: 'ok' }])
  await assert.rejects(client.run('/api/x', { which: 'bad' }), /rsgain broke/)
  assert.equal(opened.length, 1)
})

test('a cancelled run throws an error that says so', async () => {
  const { FakeEventSource } = fakeStream()
  const client = createJobClient({
    EventSource: FakeEventSource,
    getJSON: async () => ({ job: job('c', 'cancelled', { done: 1, total: 4 }), events: [] }),
    sendJSON: async () => ({ jobId: 'c', job: job('c') }),
  })
  await assert.rejects(client.run('/api/x'), err => err.cancelled === true && /Cancelled after 1 of 4 files/.test(err.message))
})

test('tagged jobs: busy while a job with that tag runs, also for a new page', async () => {
  const { FakeEventSource, opened } = fakeStream()
  const storage = new Map()
  const store = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) }
  const deps = { EventSource: FakeEventSource, getJSON: async () => ({ job: job('t1'), events: [] }), sendJSON: async () => ({ jobId: 't1', job: job('t1') }), storage: store }
  const client = createJobClient(deps)
  client.subscribe(() => {})
  client.run('/api/x', {}, { tag: 'replaygain:/m/A' }).catch(() => {})
  await tick()
  assert.equal(client.busy('replaygain:/m/A'), true)
  assert.equal(client.busy('replaygain:/m/B'), false)
  // Another client (a reload) reads the tags back
  const again = createJobClient(deps)
  again.subscribe(() => {})
  opened.at(-1).send({ type: 'jobs', jobs: [job('t1')] })
  assert.equal(again.busy('replaygain:/m/A'), true)
  opened.at(-1).send({ type: 'job', job: job('t1', 'done') })
  assert.equal(again.busy('replaygain:/m/A'), false)
})

test('busy: a job whose key is the tag counts, wherever it was started', () => {
  const { FakeEventSource, opened } = fakeStream()
  const client = createJobClient({ EventSource: FakeEventSource, getJSON: async () => ({}), sendJSON: async () => ({}) })
  client.subscribe(() => {})
  opened[0].send({ type: 'jobs', jobs: [job('k', 'running', { key: 'replaygain:/m/A' })] })
  assert.equal(client.busy('replaygain:/m/A'), true)
  assert.equal(client.busy('replaygain:/m/B'), false)
})

test('jobProgressText and isActiveJob', () => {
  assert.equal(jobProgressText(job('a', 'running', { done: 0, total: 6, result: { note: 'Waiting for another run' } })), 'Waiting for another run')
  assert.equal(jobProgressText(job('a', 'running', { done: 3, total: 10 })), '3 of 10 files')
  assert.equal(jobProgressText(job('a', 'running', { done: 0, total: 0 })), 'Starting…')
  assert.equal(jobProgressText(job('a', 'cancelling', { done: 1, total: 2 })), 'Cancelling… 1 of 2 files')
  assert.equal(jobProgressText({ status: 'running', done: 2, total: 5, unit: 'items' }), '2 of 5')
  assert.equal(isActiveJob(job('a', 'cancelling')), true)
  assert.equal(isActiveJob(job('a', 'failed')), false)
})

test('without a stream, follow polls the job until it ends', async () => {
  const answers = [
    { job: job('p'), events: [{ seq: 1, event: 'a' }] },
    { job: job('p', 'done'), events: [{ seq: 2, event: 'b' }] },
  ]
  const urls = []
  const client = createJobClient({ EventSource: undefined, getJSON: async url => { urls.push(url); return answers.shift() }, sendJSON: async () => ({}), pollMs: 5 })
  const got = []
  const final = await client.follow('p', { onEvent: e => got.push(e) })
  assert.equal(final.status, 'done')
  assert.deepEqual(got, ['a', 'b'])
  assert.deepEqual(urls, ['/api/jobs/p/events?after=0', '/api/jobs/p/events?after=1'])
})

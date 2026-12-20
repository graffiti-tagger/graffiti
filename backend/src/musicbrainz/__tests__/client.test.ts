import { test, describe, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.GT_DATA_DIR = await mkdtemp(join(tmpdir(), 'gt-mbclient-db-'))

const { getDb } = await import('../../db.js')
const { queryEvents, clearEvents } = await import('../../eventLog.js')
const { CancelledError, withSignal } = await import('../../cancel.js')
const { USER_AGENT } = await import('../../constants.js')
const {
  MusicBrainzClient, MusicBrainzNotFoundError, MusicBrainzUnavailableError, MusicBrainzBadResponseError,
  MUSICBRAINZ_BASE_URL, musicbrainzCredentials, parseRetryAfter,
} = await import('../client.js')
type Clock = import('../../rateLimiter.js').Clock

after(() => getDb().close())
beforeEach(() => clearEvents(getDb()))

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>

/** Replaces fetch for one test; records each request. */
function mockFetch(t: { mock: { method: (...a: never[]) => unknown } }, handler: Handler) {
  const calls: Array<{ url: string; init?: RequestInit; at: number }> = []
  ;(t.mock.method as (o: object, k: string, f: unknown) => unknown)(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init, at: Date.now() })
    return handler(String(input), init)
  })
  return calls
}

/** A clock whose sleeps return at once and move time on. */
function fakeClock(): Clock & { sleeps: number[] } {
  let now = 0
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => now,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new CancelledError()
      sleeps.push(ms)
      now += ms
    },
  }
}

/** A clock whose sleeps wait until the test releases them. Time stands still. */
function heldClock(): Clock & { waiting: { ms: number; resolve: () => void }[]; release: () => void } {
  const waiting: { ms: number; resolve: () => void }[] = []
  return {
    waiting,
    now: () => 0,
    sleep: ms => new Promise<void>(resolve => { waiting.push({ ms, resolve }) }),
    release: () => { for (const w of waiting) w.resolve() },
  }
}

/** Lets pending promises run until `cond` holds. */
async function until(cond: () => boolean) {
  for (let turns = 0; !cond(); turns++) {
    if (turns > 10_000) throw new Error('condition never held')
    await new Promise(r => setImmediate(r))
  }
}

const recording = { id: 'rec', title: 'Song', 'artist-credit': [{ name: 'Artist', artist: { id: 'a', name: 'Artist' } }], releases: [] }
const busy = (headers: Record<string, string> = {}) => new Response('busy', { status: 503, headers })
const mbEvents = () => queryEvents(getDb(), { source: 'musicbrainz' }).events

describe('requests', () => {
  test('go to the one base URL with the one User-Agent', async t => {
    const calls = mockFetch(t, () => Response.json(recording))
    await new MusicBrainzClient({ minGapMs: 0 }).getRecording('rec')
    assert.ok(calls[0].url.startsWith(`${MUSICBRAINZ_BASE_URL}/recording/rec?`))
    assert.equal((calls[0].init?.headers as Record<string, string>)['User-Agent'], USER_AGENT)
  })

  test('a different base URL (a mirror) changes every request', async t => {
    const calls = mockFetch(t, url => url.includes('/release?') ? Response.json({ releases: [] }) : Response.json(recording))
    const client = new MusicBrainzClient({ minGapMs: 0, baseUrl: 'http://mirror.local:5000/ws/2' })
    await client.getRecording('rec')
    await client.searchReleases('Artist', 'Album')
    await client.getRelease('rel')
    assert.ok(calls.every(c => c.url.startsWith('http://mirror.local:5000/ws/2/')), calls.map(c => c.url).join('\n'))
  })

  test('a search with no artist or album sends nothing', async t => {
    const calls = mockFetch(t, () => Response.json({ releases: [] }))
    assert.deepEqual(await new MusicBrainzClient({ minGapMs: 0 }).searchReleases('', ''), [])
    assert.equal(calls.length, 0)
  })

  test('credentials from Settings are sent as Basic auth', async t => {
    const calls = mockFetch(t, () => Response.json(recording))
    const creds = musicbrainzCredentials({ musicbrainz: { username: 'user', password: 'pass', acoustidUserKey: '' } })
    await new MusicBrainzClient({ minGapMs: 0 }).getRecording('rec', creds)
    assert.ok((calls[0].init?.headers as Record<string, string>).Authorization.startsWith('Basic '))
    assert.equal(musicbrainzCredentials({ musicbrainz: { username: '', password: '', acoustidUserKey: '' } }), undefined)
  })
})

describe('rate limit', () => {
  test('spaces requests from concurrent callers, whatever they ask for', async t => {
    mockFetch(t, url => url.includes('/release?') ? Response.json({ releases: [] }) : Response.json(recording))
    // Time stands still, so each caller's wait is its distance from the first request
    const sleeps: number[] = []
    const client = new MusicBrainzClient({ minGapMs: 1000, clock: { now: () => 0, sleep: async ms => { sleeps.push(ms) } } })
    await Promise.all([
      client.getRecording('a'),
      client.searchReleases('Artist', 'Album'),
      client.getRelease('b'),
      client.getRecording('c'),
    ])
    assert.deepEqual(sleeps.sort((a, b) => a - b), [1000, 2000, 3000])
  })

  test('concurrent callers take at least one gap per request in real time', async t => {
    const GAP = 40
    const calls = mockFetch(t, () => Response.json(recording))
    const client = new MusicBrainzClient({ minGapMs: GAP })
    const start = Date.now()
    await Promise.all(['a', 'b', 'c', 'd'].map(id => client.getRecording(id)))
    assert.equal(calls.length, 4)
    assert.ok(Date.now() - start >= 3 * GAP - 5, `took ${Date.now() - start}ms`)
  })

  test('the first request does not wait', async t => {
    mockFetch(t, () => Response.json(recording))
    const clock = fakeClock()
    await new MusicBrainzClient({ clock }).getRecording('rec')
    assert.deepEqual(clock.sleeps, [])
  })
})

describe('retries', () => {
  for (const scenario of [
    { name: 'succeeds on the final retry', statuses: [503, 503, 503, 200], sleeps: [1000, 3000, 5000] },
    { name: 'stops retrying after success', statuses: [503, 200], sleeps: [1000] },
    { name: 'retries 429 like 503', statuses: [429, 200], sleeps: [1000] },
  ]) {
    test(scenario.name, async t => {
      let n = 0
      mockFetch(t, () => {
        const status = scenario.statuses[n++]
        return status === 200 ? Response.json(recording) : new Response(null, { status })
      })
      const clock = fakeClock()
      const rec = await new MusicBrainzClient({ clock }).getRecording('rec')
      assert.equal(rec.id, 'rec')
      assert.equal(n, scenario.statuses.length)
      assert.deepEqual(clock.sleeps, scenario.sleeps)
      assert.equal(mbEvents().length, 0, 'a request that succeeds in the end logs nothing')
    })
  }

  test('waits as long as Retry-After asks', async t => {
    let n = 0
    mockFetch(t, () => n++ === 0 ? busy({ 'Retry-After': '7' }) : Response.json(recording))
    const clock = fakeClock()
    await new MusicBrainzClient({ clock }).getRecording('rec')
    assert.deepEqual(clock.sleeps, [7000])
  })

  test('Retry-After holds back every caller, not just the one that got the 503', async t => {
    let first = true
    const calls = mockFetch(t, url => {
      if (url.includes('/a?') && first) { first = false; return busy({ 'Retry-After': '1' }) }
      return Response.json(recording)
    })
    const clock = heldClock()
    const client = new MusicBrainzClient({ minGapMs: 0, clock })
    const a = client.getRecording('a')
    await until(() => clock.waiting.length === 1) // a has had its 503 and waits to retry
    const b = client.getRecording('b')
    await until(() => clock.waiting.length === 2)
    // b, which never got a 503, waits out the same second before it asks
    assert.deepEqual(clock.waiting.map(w => w.ms), [1000, 1000])
    assert.equal(calls.length, 1)
    clock.release()
    await Promise.all([a, b])
    assert.equal(calls.length, 3)
  })

  test('gives up after three retries with an unavailable error and logs one event', async t => {
    let n = 0
    mockFetch(t, () => { n++; return busy() })
    const err = await new MusicBrainzClient({ clock: fakeClock() }).getRecording('rec').catch(e => e)
    assert.ok(err instanceof MusicBrainzUnavailableError)
    assert.equal(err.status, 503)
    assert.equal(err.message, 'MusicBrainz HTTP 503')
    assert.equal(n, 4)
    const events = mbEvents()
    assert.equal(events.length, 1)
    assert.equal(events[0].details?.attempts, 4)
    assert.equal(events[0].level, 'warn')
  })

  test('parses Retry-After seconds and HTTP dates, capped at 30 seconds', () => {
    assert.equal(parseRetryAfter('2'), 2000)
    assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000)
    assert.equal(parseRetryAfter('3600'), 30_000)
    assert.equal(parseRetryAfter(null), undefined)
    assert.equal(parseRetryAfter('soon'), undefined)
  })
})

describe('errors', () => {
  test('404 is not found, without retries', async t => {
    let n = 0
    mockFetch(t, () => { n++; return new Response('{"error":"Not Found"}', { status: 404 }) })
    const err = await new MusicBrainzClient({ clock: fakeClock() }).getRelease('gone').catch(e => e)
    assert.ok(err instanceof MusicBrainzNotFoundError)
    assert.equal(err.kind, 'not-found')
    assert.equal(n, 1)
  })

  test('500 is unavailable, without retries', async t => {
    let n = 0
    mockFetch(t, () => { n++; return new Response('oops', { status: 500 }) })
    const err = await new MusicBrainzClient({ clock: fakeClock() }).getRelease('x').catch(e => e)
    assert.ok(err instanceof MusicBrainzUnavailableError)
    assert.equal(n, 1)
  })

  test('a network failure is unavailable', async t => {
    mockFetch(t, () => { throw new TypeError('fetch failed') })
    const err = await new MusicBrainzClient({ clock: fakeClock() }).getRelease('x').catch(e => e)
    assert.ok(err instanceof MusicBrainzUnavailableError)
    assert.match(err.message, /fetch failed/)
  })

  test('other 4xx and non-JSON bodies are bad responses, logged as errors', async t => {
    let n = 0
    mockFetch(t, () => n++ === 0 ? new Response('bad', { status: 400 }) : new Response('<html>', { status: 200 }))
    const client = new MusicBrainzClient({ clock: fakeClock() })
    const first = await client.getRelease('x').catch(e => e)
    const second = await client.getRelease('x').catch(e => e)
    assert.ok(first instanceof MusicBrainzBadResponseError)
    assert.equal(first.status, 400)
    assert.ok(second instanceof MusicBrainzBadResponseError)
    assert.match(second.message, /not JSON/)
    assert.deepEqual(mbEvents().map(e => e.level), ['error', 'error'])
  })
})

describe('cancel', () => {
  test('aborts a request in flight with CancelledError and logs nothing', async t => {
    mockFetch(t, (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
    }))
    const job = new AbortController()
    const pending = withSignal(job.signal, () => new MusicBrainzClient({ minGapMs: 0 }).getRecording('rec'))
    setTimeout(() => job.abort(), 10)
    await assert.rejects(pending, CancelledError)
    assert.equal(mbEvents().length, 0)
  })

  test('stops waiting for the rate limiter', async t => {
    const calls = mockFetch(t, () => Response.json(recording))
    const client = new MusicBrainzClient({ minGapMs: 60_000 })
    await client.getRecording('first')
    const job = new AbortController()
    const start = Date.now()
    const pending = withSignal(job.signal, () => client.getRecording('second'))
    setTimeout(() => job.abort(), 10)
    await assert.rejects(pending, CancelledError)
    assert.ok(Date.now() - start < 1000)
    assert.equal(calls.length, 1)
  })

  test('stops waiting for a retry', async t => {
    let n = 0
    mockFetch(t, () => { n++; return busy({ 'Retry-After': '20' }) })
    const job = new AbortController()
    const pending = withSignal(job.signal, () => new MusicBrainzClient({ minGapMs: 0 }).getRecording('rec'))
    setTimeout(() => job.abort(), 20)
    await assert.rejects(pending, CancelledError)
    assert.equal(n, 1)
  })
})

import { describe, test, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { fetchCoverArt } from '../coverart.js'

const RID = '11111111-2222-3333-4444-555555555555'
const GID = '66666666-7777-8888-9999-aaaaaaaaaaaa'

afterEach(() => mock.restoreAll())

describe('fetchCoverArt', () => {
  test('returns release art', async () => {
    mock.method(globalThis, 'fetch', async () => new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } }))
    const r = await fetchCoverArt({ releaseId: RID })
    assert.equal(r?.mimeType, 'image/png')
    assert.equal(r?.source, 'release')
  })

  test('falls back to release group on 404', async () => {
    const responses = [
      new Response('', { status: 404 }),
      new Response(Buffer.from([1]), { headers: { 'content-type': 'image/jpeg' } }),
    ]
    mock.method(globalThis, 'fetch', async () => responses.shift())
    const r = await fetchCoverArt({ releaseId: RID, releaseGroupId: GID })
    assert.equal(r?.source, 'release-group')
  })

  test('ignores invalid ids', async () => {
    const f = mock.method(globalThis, 'fetch', async () => new Response(''))
    assert.equal(await fetchCoverArt({ releaseId: '../x' }), null)
    assert.equal(f.mock.callCount(), 0)
  })

  test('gives up on a download that stalls', { timeout: 2000 }, async t => {
    // The time limit (AbortSignal.timeout) doesn't keep the process alive,
    // and nothing else would while the fake request waits.
    const keepAlive = setInterval(() => {}, 1000)
    t.after(() => clearInterval(keepAlive))
    // A request that never answers unless it is aborted
    mock.method(globalThis, 'fetch', (_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
    }))
    await assert.rejects(fetchCoverArt({ releaseId: RID }, '-1200', 50))
  })
})

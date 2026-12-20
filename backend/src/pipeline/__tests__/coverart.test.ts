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

describe('listCoverArt and fetchCoverImage', () => {
  const caaJson = (release: string, images: unknown[]) => new Response(JSON.stringify({ release: `https://musicbrainz.org/release/${release}`, images }), { headers: { 'content-type': 'application/json' } })

  test('lists a release\'s images with their types, and the picture type each maps to', async () => {
    const urls: string[] = []
    mock.method(globalThis, 'fetch', async (url: string) => {
      urls.push(String(url))
      return caaJson(RID, [
        { id: 111, types: ['Front'], front: true, comment: '' },
        { id: '222', types: ['Back', 'Spine'], front: false, comment: 'scan' },
        { id: 333, types: ['Tray'], front: false, comment: '' },
      ])
    })
    const { listCoverArt } = await import('../coverart.js')
    const listing = await listCoverArt('release', RID)
    assert.deepEqual(urls, [`https://coverartarchive.org/release/${RID}`])
    assert.deepEqual(listing, {
      releaseId: RID,
      images: [
        { imageId: '111', types: ['Front'], front: true, comment: '', pictureType: 3 },
        { imageId: '222', types: ['Back', 'Spine'], front: false, comment: 'scan', pictureType: 4 },
        { imageId: '333', types: ['Tray'], front: false, comment: '', pictureType: 0 },
      ],
    })
  })

  test('a release group\'s listing names the release its images come from', async () => {
    const OTHER = '99999999-2222-3333-4444-555555555555'
    mock.method(globalThis, 'fetch', async () => caaJson(OTHER, [{ id: 5, types: ['Front'], front: true }]))
    const { listCoverArt } = await import('../coverart.js')
    const listing = await listCoverArt('release-group', GID)
    assert.equal(listing?.releaseId, OTHER)
    assert.equal(listing?.images[0].imageId, '5')
  })

  test('no art (404) is null; invalid ids are not looked up', async () => {
    const f = mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }))
    const { listCoverArt } = await import('../coverart.js')
    assert.equal(await listCoverArt('release', RID), null)
    assert.equal(await listCoverArt('release', '../x'), null)
    assert.equal(f.mock.callCount(), 1)
  })

  test('fetchCoverImage downloads one image at a size', async () => {
    const urls: string[] = []
    mock.method(globalThis, 'fetch', async (url: string) => { urls.push(String(url)); return new Response(Buffer.from([1, 2]), { headers: { 'content-type': 'image/jpeg' } }) })
    const { fetchCoverImage } = await import('../coverart.js')
    const img = await fetchCoverImage(RID, '222', '-500')
    assert.equal(img?.mimeType, 'image/jpeg')
    assert.equal(img?.data.length, 2)
    await fetchCoverImage(RID, '222', '')
    assert.deepEqual(urls, [`https://coverartarchive.org/release/${RID}/222-500`, `https://coverartarchive.org/release/${RID}/222`])
    assert.equal(await fetchCoverImage(RID, '22x', ''), null)
  })
})

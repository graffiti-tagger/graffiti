// The iTunes Search API client, on mocked responses: UPC lookup, keyword
// ranking, artwork sizes, the rate limit, and the image download's checks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ITunesClient, rankITunesAlbums, artworkUrlAt, checkArtworkUrl, isPrivateAddress, type ITunesAlbum } from '../itunes.js'
import { CancelledError } from '../../cancel.js'
import type { Clock } from '../../rateLimiter.js'

function fakeClock(): Clock & { sleeps: number[] } {
  const sleeps: number[] = []
  return {
    sleeps, now: () => 0,
    sleep: async (ms, signal) => { if (signal?.aborted) throw new CancelledError(); sleeps.push(ms) },
  }
}

const ART = 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/cc/source/100x100bb.jpg'
const item = (over: Record<string, unknown> = {}) => ({
  wrapperType: 'collection', collectionType: 'Album', collectionId: 1, collectionName: 'Album', artistName: 'Artist',
  releaseDate: '2002-03-04T08:00:00Z', trackCount: 10, country: 'USA', artworkUrl100: ART,
  collectionViewUrl: 'https://music.apple.com/us/album/album/1', ...over,
})
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'text/javascript' } })
const publicDns = async () => [{ address: '23.1.2.3', family: 4 }]

function client(handler: (url: string, init?: RequestInit) => Response | Promise<Response>, clock = fakeClock()) {
  const urls: string[] = []
  const c = new ITunesClient({
    fetch: async (url, init) => { urls.push(String(url)); return handler(String(url), init) },
    clock, lookup: publicDns,
  })
  return { c, urls, clock }
}

test('lookupUpc asks for the album by barcode in the store country, and marks it exact', async () => {
  const { c, urls } = client(() => json({ resultCount: 1, results: [item({ collectionId: 42 })] }))
  const hit = await c.lookupUpc('0602527290444', 'gb')
  assert.equal(urls[0], 'https://itunes.apple.com/lookup?upc=0602527290444&entity=album&country=GB')
  assert.equal(hit?.collectionId, 42)
  assert.equal(hit?.match, 'upc')
  assert.equal(hit?.year, '2002')
  assert.equal(hit?.trackCount, 10)
})

test('lookupUpc: no result is null, and a malformed barcode is not sent', async () => {
  const { c, urls } = client(() => json({ resultCount: 0, results: [] }))
  assert.equal(await c.lookupUpc('0602527290444', 'US'), null)
  assert.equal(await c.lookupUpc('abc', 'US'), null)
  assert.equal(await c.lookupUpc('0602527290444', 'USA'), null)
  assert.equal(urls.length, 1)
})

test('search asks for albums by artist and title and ranks them', async () => {
  const { c, urls } = client(() => json({
    resultCount: 4, results: [
      item({ collectionId: 1, collectionName: 'Album - Single', trackCount: 1 }),
      item({ collectionId: 2, collectionName: 'Other Thing', artistName: 'Someone Else' }),
      item({ collectionId: 3, collectionName: 'Album (Remastered 2015)', releaseDate: '2015-01-01T00:00:00Z' }),
      item({ collectionId: 4, collectionName: 'Album', releaseDate: '2002-01-01T00:00:00Z' }),
    ],
  }))
  const found = await c.search('Artist', 'Album', 'US', { year: '2002', trackCount: 10 })
  const u = new URL(urls[0])
  assert.equal(u.origin + u.pathname, 'https://itunes.apple.com/search')
  assert.equal(u.searchParams.get('term'), 'Artist Album')
  assert.equal(u.searchParams.get('entity'), 'album')
  assert.equal(u.searchParams.get('country'), 'US')
  assert.equal(u.searchParams.get('limit'), '25')
  // An unrelated album is dropped; the same year and track count win
  assert.deepEqual(found.map(a => a.collectionId), [4, 3, 1])
  assert.ok(found.every(a => a.match === 'keyword'))
})

test('rankITunesAlbums: artist and title first, then year, then track count', () => {
  const a = (collectionId: number, title: string, artist: string, year: string, trackCount: number): ITunesAlbum => ({
    collectionId, title, artist, year, trackCount, country: 'USA', artworkUrl100: ART, viewUrl: null, match: 'keyword',
  })
  const ranked = rankITunesAlbums([
    a(1, 'Album', 'Other Artist', '2002', 10),
    a(2, 'Album - EP', 'Artist', '1999', 4),
    a(3, 'Album', 'Artist', '2001', 12),
    a(4, 'Album', 'Artist', '2002', 12),
    a(5, 'Album', 'Artist', '2002', 10),
  ], { artist: 'Artist', album: 'Album', year: '2002', trackCount: 10 })
  assert.deepEqual(ranked.map(r => r.collectionId), [5, 4, 3, 2, 1])
})

test('artworkUrlAt rewrites the size segment only', () => {
  assert.equal(artworkUrlAt(ART, 3000), ART.replace('100x100bb.jpg', '3000x3000bb.jpg'))
  assert.equal(artworkUrlAt(ART.replace('.jpg', '.png'), 600), ART.replace('100x100bb.jpg', '600x600bb.png'))
  assert.equal(artworkUrlAt('https://is1-ssl.mzstatic.com/image/x.jpg', 600), null)
})

test('fetchArtwork falls back from 3000 to 1200 to 600 when a size fails', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  const { c, urls } = client(url => url.includes('3000x3000') || url.includes('1200x1200')
    ? new Response('no', { status: 404 })
    : new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } }))
  const got = await c.fetchArtwork(ART, 'original')
  assert.deepEqual(urls.map(u => u.match(/\/(\d+)x\d+bb/)?.[1]), ['3000', '1200', '600'])
  assert.equal(got?.size, 600)
  assert.equal(got?.mimeType, 'image/jpeg')
  assert.deepEqual(got?.data, jpeg)
  assert.equal(got?.url, artworkUrlAt(ART, 600))
})

test('fetchArtwork asks for the coverArtSize setting first, and the thumbnail as given', async () => {
  const ok = () => new Response(Buffer.from([1, 2]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
  const { c, urls } = client(ok)
  await c.fetchArtwork(ART, '1200')
  await c.fetchArtwork(ART, '500')
  await c.fetchArtwork(ART, 'thumb')
  assert.deepEqual(urls, [artworkUrlAt(ART, 1200), artworkUrlAt(ART, 500), ART])
})

test('fetchArtwork: every size failing is null', async () => {
  const { c } = client(() => new Response('no', { status: 404 }))
  assert.equal(await c.fetchArtwork(ART, 'original'), null)
})

test('API calls share one rate limit: 20 a minute', async () => {
  const { c, clock } = client(() => json({ resultCount: 0, results: [] }))
  await Promise.all([c.lookupUpc('0602527290444', 'US'), c.search('A', 'B', 'US'), c.lookupUpc('0602527290445', 'US')])
  assert.deepEqual(clock.sleeps, [3000, 6000])
})

test('a 403 or 429 from Apple holds every caller back for a minute', async () => {
  const clock = fakeClock()
  let n = 0
  const { c } = client(() => (n++ === 0 ? new Response('slow down', { status: 429 }) : json({ resultCount: 0, results: [] })), clock)
  await assert.rejects(c.search('A', 'B', 'US'), /iTunes.*429/)
  await c.search('A', 'B', 'US')
  assert.equal(clock.sleeps[0], 60_000)
})

test('checkArtworkUrl allows https to Apple\'s image hosts only', async () => {
  const ok = await checkArtworkUrl(ART, publicDns)
  assert.equal(ok.hostname, 'is1-ssl.mzstatic.com')
  const refused = [
    'http://is1-ssl.mzstatic.com/x/100x100bb.jpg',
    'https://evil.example/100x100bb.jpg',
    'https://mzstatic.com.evil.example/100x100bb.jpg',
    'https://user:pw@is1-ssl.mzstatic.com/x.jpg',
    'https://is1-ssl.mzstatic.com:8443/x.jpg',
    'https://127.0.0.1/x.jpg',
    'file:///etc/passwd',
    'not a url',
  ]
  for (const u of refused) await assert.rejects(checkArtworkUrl(u, publicDns), /not an Apple artwork URL/, u)
  // A host that resolves to a private address is refused too
  await assert.rejects(checkArtworkUrl(ART, async () => [{ address: '10.0.0.5', family: 4 }]), /private address/)
  await assert.rejects(checkArtworkUrl(ART, async () => [{ address: '23.1.2.3', family: 4 }, { address: '::1', family: 6 }]), /private address/)
})

test('isPrivateAddress', () => {
  for (const a of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fc00::1', 'fd12::3', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(a), true, a)
  }
  for (const a of ['23.1.2.3', '8.8.8.8', '172.32.0.1', '2600:1406::1']) assert.equal(isPrivateAddress(a), false, a)
})

test('fetchArtwork does not follow a redirect off Apple\'s hosts', async () => {
  const { c, urls } = client(url => url.includes('evil')
    ? new Response(Buffer.from([1]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
    : new Response(null, { status: 302, headers: { location: 'https://evil.example/x.jpg' } }))
  assert.equal(await c.fetchArtwork(ART, 'thumb'), null)
  assert.ok(!urls.some(u => u.includes('evil')), 'the redirect target is never fetched')
})

test('fetchArtwork follows a redirect within Apple\'s hosts', async () => {
  const other = 'https://is2-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg'
  const { c } = client(url => url === ART
    ? new Response(null, { status: 301, headers: { location: other } })
    : new Response(Buffer.from([7]), { status: 200, headers: { 'content-type': 'image/png' } }))
  const got = await c.fetchArtwork(ART, 'thumb')
  assert.equal(got?.mimeType, 'image/png')
})

test('fetchArtwork refuses non-images and images over the size limit', async () => {
  const urls: string[] = []
  const c = new ITunesClient({
    clock: fakeClock(), lookup: publicDns, maxImageBytes: 20,
    fetch: async url => {
      const u = String(url)
      urls.push(u)
      if (u.includes('3000')) return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })
      if (u.includes('1200')) return new Response(Buffer.alloc(10), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(50 * 1024 * 1024) } })
      return new Response(Buffer.alloc(30), { status: 200, headers: { 'content-type': 'image/jpeg' } })
    },
  })
  // 3000 is HTML, 1200 says it is 50 MB, 600 is 30 bytes against a 20-byte limit
  assert.equal(await c.fetchArtwork(ART, 'original'), null)
  assert.equal(urls.length, 3)
})

test('search terms are encoded: requests never leave for another host or country', async () => {
  const { c, urls } = client(() => json({ resultCount: 0, results: [] }))
  await c.search('A/../x?y=1', 'B&country=XX', 'US')
  const u = new URL(urls[0])
  assert.equal(u.host, 'itunes.apple.com')
  assert.equal(u.searchParams.get('country'), 'US')
  assert.equal(u.searchParams.get('term'), 'A/../x?y=1 B&country=XX')
})

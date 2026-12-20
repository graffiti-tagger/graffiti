import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  healthPercent, fetchAlbumsWithIssues, fetchHealthSummary, fetchAlbumIssues,
  issueLabel, issueTotals, albumsWithIssue, mapLimit,
} from './health.js'

// A getJSON stand-in answering from a map of URL -> body
const fakeGet = answers => async url => {
  if (!(url in answers)) throw new Error(`unexpected ${url}`)
  return answers[url]
}

const tracksUrl = query => `/api/library/tracks?limit=1${query}`
const COMPLETE = `&exact=${encodeURIComponent('{"health":"100"}')}`
const UNSCORED = '&empty=health'

test('healthPercent rounds down, so 100% means every checked track passes', () => {
  assert.equal(healthPercent(59, 78), 75)
  assert.equal(healthPercent(999, 1000), 99)
  assert.equal(healthPercent(5, 5), 100)
  assert.equal(healthPercent(0, 0), null)
})

test('fetchAlbumsWithIssues counts the albums below full health', async () => {
  const get = fakeGet({ '/api/library/albums?unhealthy=1': { albums: [{}, {}], total: 2 } })
  assert.equal(await fetchAlbumsWithIssues(get), 2)
  const noTotal = fakeGet({ '/api/library/albums?unhealthy=1': { albums: [{}, {}, {}] } })
  assert.equal(await fetchAlbumsWithIssues(noTotal), 3)
})

test('fetchHealthSummary: complete tracks out of the scored ones, and the albums with issues', async () => {
  const get = fakeGet({
    [tracksUrl('')]: { total: 80 },
    [tracksUrl(COMPLETE)]: { total: 59 },
    [tracksUrl(UNSCORED)]: { total: 2 },
    '/api/library/albums?unhealthy=1&paths=1': {
      albums: [{ albumartist: 'Dov Arkady', album: 'Untitled Demos', date: '2020-05-14', n_tracks: 3, health_score: 50, paths: ['/m/a/1.flac', '/m/a/2.flac'] }],
      total: 1,
    },
  })
  const s = await fetchHealthSummary(get)
  assert.equal(s.tracks, 78)
  assert.equal(s.complete, 59)
  assert.equal(s.percent, 75)
  assert.equal(s.albumsWithIssues, 1)
  assert.deepEqual(s.albums, [{
    key: 'Dov Arkady\u0000Untitled Demos', album: 'Untitled Demos', albumartist: 'Dov Arkady',
    year: '2020', tracks: 3, score: 50, paths: ['/m/a/1.flac', '/m/a/2.flac'],
  }])
})

test('fetchAlbumIssues asks for the issues of one album\'s tracks', async () => {
  const calls = []
  const send = async (url, method, body) => {
    calls.push([url, method, body])
    return { issues: [{ key: 'date', missing: 3, total: 3 }], total: 3 }
  }
  assert.deepEqual(await fetchAlbumIssues(send, ['/a', '/b']), [{ key: 'date', missing: 3, total: 3 }])
  assert.deepEqual(calls, [['/api/library/health-issues', 'POST', { paths: ['/a', '/b'] }]])
})

test('issueLabel: the server label, then cover art, then the tag name, then the key made readable', () => {
  const tags = { date: { label: 'Date' } }
  assert.equal(issueLabel({ key: 'date' }, tags), 'Date')
  assert.equal(issueLabel({ key: 'cover_art' }, tags), 'Cover art')
  assert.equal(issueLabel({ key: 'album_gain_differs', label: 'Album gain differs within album' }, tags), 'Album gain differs within album')
  // A check this UI has never heard of still gets a readable name
  assert.equal(issueLabel({ key: 'track_length' }, tags), 'Track length')
  assert.equal(issueLabel({ key: 'art:back' }, tags), 'Art: back')
})

test('issueTotals adds up tracks and albums per issue, most tracks first', () => {
  const byAlbum = new Map([
    ['a', [{ key: 'date', missing: 3, total: 3 }, { key: 'genre', missing: 3, total: 3 }]],
    ['b', [{ key: 'date', missing: 8, total: 8 }]],
    ['c', [{ key: 'track_length', missing: 1, total: 2, label: 'Track length' }]],
  ])
  assert.deepEqual(issueTotals(byAlbum), [
    { key: 'date', label: undefined, tracks: 11, albums: 2 },
    { key: 'genre', label: undefined, tracks: 3, albums: 1 },
    { key: 'track_length', label: 'Track length', tracks: 1, albums: 1 },
  ])
})

test('albumsWithIssue keeps the albums with that issue; no key keeps them all', () => {
  const albums = [{ key: 'a' }, { key: 'b' }, { key: 'c' }]
  const byAlbum = new Map([['a', [{ key: 'date' }]], ['b', [{ key: 'genre' }]]])
  assert.deepEqual(albumsWithIssue(albums, byAlbum, 'date').map(a => a.key), ['a'])
  assert.deepEqual(albumsWithIssue(albums, byAlbum, null).map(a => a.key), ['a', 'b', 'c'])
})

test('mapLimit runs at most n at once and keeps the order', async () => {
  let running = 0
  let peak = 0
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async n => {
    running++; peak = Math.max(peak, running)
    await new Promise(r => setTimeout(r, n))
    running--
    return n * 10
  })
  assert.deepEqual(out, [50, 10, 40, 20, 30])
  assert.equal(peak, 2)
})

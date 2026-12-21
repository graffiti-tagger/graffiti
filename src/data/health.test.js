import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  healthPercent, fetchAlbumsWithIssues, fetchHealthSummary, fetchAlbumIssues, fetchTrackHits, spectrogramUrl,
  issueLabel, issueTotals, albumsWithIssue, mapLimit,
  albumsWorstFirst, albumsByIssue, loadGroupBy, saveGroupBy, healthLinkState,
  albumsWithIssues, ignoreIssue, unignoreIssue, keepIgnoringByDefault, loadShowIgnored, saveShowIgnored,
} from './health.js'

// A getJSON stand-in answering from a map of URL -> body
const fakeGet = answers => async url => {
  if (!(url in answers)) throw new Error(`unexpected ${url}`)
  return answers[url]
}


test('healthPercent rounds down, so 100% means every checked track passes', () => {
  assert.equal(healthPercent(59, 78), 75)
  assert.equal(healthPercent(999, 1000), 99)
  assert.equal(healthPercent(5, 5), 100)
  assert.equal(healthPercent(0, 0), null)
})

test('fetchAlbumsWithIssues reads the count from the health summary', async () => {
  const get = fakeGet({ '/api/library/health-summary': { albumsWithIssues: 2 } })
  assert.equal(await fetchAlbumsWithIssues(get), 2)
})

test('fetchHealthSummary: passing tracks out of the scored ones, and the albums with issues', async () => {
  const get = fakeGet({
    '/api/library/health-summary': { tracks: 80, checked: 78, passing: 59, passingPercent: 75.6, albums: 9, albumsWithIssues: 1 },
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

test('fetchTrackHits gives each file\'s integrity hits; none from an older server', async () => {
  const hit = { path: '/a.flac', key: 'fake_lossless', detail: 'Possibly lossy-sourced: steep cutoff at 16.0 kHz (55 dB drop)', severity: 'warning' }
  assert.deepEqual(await fetchTrackHits(async () => ({ issues: [], total: 1, tracks: [hit] }), ['/a.flac']), [hit])
  assert.deepEqual(await fetchTrackHits(async () => ({ issues: [], total: 1 }), ['/a.flac']), [])
  assert.equal(spectrogramUrl('/m/a b.flac'), '/api/integrity/spectrogram?path=%2Fm%2Fa%20b.flac')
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

const memory = (init = {}) => {
  const data = { ...init }
  return { getItem: k => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v) }, data }
}

test('group by album: worst health first, then most issues, else as listed', () => {
  const albums = [
    { key: 'a', score: 100 }, { key: 'b', score: 40 }, { key: 'c', score: 90 }, { key: 'd', score: 90 }, { key: 'e', score: null },
  ]
  const issues = new Map([
    ['a', [{ key: 'album_gain_differs', missing: 2 }]],
    ['c', [{ key: 'title', missing: 1 }]],
    ['d', [{ key: 'title', missing: 1 }, { key: 'cover_art', missing: 3 }]],
  ])
  assert.deepEqual(albumsWorstFirst(albums, issues).map(a => a.key), ['b', 'd', 'c', 'a', 'e'])
})

test('group by issue type: one section per issue, an album in each section it belongs to', () => {
  const albums = [{ key: 'x' }, { key: 'y' }, { key: 'z' }]
  const issuesByAlbum = new Map([
    ['x', [{ key: 'cover_art', label: 'Front cover', missing: 2 }, { key: 'album_gain_differs', label: 'Album gain differs', missing: 9 }]],
    ['y', [{ key: 'album_gain_differs', label: 'Album gain differs', missing: 4 }]],
    ['z', undefined],
  ])
  const sections = albumsByIssue(albums, issuesByAlbum, issueTotals(new Map([...issuesByAlbum].filter(([, v]) => v))))
  assert.deepEqual(sections.map(s => [s.key, s.label, s.albums.map(a => a.key)]), [
    ['album_gain_differs', 'Album gain differs', ['x', 'y']],
    ['cover_art', 'Front cover', ['x']],
  ])
  // Picking an issue keeps its section only
  assert.deepEqual(albumsByIssue(albums, issuesByAlbum, issueTotals(new Map([...issuesByAlbum].filter(([, v]) => v))), 'cover_art').map(s => s.key), ['cover_art'])
})

test('the group-by choice is remembered; album is the default', () => {
  const storage = memory()
  assert.equal(loadGroupBy(storage), 'album')
  saveGroupBy(storage, 'type')
  assert.equal(loadGroupBy(storage), 'type')
  assert.equal(loadGroupBy(memory({ 'gt:health:groupBy': 'nonsense' })), 'album')
})

test('a link can pick an issue and the grouping', () => {
  assert.deepEqual(healthLinkState('?issue=cover_art&group=type'), { issue: 'cover_art', group: 'type' })
  assert.deepEqual(healthLinkState('?issue=title'), { issue: 'title', group: null })
  assert.deepEqual(healthLinkState('?group=sideways'), { issue: null, group: null })
  assert.deepEqual(healthLinkState(''), { issue: null, group: null })
})

test('show ignored: the albums with ignored issues too, and their ignored issues marked', async () => {
  const get = fakeGet({
    '/api/library/health-summary': { checked: 4, passing: 4, albumsWithIssues: 0 },
    '/api/library/albums?unhealthy=1&paths=1&ignored=1': {
      albums: [{ albumartist: 'A', album: 'Live', n_tracks: 2, health_score: 100, paths: ['/a', '/b'] }],
    },
  })
  const s = await fetchHealthSummary(get, { showIgnored: true })
  assert.equal(s.albums.length, 1)
  assert.equal(s.albumsWithIssues, 0, 'the count is the summary\'s: ignored issues don\'t count')

  let body
  const send = async (url, method, b) => { body = b; return { issues: [{ key: 'date', missing: 1, total: 2 }], ignored: [{ key: 'genre', missing: 1, total: 2, reasons: ['Live'], since: 1 }] } }
  const issues = await fetchAlbumIssues(send, ['/a', '/b'], { showIgnored: true })
  assert.deepEqual(body, { paths: ['/a', '/b'], ignored: true })
  assert.deepEqual(issues.map(i => [i.key, !!i.ignored]), [['date', false], ['genre', true]])
})

test('ignored issues count nowhere: not in the totals, not in the worst-first order', () => {
  const byAlbum = new Map([
    ['x', [{ key: 'genre', missing: 3, ignored: true }]],
    ['y', [{ key: 'date', missing: 1 }]],
  ])
  assert.deepEqual(issueTotals(byAlbum).map(t => t.key), ['date'])
  const albums = [{ key: 'x', score: 100 }, { key: 'y', score: 100 }]
  assert.deepEqual(albumsWorstFirst(albums, byAlbum).map(a => a.key), ['y', 'x'])
})

test('an album whose loaded issues are all gone is not listed', () => {
  const albums = [{ key: 'x' }, { key: 'y' }, { key: 'z' }]
  const byAlbum = new Map([['x', []], ['y', [{ key: 'genre', ignored: true }]]])
  assert.deepEqual(albumsWithIssues(albums, byAlbum).map(a => a.key), ['y', 'z'], 'z is still loading')
})

test('ignore and un-ignore ask the server for the issue on these tracks', async () => {
  const calls = []
  const send = async (url, method, body) => { calls.push([url, method, body]); return { ignored: 1 } }
  await ignoreIssue(send, ['/a'], 'genre', '  Live set ')
  await ignoreIssue(send, ['/a'], 'genre', '')
  await ignoreIssue(send, ['/a'], 'surplus_tracks', 'Box set', { always: true })
  await unignoreIssue(send, ['/a'], 'genre')
  assert.deepEqual(calls, [
    ['/api/library/health-ignores', 'POST', { paths: ['/a'], key: 'genre', reason: 'Live set' }],
    ['/api/library/health-ignores', 'POST', { paths: ['/a'], key: 'genre', reason: null }],
    ['/api/library/health-ignores', 'POST', { paths: ['/a'], key: 'surplus_tracks', reason: 'Box set', always: true }],
    ['/api/library/health-ignores/remove', 'POST', { paths: ['/a'], key: 'genre' }],
  ])
})

test('show ignored is remembered; off by default', () => {
  const store = new Map()
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  assert.equal(loadShowIgnored(storage), false)
  saveShowIgnored(storage, true)
  assert.equal(loadShowIgnored(storage), true)
  saveShowIgnored(storage, false)
  assert.equal(loadShowIgnored(storage), false)
})

test('keep ignoring is ticked by default for surplus and missing tracks only', () => {
  assert.equal(keepIgnoringByDefault({ key: 'surplus_tracks', album: true }), true)
  assert.equal(keepIgnoringByDefault({ key: 'missing_tracks', album: true }), true)
  // A new copy or a changed gain is new information: it should show again
  assert.equal(keepIgnoringByDefault({ key: 'duplicate_tracks', album: true }), false)
  assert.equal(keepIgnoringByDefault({ key: 'album_gain_differs', album: true }), false)
  assert.equal(keepIgnoringByDefault({ key: 'genre' }), false)
})

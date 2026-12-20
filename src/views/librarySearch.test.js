import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSearchIndex, searchLibrary, normalizeSearch } from './librarySearch.js'

const t = (title, path) => ({ title, path, n: 1, disc: 1 })
const library = [
  { artist: 'ABBA', albums: [
    { name: 'Arrival', tracks: [t('Dancing Queen', '/abba/1'), t('Money, Money, Money', '/abba/2')] },
  ] },
  { artist: 'Philip Glass', albums: [
    { name: 'Glassworks', tracks: [t('Opening', '/pg/1'), t('Floe', '/pg/2')] },
    { name: 'Koyaanisqatsi', tracks: [t('Vessels', '/pg/3')] },
  ] },
  { artist: 'Portishead', albums: [
    { name: 'Dummy', tracks: [t('Glory Box', '/ph/1'), t('Roads', '/ph/2')] },
  ] },
  { artist: 'Sigur Rós', albums: [
    { name: 'Ágætis byrjun', tracks: [t('Svefn-g-englar', '/sr/1')] },
  ] },
]
const search = (q, opts) => searchLibrary(buildSearchIndex(library), q, opts)

test('normalizeSearch lowercases and strips accents', () => {
  assert.equal(normalizeSearch('Sigur Rós ÁGÆTIS'), 'sigur ros agætis')
})

test('finds a track inside an artist and album the user has not expanded', () => {
  const r = search('glory')
  assert.deepEqual(r.library.map(a => a.artist), ['Portishead'])
  assert.deepEqual(r.library[0].albums[0].tracks.map(x => x.title), ['Glory Box'])
  assert.equal(r.open['Portishead'], true)
  assert.equal(r.open['Portishead/Dummy'], true)
  assert.equal(r.matches, 1)
  assert.equal(r.capped, false)
})

test('matches artist, album and track title case-insensitively', () => {
  const r = search('GLASS')
  // Artist match: the artist row is shown with all its albums, collapsed.
  const pg = r.library.find(a => a.artist === 'Philip Glass')
  assert.deepEqual(pg.albums.map(a => a.name), ['Glassworks', 'Koyaanisqatsi'])
  // Album match: the album is shown with all its tracks, path expanded to it.
  assert.equal(r.open['Philip Glass'], true)
  assert.equal(r.open['Philip Glass/Glassworks'], undefined)
  assert.deepEqual(pg.albums[0].tracks.map(x => x.title), ['Opening', 'Floe'])
  assert.equal(r.matches, 2)
})

test('an artist match alone leaves the artist collapsed', () => {
  const r = search('abba')
  assert.deepEqual(r.library.map(a => a.artist), ['ABBA'])
  assert.equal(r.open['ABBA'], undefined)
})

test('matches ignore accents in both the query and the library', () => {
  assert.deepEqual(search('agætis').library.map(a => a.artist), ['Sigur Rós'])
  assert.deepEqual(search('sigur ros').library.map(a => a.artist), ['Sigur Rós'])
  assert.deepEqual(search('RÓS').library.map(a => a.artist), ['Sigur Rós'])
})

test('a blank query returns null so the normal tree is shown', () => {
  assert.equal(search(''), null)
  assert.equal(search('   '), null)
})

test('no matches gives an empty result, not null', () => {
  assert.deepEqual(search('zzz'), { library: [], open: {}, matches: 0, capped: false })
})

test('caps the number of matches shown and says so', () => {
  const big = [{ artist: 'Many', albums: [{ name: 'Lots', tracks: Array.from({ length: 50 }, (_, i) => t(`Song ${i}`, `/m/${i}`)) }] }]
  const r = searchLibrary(buildSearchIndex(big), 'song', { limit: 10 })
  assert.equal(r.capped, true)
  assert.equal(r.matches, 50)
  assert.equal(r.library[0].albums[0].tracks.length, 10)
})

test('keeps the album and artist objects for selection lookups', () => {
  const r = search('vessels')
  const al = r.library[0].albums[0]
  assert.equal(al.name, 'Koyaanisqatsi')
  assert.equal(al.tracks[0].path, '/pg/3')
})

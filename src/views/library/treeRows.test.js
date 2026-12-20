import { test } from 'node:test'
import assert from 'node:assert/strict'
import { albumKey, treeRows, selectionFromParams, selectionToParams, isSelectedRow } from './treeRows.js'

const artists = [
  { artist: 'Dov', albumCount: 2, trackCount: 3, unhealthyAlbums: 1 },
  { artist: 'Juno', albumCount: 1, trackCount: 1, unhealthyAlbums: 0 },
]
const albums = {
  Dov: [
    { name: 'Demos', year: '2020', trackCount: 2, unhealthy: true, artPath: '/d/1.flac' },
    { name: 'Sermons', year: '2021', trackCount: 1, unhealthy: false, artPath: null },
  ],
}
const tracks = {
  [albumKey('Dov', 'Demos')]: [
    { path: '/d/1.flac', n: 1, disc: 1, title: 'Ember', dur: '3:41' },
    { path: '/d/2.flac', n: 2, disc: 1, title: 'Orbit', dur: '4:05' },
  ],
}
const opts = open => ({
  isOpen: key => open.includes(key),
  albumsOf: a => a.albums ?? albums[a.artist],
  tracksOf: (artist, al) => al.tracks ?? tracks[albumKey(artist, al.name)],
})

test('closed artists only', () => {
  const rows = treeRows(artists, opts([]))
  assert.deepEqual(rows.map(r => [r.kind, r.key, r.depth, r.expanded]), [['artist', 'Dov', 0, false], ['artist', 'Juno', 0, false]])
  assert.equal(rows[0].unhealthyAlbums, 1)
})

test('an open artist lists its albums; an open album its tracks, labelled', () => {
  const rows = treeRows(artists, opts(['Dov', albumKey('Dov', 'Demos')]))
  assert.deepEqual(rows.map(r => [r.kind, r.depth, r.kind === 'track' ? r.label : r.album ?? r.artist]), [
    ['artist', 0, 'Dov'],
    ['album', 1, 'Demos'],
    ['track', 2, '01'],
    ['track', 2, '02'],
    ['album', 1, 'Sermons'],
    ['artist', 0, 'Juno'],
  ])
  const album = rows[1]
  assert.equal(album.key, albumKey('Dov', 'Demos'))
  assert.equal(album.unhealthy, true)
  assert.equal(album.expanded, true)
  assert.equal(rows[2].key, '/d/1.flac')
  assert.equal(rows[2].artist, 'Dov')
  assert.equal(rows[2].album, 'Demos')
})

test('open but not loaded yet: the row is open with nothing under it', () => {
  const rows = treeRows(artists, opts(['Juno']))
  assert.deepEqual(rows.map(r => [r.key, r.expanded, r.loading]), [['Dov', false, false], ['Juno', true, true]])
})

test('search results carry their own albums and matching tracks', () => {
  const found = [{ ...artists[0], albums: [{ name: 'Demos', trackCount: 2, tracks: [tracks[albumKey('Dov', 'Demos')][1]] }] }]
  const rows = treeRows(found, opts(['Dov', albumKey('Dov', 'Demos')]))
  assert.deepEqual(rows.map(r => r.kind === 'track' ? r.title : r.key), ['Dov', albumKey('Dov', 'Demos'), 'Orbit'])
})

test('multi-disc albums label tracks with the disc', () => {
  const t = { [albumKey('Dov', 'Demos')]: [{ path: '/1', n: 1, disc: 1, title: 'a' }, { path: '/2', n: 1, disc: 2, title: 'b' }] }
  const rows = treeRows(artists, { ...opts(['Dov', albumKey('Dov', 'Demos')]), tracksOf: (artist, al) => t[albumKey(artist, al.name)] })
  assert.deepEqual(rows.filter(r => r.kind === 'track').map(r => r.label), ['1-01', '2-01'])
})

test('selection to and from the URL', () => {
  const sel = { kind: 'track', artist: 'AC/DC', album: 'Back in Black', path: '/m/a b.flac' }
  const params = selectionToParams(sel)
  assert.deepEqual(selectionFromParams(params), sel)
  assert.deepEqual(selectionFromParams('?artist=A&album=B'), { kind: 'album', artist: 'A', album: 'B' })
  assert.deepEqual(selectionFromParams('?artist=A'), { kind: 'artist', artist: 'A' })
  // Older links name the track by its number
  assert.deepEqual(selectionFromParams('?artist=A&album=B&track=3'), { kind: 'track', artist: 'A', album: 'B', n: 3 })
  assert.equal(selectionFromParams(''), null)
})

test('isSelectedRow', () => {
  const rows = treeRows(artists, opts(['Dov', albumKey('Dov', 'Demos')]))
  assert.equal(rows.filter(r => isSelectedRow(r, { kind: 'album', artist: 'Dov', album: 'Demos' })).length, 1)
  assert.equal(rows.filter(r => isSelectedRow(r, { kind: 'track', artist: 'Dov', album: 'Demos', path: '/d/2.flac' }))[0].title, 'Orbit')
  assert.equal(rows.filter(r => isSelectedRow(r, { kind: 'track', artist: 'Dov', album: 'Demos', n: 1 }))[0].title, 'Ember')
  assert.equal(rows.filter(r => isSelectedRow(r, null)).length, 0)
})

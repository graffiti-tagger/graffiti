import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { upsertTrack } from '../db.js'
import { libraryArtists, artistAlbums, albumTracks, artistPaths, artistFiles, searchTree } from '../libraryTree.js'
import { healthPolicy } from '../pipeline/health.js'

type Track = Parameters<typeof upsertTrack>[1]

let db: ReturnType<typeof makeTestDb>

function track(overrides: Partial<Track>): void {
  upsertTrack(db, {
    path: '/m/x.flac', format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
    title: 'T', artist: 'Artist', albumartist: 'Artist', album: 'Album',
    tracknumber: '1', discnumber: '1', date: '2020', genre: 'Rock', duration: '3:00',
    tags_json: '{}', health_score: 100, has_cover_art: 1,
    ...overrides,
  })
}

describe('libraryTree — artists', () => {
  beforeEach(() => { db = makeTestDb() })

  test('an empty library has no artists', () => {
    assert.deepEqual(libraryArtists(db), { artists: [], albums: 0, tracks: 0 })
  })

  test('lists artists A-Z with album, track and unhealthy album counts, and no tracks', () => {
    track({ path: '/b/1.flac', albumartist: 'Bee', album: 'One', health_score: 100 })
    track({ path: '/b/2.flac', albumartist: 'Bee', album: 'One', health_score: 50 })
    track({ path: '/b/3.flac', albumartist: 'Bee', album: 'Two', health_score: 100 })
    track({ path: '/a/1.flac', albumartist: null, artist: 'Ant', album: 'Solo' })
    const tree = libraryArtists(db)
    assert.deepEqual(tree.artists, [
      { artist: 'Ant', albumCount: 1, trackCount: 1, unhealthyAlbums: 0 },
      { artist: 'Bee', albumCount: 2, trackCount: 3, unhealthyAlbums: 1 },
    ])
    assert.equal(tree.albums, 3)
    assert.equal(tree.tracks, 4)
    assert.ok(!JSON.stringify(tree).includes('/b/1.flac'), 'no track paths in the tree')
  })

  test('splits album artists on ";" without a space, as the tree always has', () => {
    track({ path: '/1', albumartist: 'Bach;Handel', album: 'Duets' })
    track({ path: '/2', albumartist: 'Simon; Garfunkel', album: 'Hits' })
    assert.deepEqual(libraryArtists(db).artists.map(a => a.artist), ['Bach', 'Handel', 'Simon; Garfunkel'])
    // The album is counted once in the totals
    assert.equal(libraryArtists(db).albums, 2)
  })

  test('blank names read as Unknown Artist and Unknown Album', () => {
    track({ path: '/1', albumartist: '', artist: '', album: '' })
    assert.equal(libraryArtists(db).artists[0].artist, 'Unknown Artist')
    assert.equal(artistAlbums(db, 'Unknown Artist')![0].name, 'Unknown Album')
  })
})

describe('libraryTree — albums of an artist', () => {
  beforeEach(() => { db = makeTestDb() })

  test('sorts albums by year and sums up each one', () => {
    track({ path: '/a/later/2.mp3', format: 'mp3', album: 'Later', date: '2022-05-01', genre: 'Pop', tracknumber: '2', health_score: 100 })
    track({ path: '/a/later/1.flac', album: 'Later', date: '2022', genre: 'Pop', tracknumber: '1', health_score: 75 })
    track({ path: '/a/earlier/1.ogg', format: 'ogg', album: 'Earlier', date: '2018', genre: null, health_score: null })
    const albums = artistAlbums(db, 'Artist')!
    assert.deepEqual(albums.map(a => a.name), ['Earlier', 'Later'])
    assert.deepEqual(albums[1], {
      name: 'Later', year: '2022', genre: 'Pop', trackCount: 2, health: 87, unhealthy: true,
      artPath: '/a/later/1.flac',
    })
    // No scored track: no health, not flagged; no FLAC or MP3 to read art from
    assert.equal(albums[0].health, null)
    assert.equal(albums[0].unhealthy, false)
    assert.equal(albums[0].artPath, null)
  })

  test('an album has issues when an album check fails, as on Health', () => {
    const gain = (g: string) => JSON.stringify({ replaygain_album_gain: g })
    track({ path: '/g/1', album: 'Gain', tags_json: gain('-7.5 dB') })
    track({ path: '/g/2', album: 'Gain', tracknumber: '2', tags_json: gain('-6 dB') })
    track({ path: '/s/1', album: 'Same', tags_json: gain('-7.5 dB') })
    track({ path: '/s/2', album: 'Same', tracknumber: '2', tags_json: gain('-7.50 dB') })
    const flags = (policy?: ReturnType<typeof healthPolicy>) =>
      Object.fromEntries(artistAlbums(db, 'Artist', policy)!.map(a => [a.name, a.unhealthy]))
    assert.deepEqual(flags(), { Gain: true, Same: false })
    assert.equal(libraryArtists(db).artists[0].unhealthyAlbums, 1)
    assert.equal(searchTree(db, 'gain')!.artists[0].albums[0].unhealthy, true)
    // The check can be turned off
    const off = healthPolicy({ healthChecks: { album: { album_gain_differs: { enabled: false } } } })
    assert.deepEqual(flags(off), { Gain: false, Same: false })
    assert.equal(libraryArtists(db, off).artists[0].unhealthyAlbums, 0)
  })

  test('an album shared by split artists is listed under each', () => {
    track({ path: '/1', albumartist: 'Bach;Handel', album: 'Duets' })
    track({ path: '/2', albumartist: 'Handel', album: 'Duets' })
    assert.equal(artistAlbums(db, 'Bach')![0].trackCount, 1)
    assert.equal(artistAlbums(db, 'Handel')![0].trackCount, 2)
  })

  test('an unknown artist is null', () => {
    track({ path: '/1' })
    assert.equal(artistAlbums(db, 'Nobody'), null)
  })

  test('every path of an artist, in album and track order', () => {
    track({ path: '/a/2', album: 'B', tracknumber: '2' })
    track({ path: '/a/1', album: 'B', tracknumber: '1' })
    track({ path: '/a/0', album: 'A', tracknumber: '1', date: '2000' })
    track({ path: '/other', albumartist: 'Other' })
    assert.deepEqual(artistPaths(db, 'Artist'), ['/a/0', '/a/1', '/a/2'])
    assert.deepEqual(artistPaths(db, 'Nobody'), [])
  })

  test("every file of an artist with its artist tags, for reviewing an artist edit", () => {
    track({ path: '/a/1', album: 'A', tracknumber: '1', tags_json: JSON.stringify({ albumartist: 'Artist', artist: 'Artist' }) })
    track({ path: '/a/2', album: 'A', tracknumber: '2', artist: '', tags_json: JSON.stringify({ albumartist: 'Artist' }) })
    assert.deepEqual(artistFiles(db, 'Artist'), [
      { path: '/a/1', tags: { albumartist: 'Artist', artist: 'Artist' } },
      { path: '/a/2', tags: { albumartist: 'Artist', artist: '' } },
    ])
    assert.deepEqual(artistFiles(db, 'Nobody'), [])
  })
})

describe('libraryTree — tracks of an album', () => {
  beforeEach(() => { db = makeTestDb() })

  test('orders by disc then track, with each track\'s artist and tags under logical keys', () => {
    const t = (path: string, discnumber: string | null, tracknumber: string) =>
      track({ path, discnumber, tracknumber, artist: 'Guest', tags_json: JSON.stringify({ replaygain_track_gain: '-7 dB', genre: 'Rock' }) })
    t('/d2t1', '2', '1')
    t('/d1t2', '1', '2')
    t('/d3t1', '3/3', '1')
    t('/d1t1', '1', '1')
    t('/nodisc', null, '3')
    const tracks = albumTracks(db, 'Artist', 'Album')!
    assert.deepEqual(tracks.map(x => [x.path, x.disc, x.n]), [
      ['/d1t1', 1, 1], ['/d1t2', 1, 2], ['/nodisc', 1, 3], ['/d2t1', 2, 1], ['/d3t1', 3, 1],
    ])
    assert.equal(tracks[0].artist, 'Guest')
    assert.equal(tracks[0].fmt, 'FLAC')
    assert.equal(tracks[0].dur, '3:00')
    assert.equal(tracks[0].health, 100)
    assert.deepEqual(tracks[0].tags, { rg_track_gain: '-7 dB', genre: 'Rock' })
  })

  test('only that artist\'s tracks of that album', () => {
    track({ path: '/1', albumartist: 'Bach;Handel', album: 'Duets' })
    track({ path: '/2', albumartist: 'Handel', album: 'Duets' })
    track({ path: '/3', albumartist: 'Bachman', album: 'Duets' })
    assert.deepEqual(albumTracks(db, 'Bach', 'Duets')!.map(t => t.path), ['/1'])
    assert.equal(albumTracks(db, 'Bach', 'Nope'), null)
  })
})

describe('libraryTree — search', () => {
  beforeEach(() => {
    db = makeTestDb()
    let n = 0
    const t = (albumartist: string, album: string, title: string) =>
      track({ path: `/${++n}`, albumartist, album, title, tracknumber: String(n) })
    t('ABBA', 'Arrival', 'Dancing Queen')
    t('ABBA', 'Arrival', 'Money, Money, Money')
    t('Philip Glass', 'Glassworks', 'Opening')
    t('Philip Glass', 'Glassworks', 'Floe')
    t('Philip Glass', 'Koyaanisqatsi', 'Vessels')
    t('Portishead', 'Dummy', 'Glory Box')
    t('Portishead', 'Dummy', 'Roads')
    t('Sigur Rós', 'Ágætis byrjun', 'Svefn-g-englar')
  })

  test('a blank query is null', () => {
    assert.equal(searchTree(db, '  '), null)
  })

  test('finds a track inside an artist and album, and opens both', () => {
    const r = searchTree(db, 'glory')!
    assert.deepEqual(r.artists.map(a => a.artist), ['Portishead'])
    assert.deepEqual(r.artists[0].albums[0].tracks!.map(x => x.title), ['Glory Box'])
    assert.deepEqual(r.openArtists, ['Portishead'])
    assert.deepEqual(r.openAlbums, [['Portishead', 'Dummy']])
    assert.equal(r.matches, 1)
    assert.equal(r.capped, false)
  })

  test('an artist or album match lists its albums with their counts, tracks left to load', () => {
    const r = searchTree(db, 'GLASS')!
    const pg = r.artists.find(a => a.artist === 'Philip Glass')!
    assert.deepEqual(pg.albums.map(a => [a.name, a.trackCount, a.tracks]), [['Glassworks', 2, undefined], ['Koyaanisqatsi', 1, undefined]])
    assert.equal(pg.albumCount, 2)
    assert.deepEqual(r.openArtists, ['Philip Glass'])
    assert.deepEqual(r.openAlbums, [])
    assert.equal(r.matches, 2)
    // Glory Box is no match for "glass"
    assert.ok(!r.artists.some(a => a.artist === 'Portishead'))
  })

  test('an artist match alone leaves the artist closed', () => {
    const r = searchTree(db, 'abba')!
    assert.deepEqual(r.artists.map(a => a.albums.map(al => al.name)), [['Arrival']])
    assert.deepEqual(r.openArtists, [])
  })

  test('ignores case and accents', () => {
    assert.deepEqual(searchTree(db, 'ROS')!.artists.map(a => a.artist), ['Sigur Rós'])
    assert.deepEqual(searchTree(db, 'agaetis')!.artists.length, 0)
    assert.deepEqual(searchTree(db, 'agætis')!.artists[0].albums.map(a => a.name), ['Ágætis byrjun'])
    assert.deepEqual(searchTree(db, 'SVEFN')!.artists[0].albums[0].tracks!.map(t => t.title), ['Svefn-g-englar'])
  })

  test('no match is an empty result', () => {
    assert.deepEqual(searchTree(db, 'zzz'), { artists: [], openArtists: [], openAlbums: [], matches: 0, capped: false })
  })

  test('caps the matches shown and says so', () => {
    for (let i = 0; i < 30; i++) track({ path: `/many/${i}`, albumartist: 'Many', album: 'Lots', title: `Song ${i}`, tracknumber: String(i + 1) })
    const r = searchTree(db, 'song', 10)!
    assert.equal(r.capped, true)
    assert.equal(r.matches, 30)
    assert.equal(r.artists[0].albums[0].tracks!.length, 10)
  })
})

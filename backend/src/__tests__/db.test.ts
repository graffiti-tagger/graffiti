import { healthPolicy } from '../pipeline/health.js'
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import {
  upsertTrack, getTrackByPath, getAllTracks,
  removeOrphanedTracks, removeTracksByPaths,
  getTagPrefs, upsertTagPrefs, deleteTagPrefs,
  insertPendingSubmissions, getPendingSubmissions, hasPathInQueue,
  resolveSubmissions, updateSubmissionsChecked, removeStaleSubmissions,
  getLibraryTree, trackToApiRow, getUnhealthyAlbums, getTagsJsonByPaths, rereadTagsOnce, getTagSchema, deleteTagDefinition,
} from '../db.js'
import type { Database } from 'better-sqlite3'

function makeTrack(overrides: Partial<Parameters<typeof upsertTrack>[1]> = {}): Parameters<typeof upsertTrack>[1] {
  return {
    path: '/music/artist/album/01 - Track.flac',
    format: 'flac',
    file_size: 12345,
    file_mtime: 1700000000,
    file_birthtime: 1700000000,
    title: 'Track One',
    artist: 'Artist',
    albumartist: 'Artist',
    album: 'Album',
    tracknumber: '1',
    discnumber: '1',
    date: '2023',
    genre: 'Rock',
    duration: '3:45',
    tags_json: '{"title":"Track One","artist":"Artist"}',
    health_score: null,
    has_cover_art: null,
    ...overrides,
  }
}

let db: ReturnType<typeof makeTestDb>

describe('db — upsertTrack / getTrackByPath', () => {
  beforeEach(() => { db = makeTestDb() })

  test('inserts a new track and retrieves it by path', () => {
    const track = makeTrack()
    upsertTrack(db, track)
    const row = getTrackByPath(db, track.path)
    assert.ok(row, 'track should exist after insert')
    assert.equal(row.title, 'Track One')
    assert.equal(row.artist, 'Artist')
    assert.equal(row.format, 'flac')
  })

  test('updates an existing track on conflict', () => {
    upsertTrack(db, makeTrack())
    upsertTrack(db, makeTrack({ title: 'Updated Title', file_mtime: 1700000001 }))
    const row = getTrackByPath(db, makeTrack().path)!
    assert.equal(row.title, 'Updated Title')
    assert.equal(row.file_mtime, 1700000001)
  })

  test('returns undefined for unknown path', () => {
    assert.equal(getTrackByPath(db, '/nonexistent'), undefined)
  })

  test('preserves tags_json on upsert', () => {
    const json = '{"album":"Test","musicbrainz_recordingid":"abc-123"}'
    upsertTrack(db, makeTrack({ tags_json: json }))
    const row = getTrackByPath(db, makeTrack().path)!
    assert.equal(row.tags_json, json)
  })
})

const defaults = { title: 'mandatory', artist: 'mandatory', albumartist: 'mandatory', album: 'mandatory', tracknumber: 'mandatory', date: 'mandatory', cover_art: 'mandatory' } as const
const policy = healthPolicy({ tagSettings: defaults })

describe('db — getUnhealthyAlbums', () => {
  beforeEach(() => { db = makeTestDb() })

  test('returns empty array when no tracks', () => {
    assert.deepEqual(getUnhealthyAlbums(db, policy), [])
  })

  test('excludes albums at 100% health', () => {
    upsertTrack(db, makeTrack({ path: '/a/1.flac', albumartist: 'A', album: 'Full Health', health_score: 100, has_cover_art: 1, tags_json: '{"title":"T","artist":"A","album":"Full Health","tracknumber":"1","date":"2020"}' }))
    const result = getUnhealthyAlbums(db, policy)
    assert.equal(result.length, 0)
  })

  test('includes albums below 100% health with rollup counts', () => {
    upsertTrack(db, makeTrack({ path: '/a/1.flac', albumartist: 'A', album: 'Sick', health_score: 71, has_cover_art: 0, duration: null, genre: null, tracknumber: null, discnumber: null, tags_json: '{"title":"T","artist":"A","album":"Sick"}' }))
    upsertTrack(db, makeTrack({ path: '/a/2.flac', albumartist: 'A', album: 'Sick', health_score: 100, has_cover_art: 1, duration: '3:00', genre: 'Rock', tracknumber: '2', discnumber: '1', tags_json: '{"title":"T2","artist":"A","album":"Sick","tracknumber":"2","date":"2020"}' }))
    const result = getUnhealthyAlbums(db, policy)
    assert.equal(result.length, 1)
    assert.equal(result[0].album, 'Sick')
    assert.equal(result[0].health_score, 71)
    assert.equal(result[0].n_tracks, 2)
    assert.equal(result[0].tracks_with_art, 1)
    // One count per failing check of the policy, not fixed columns
    assert.deepEqual(result[0].issues, [
      { key: 'albumartist', kind: 'missing_tag', count: 2 },
      { key: 'tracknumber', kind: 'missing_tag', count: 1 },
      { key: 'date', kind: 'missing_tag', count: 1 },
      { key: 'cover_art', kind: 'missing_art', label: 'Front cover', count: 1 },
    ])
  })

  test('the checks follow the policy: genre mandatory, track length, album gain', () => {
    const tags = (n: number, gain?: string) => JSON.stringify({ title: 'T', artist: 'A', albumartist: 'A', album: 'Gain', tracknumber: String(n), date: '2020', ...(gain ? { replaygain_album_gain: gain } : {}) })
    upsertTrack(db, makeTrack({ path: '/g/1.flac', albumartist: 'A', album: 'Gain', health_score: 100, has_cover_art: 1, picture_types: '[3]', duration: '3:00', tags_json: tags(1, '-7 dB') }))
    upsertTrack(db, makeTrack({ path: '/g/2.flac', albumartist: 'A', album: 'Gain', health_score: 100, has_cover_art: 1, picture_types: '[3]', duration: '0:00', tags_json: tags(2, '-6 dB') }))
    const genre = healthPolicy({ tagSettings: { ...defaults, genre: 'mandatory' } })
    const [album] = getUnhealthyAlbums(db, genre)
    assert.deepEqual(album.issues.map(i => [i.key, i.count]), [['genre', 2], ['album_gain_differs', 2], ['track_length', 1]])
    // Album checks are SQL over album_gain, so an album at 100% is still listed
    assert.equal(album.health_score, 100)
    const off = healthPolicy({ tagSettings: defaults, healthChecks: { album: { album_gain_differs: { enabled: false } } } })
    assert.deepEqual(getUnhealthyAlbums(db, off), [])
  })

  test('separates null albumartist rows by their track artist', () => {
    upsertTrack(db, makeTrack({ path: '/a/1.flac', artist: 'Artist A', albumartist: null, album: 'Same Title', health_score: 60, has_cover_art: 0 }))
    upsertTrack(db, makeTrack({ path: '/b/1.flac', artist: 'Artist B', albumartist: null, album: 'Same Title', health_score: 70, has_cover_art: 0 }))
    const result = getUnhealthyAlbums(db, policy)
    assert.equal(result.length, 2)
    assert.deepEqual(result.map(row => row.albumartist).sort(), ['Artist A', 'Artist B'])
    assert.ok(result.every(row => row.n_tracks === 1))
  })

  test('groups by albumartist + album, worst health wins', () => {
    upsertTrack(db, makeTrack({ path: '/a/1.flac', albumartist: 'A', album: 'Same', health_score: 100, has_cover_art: 1, tags_json: '{"title":"T","artist":"A","album":"Same","tracknumber":"1","date":"2020"}' }))
    upsertTrack(db, makeTrack({ path: '/a/2.flac', albumartist: 'A', album: 'Same', health_score: 43, has_cover_art: 0, duration: null, tags_json: '{"title":"T2","artist":"A","album":"Same","tracknumber":"2"}' }))
    const result = getUnhealthyAlbums(db, policy)
    assert.equal(result.length, 1)
    assert.equal(result[0].health_score, 43)
    assert.equal(result[0].n_tracks, 2)
  })
})

describe('db — upsertTrack null fields', () => {
  beforeEach(() => { db = makeTestDb() })

  test('handles null optional fields', () => {
    upsertTrack(db, makeTrack({ title: null, artist: null, albumartist: null, album: null }))
    const row = getTrackByPath(db, makeTrack().path)!
    assert.equal(row.title, null)
    assert.equal(row.artist, null)
  })
})

describe('db — getAllTracks ordering', () => {
  beforeEach(() => { db = makeTestDb() })

  test('orders by albumartist → album → tracknumber numerically', () => {
    upsertTrack(db, makeTrack({ path: '/a', albumartist: 'Zebra', album: 'Z', tracknumber: '1' }))
    upsertTrack(db, makeTrack({ path: '/b', albumartist: 'Apple', album: 'A', tracknumber: '1' }))
    upsertTrack(db, makeTrack({ path: '/c', albumartist: 'Apple', album: 'A', tracknumber: '10' }))
    upsertTrack(db, makeTrack({ path: '/d', albumartist: 'Apple', album: 'A', tracknumber: '2' }))

    const rows = getAllTracks(db)
    assert.equal(rows[0].albumartist, 'Apple')
    assert.equal(rows[0].tracknumber, '1')
    assert.equal(rows[1].tracknumber, '2')   // numeric: 2 < 10
    assert.equal(rows[2].tracknumber, '10')
    assert.equal(rows[3].albumartist, 'Zebra')
  })

  test('handles tracknumber in "N/total" format', () => {
    upsertTrack(db, makeTrack({ path: '/a', tracknumber: '3/10' }))
    upsertTrack(db, makeTrack({ path: '/b', tracknumber: '1/10' }))
    const rows = getAllTracks(db)
    assert.equal(rows[0].path, '/b')
    assert.equal(rows[1].path, '/a')
  })

  test('returns empty array when no tracks', () => {
    assert.deepEqual(getAllTracks(db), [])
  })
})

describe('db — removeOrphanedTracks', () => {
  beforeEach(() => { db = makeTestDb() })

  test('removes tracks not in the known-paths list', () => {
    upsertTrack(db, makeTrack({ path: '/keep' }))
    upsertTrack(db, makeTrack({ path: '/remove' }))
    const removed = removeOrphanedTracks(db, ['/keep'])
    assert.equal(removed, 1)
    assert.ok(getTrackByPath(db, '/keep'))
    assert.equal(getTrackByPath(db, '/remove'), undefined)
  })

  test('removes all tracks when knownPaths is empty', () => {
    upsertTrack(db, makeTrack({ path: '/a' }))
    upsertTrack(db, makeTrack({ path: '/b' }))
    const removed = removeOrphanedTracks(db, [])
    assert.equal(removed, 2)
    assert.equal(getAllTracks(db).length, 0)
  })

  test('removes nothing when all paths are known', () => {
    upsertTrack(db, makeTrack({ path: '/a' }))
    const removed = removeOrphanedTracks(db, ['/a'])
    assert.equal(removed, 0)
  })
})

describe('db — lists larger than SQLite\'s variable limit', () => {
  beforeEach(() => { db = makeTestDb() })
  // SQLite allows at most 32,766 bound variables per statement
  const N = 33_500
  const many = (prefix: string) => Array.from({ length: N }, (_, i) => `${prefix}/${i}.flac`)

  test('removeOrphanedTracks handles more known paths than the limit', () => {
    const known = many('/lib')
    const insert = db.transaction(() => {
      for (const p of known.slice(0, 10)) upsertTrack(db, makeTrack({ path: p }))
      upsertTrack(db, makeTrack({ path: '/gone.flac' }))
    })
    insert()
    assert.equal(removeOrphanedTracks(db, known), 1)
    assert.equal(getAllTracks(db).length, 10)
  })

  test('removeTracksByPaths, getTagPrefs, getTagsJsonByPaths and submission updates handle large lists', () => {
    const paths = many('/x')
    upsertTrack(db, makeTrack({ path: paths[5], tags_json: '{"title":"Five"}' }))
    upsertTagPrefs(db, [{ path: paths[7], tagKey: 'title' }])
    assert.deepEqual([...getTagPrefs(db, paths).keys()], [paths[7]])
    assert.deepEqual([...getTagsJsonByPaths(db, paths)], [[paths[5], '{"title":"Five"}']])
    assert.equal(removeTracksByPaths(db, paths), 1)
    const ids = Array.from({ length: N }, (_, i) => i + 1)
    insertPendingSubmissions(db, [{ submissionId: 3, path: '/s.flac' }])
    updateSubmissionsChecked(db, ids)
    resolveSubmissions(db, ids)
    assert.equal(getPendingSubmissions(db).length, 0)
  })
})

describe('db — removeOrphanedTracks with unreadable folders', () => {
  beforeEach(() => { db = makeTestDb() })

  test('keeps tracks under the given folders', () => {
    upsertTrack(db, makeTrack({ path: '/lib/a/1.flac' }))
    upsertTrack(db, makeTrack({ path: '/lib/a/sub/2.flac' }))
    upsertTrack(db, makeTrack({ path: '/lib/ab/3.flac' }))
    upsertTrack(db, makeTrack({ path: '/lib/b/4.flac' }))
    const removed = removeOrphanedTracks(db, [], ['/lib/a'])
    assert.equal(removed, 2)
    assert.deepEqual(getAllTracks(db).map(t => t.path).sort(), ['/lib/a/1.flac', '/lib/a/sub/2.flac'])
  })
})

describe('db — removeTracksByPaths', () => {
  beforeEach(() => { db = makeTestDb() })

  test('removes only the specified paths', () => {
    upsertTrack(db, makeTrack({ path: '/a' }))
    upsertTrack(db, makeTrack({ path: '/b' }))
    upsertTrack(db, makeTrack({ path: '/c' }))
    const removed = removeTracksByPaths(db, ['/a', '/c'])
    assert.equal(removed, 2)
    assert.equal(getAllTracks(db).length, 1)
    assert.ok(getTrackByPath(db, '/b'))
  })

  test('returns 0 for empty paths list', () => {
    upsertTrack(db, makeTrack())
    assert.equal(removeTracksByPaths(db, []), 0)
  })

  test('returns 0 when path does not exist', () => {
    assert.equal(removeTracksByPaths(db, ['/nonexistent']), 0)
  })
})

describe('db — tag preferences', () => {
  beforeEach(() => { db = makeTestDb() })

  test('upsertTagPrefs stores preferences and getTagPrefs retrieves them', () => {
    upsertTagPrefs(db, [
      { path: '/a.flac', tagKey: 'title' },
      { path: '/a.flac', tagKey: 'artist' },
      { path: '/b.flac', tagKey: 'album' },
    ])
    const prefs = getTagPrefs(db, ['/a.flac', '/b.flac'])
    assert.deepEqual([...prefs.get('/a.flac')!].sort(), ['artist', 'title'])
    assert.deepEqual([...prefs.get('/b.flac')!], ['album'])
  })

  test('returns empty map for empty paths list', () => {
    const prefs = getTagPrefs(db, [])
    assert.equal(prefs.size, 0)
  })

  test('upsertTagPrefs is idempotent (OR IGNORE)', () => {
    upsertTagPrefs(db, [{ path: '/a.flac', tagKey: 'title' }])
    upsertTagPrefs(db, [{ path: '/a.flac', tagKey: 'title' }])
    const prefs = getTagPrefs(db, ['/a.flac'])
    assert.equal(prefs.get('/a.flac')!.size, 1)
  })

  test('deleteTagPrefs removes specific key for path', () => {
    upsertTagPrefs(db, [
      { path: '/a.flac', tagKey: 'title' },
      { path: '/a.flac', tagKey: 'artist' },
    ])
    deleteTagPrefs(db, [{ path: '/a.flac', tagKey: 'title' }])
    const prefs = getTagPrefs(db, ['/a.flac'])
    assert.ok(!prefs.get('/a.flac')!.has('title'))
    assert.ok(prefs.get('/a.flac')!.has('artist'))
  })

  test('deleteTagPrefs on empty list does nothing', () => {
    upsertTagPrefs(db, [{ path: '/a.flac', tagKey: 'title' }])
    deleteTagPrefs(db, [])
    const prefs = getTagPrefs(db, ['/a.flac'])
    assert.equal(prefs.get('/a.flac')!.size, 1)
  })
})

describe('db — AcoustID submission queue', () => {
  beforeEach(() => { db = makeTestDb() })

  test('insertPendingSubmissions adds entries and getPendingSubmissions returns them', () => {
    insertPendingSubmissions(db, [
      { submissionId: 101, path: '/a.flac' },
      { submissionId: 102, path: '/b.flac' },
    ])
    const rows = getPendingSubmissions(db)
    assert.equal(rows.length, 2)
    assert.ok(rows.some(r => r.submission_id === 101 && r.path === '/a.flac'))
    assert.ok(rows.some(r => r.submission_id === 102 && r.path === '/b.flac'))
  })

  test('hasPathInQueue returns true for existing path', () => {
    insertPendingSubmissions(db, [{ submissionId: 201, path: '/track.flac' }])
    assert.ok(hasPathInQueue(db, '/track.flac'))
  })

  test('hasPathInQueue returns false for unknown path', () => {
    assert.ok(!hasPathInQueue(db, '/unknown.flac'))
  })

  test('insertPendingSubmissions is idempotent (OR IGNORE)', () => {
    insertPendingSubmissions(db, [{ submissionId: 301, path: '/a.flac' }])
    insertPendingSubmissions(db, [{ submissionId: 301, path: '/a.flac' }])
    assert.equal(getPendingSubmissions(db).length, 1)
  })

  test('resolveSubmissions deletes specific entries', () => {
    insertPendingSubmissions(db, [
      { submissionId: 401, path: '/a.flac' },
      { submissionId: 402, path: '/b.flac' },
    ])
    resolveSubmissions(db, [401])
    const rows = getPendingSubmissions(db)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].submission_id, 402)
  })

  test('resolveSubmissions on empty list does nothing', () => {
    insertPendingSubmissions(db, [{ submissionId: 501, path: '/a.flac' }])
    resolveSubmissions(db, [])
    assert.equal(getPendingSubmissions(db).length, 1)
  })

  test('updateSubmissionsChecked sets last_checked_at', () => {
    insertPendingSubmissions(db, [{ submissionId: 601, path: '/a.flac' }])
    assert.equal(getPendingSubmissions(db)[0].last_checked_at, null)
    updateSubmissionsChecked(db, [601])
    const row = getPendingSubmissions(db)[0]
    assert.ok(row.last_checked_at != null && row.last_checked_at > 0)
  })

  test('removeStaleSubmissions deletes nothing when all entries are fresh', () => {
    insertPendingSubmissions(db, [{ submissionId: 701, path: '/a.flac' }])
    const removed = removeStaleSubmissions(db)
    assert.equal(removed, 0)
    assert.equal(getPendingSubmissions(db).length, 1)
  })
})

describe('db — getLibraryTree', () => {
  beforeEach(() => { db = makeTestDb() })

  test('returns empty array when no tracks', () => {
    assert.deepEqual(getLibraryTree(db), [])
  })

  test('groups tracks by albumartist and album', () => {
    upsertTrack(db, makeTrack({ path: '/a/1.flac', albumartist: 'Artist A', album: 'Album 1', tracknumber: '1', title: 'T1', date: '2020' }))
    upsertTrack(db, makeTrack({ path: '/a/2.flac', albumartist: 'Artist A', album: 'Album 1', tracknumber: '2', title: 'T2', date: '2020' }))
    upsertTrack(db, makeTrack({ path: '/b/1.flac', albumartist: 'Artist B', album: 'Album B', tracknumber: '1', title: 'T3', date: '2019' }))

    const tree = getLibraryTree(db)
    assert.equal(tree.length, 2)

    const artistA = tree.find(a => a.artist === 'Artist A')!
    assert.ok(artistA)
    assert.equal(artistA.albums.length, 1)
    assert.equal(artistA.albums[0].tracks.length, 2)
    assert.equal(artistA.albums[0].tracks[0].n, 1)
    assert.equal(artistA.albums[0].tracks[1].n, 2)
  })

  test('sorts artists alphabetically', () => {
    upsertTrack(db, makeTrack({ path: '/z', albumartist: 'Zebra', album: 'Z' }))
    upsertTrack(db, makeTrack({ path: '/a', albumartist: 'Aardvark', album: 'A' }))
    const tree = getLibraryTree(db)
    assert.equal(tree[0].artist, 'Aardvark')
    assert.equal(tree[1].artist, 'Zebra')
  })

  test('falls back to artist when albumartist is null', () => {
    upsertTrack(db, makeTrack({ path: '/a', albumartist: null, artist: 'Solo Artist' }))
    const tree = getLibraryTree(db)
    assert.equal(tree[0].artist, 'Solo Artist')
  })

  test('orders a multi-disc album by disc, then track', () => {
    const t = (path: string, discnumber: string | null, tracknumber: string) =>
      upsertTrack(db, makeTrack({ path, albumartist: 'A', album: 'Box', discnumber, tracknumber }))
    t('/d2t1', '2', '1')
    t('/d1t2', '1', '2')
    t('/d3t1', '3/3', '1')
    t('/d1t1', '1', '1')
    t('/nodisc', null, '3')
    const tracks = getLibraryTree(db)[0].albums[0].tracks
    assert.deepEqual(tracks.map(x => [x.path, x.disc, x.n]), [
      ['/d1t1', 1, 1], ['/d1t2', 1, 2], ['/nodisc', 1, 3], ['/d2t1', 2, 1], ['/d3t1', 3, 1],
    ])
  })

  test('sorts albums within an artist by year', () => {
    upsertTrack(db, makeTrack({ path: '/b', albumartist: 'A', album: 'Later', date: '2022', tracknumber: '1' }))
    upsertTrack(db, makeTrack({ path: '/a', albumartist: 'A', album: 'Earlier', date: '2018', tracknumber: '1' }))
    const albums = getLibraryTree(db)[0].albums
    assert.equal(albums[0].name, 'Earlier')
    assert.equal(albums[1].name, 'Later')
  })
})

describe('db — trackToApiRow', () => {
  beforeEach(() => { db = makeTestDb() })

  test('translates vorbis key aliases to logical keys', () => {
    upsertTrack(db, makeTrack({
      tags_json: JSON.stringify({
        musicbrainz_recordingid: 'rec-uuid',
        musicbrainz_releaseid: 'rel-uuid',
        replaygain_track_gain: '-5.00 dB',
        replaygain_album_gain: '-3.00 dB',
        acoustid_id: 'acid-uuid',
      }),
    }))
    const row = getTrackByPath(db, makeTrack().path)!
    const api = trackToApiRow(row)
    assert.equal(api.musicbrainz_recordingid, 'rec-uuid')
    assert.equal(api.musicbrainz_releaseid, 'rel-uuid')
    assert.equal(api.rg_track_gain, '-5.00 dB')
    assert.equal(api.rg_album_gain, '-3.00 dB')
    assert.equal(api.acoustid_id, 'acid-uuid')
  })

  test('passes unknown keys through as-is', () => {
    upsertTrack(db, makeTrack({ tags_json: JSON.stringify({ comment: 'hello' }) }))
    const row = getTrackByPath(db, makeTrack().path)!
    const api = trackToApiRow(row)
    assert.equal(api.comment, 'hello')
  })

  test('promotes core columns to top-level fields', () => {
    upsertTrack(db, makeTrack())
    const row = getTrackByPath(db, makeTrack().path)!
    const api = trackToApiRow(row)
    assert.equal(api.title, 'Track One')
    assert.equal(api.artist, 'Artist')
    assert.equal(api.fmt, 'FLAC')
    assert.ok(typeof api.id === 'number')
  })

  test('musicbrainz_albumid (Picard\'s name) maps to musicbrainz_releaseid', () => {
    upsertTrack(db, makeTrack({ tags_json: JSON.stringify({ musicbrainz_albumid: 'legacy-uuid' }) }))
    const row = getTrackByPath(db, makeTrack().path)!
    const api = trackToApiRow(row)
    assert.equal(api.musicbrainz_releaseid, 'legacy-uuid')
  })
})

describe('db — tag names changed: files are read again', () => {
  beforeEach(() => { db = makeTestDb() })

  test('every track is read again at the next scan, once', () => {
    upsertTrack(db, makeTrack({ path: '/music/a.flac' }))
    upsertTrack(db, makeTrack({ path: '/music/b.mp3', format: 'mp3' }))
    rereadTagsOnce(db)
    assert.equal(getTrackByPath(db, '/music/a.flac')?.file_mtime, null)
    assert.equal(getTrackByPath(db, '/music/b.mp3')?.file_mtime, null)

    // A later scan stores the mtime again; later starts leave it alone
    upsertTrack(db, makeTrack({ path: '/music/a.flac' }))
    rereadTagsOnce(db)
    assert.equal(getTrackByPath(db, '/music/a.flac')?.file_mtime, 1700000000)
  })
})

describe('db — tags found in files are listed in the tag schema', () => {
  beforeEach(() => { db = makeTestDb() })

  const def = (key: string) => getTagSchema(db).tags.find(t => t.key === key)

  test('a tag with no definition gets one in the Other group, labelled with its name', () => {
    upsertTrack(db, makeTrack({ tags_json: JSON.stringify({
      title: 'x', musicbrainz_recordingid: 'new', 'name:musicbrainz_recordingid': 'old', 'some custom tag': 'c',
      replaygain_track_gain: '-1 dB',
    }) }))
    const old = def('name:musicbrainz_recordingid')
    assert.equal(old?.label, 'MUSICBRAINZ_RECORDINGID')
    assert.equal(old?.group, 'other')
    assert.equal(def('some custom tag')?.label, 'SOME CUSTOM TAG')
    assert.ok(getTagSchema(db).groups.some(g => g.key === 'other'))
    // Known keys keep their own definition
    assert.equal(def('musicbrainz_recordingid')?.label, 'MusicBrainz Track ID')
    assert.equal(def('replaygain_track_gain'), undefined, 'listed as rg_track_gain')
    assert.equal(def('title')?.group, 'core')
  })

  test('a definition the user changed or deleted is not overwritten by the next scan', () => {
    upsertTrack(db, makeTrack({ tags_json: JSON.stringify({ mytag: 'a' }) }))
    db.prepare("UPDATE tag_definitions SET user_label = 'Mine', group_key = 'content' WHERE key = 'mytag'").run()
    upsertTrack(db, makeTrack({ tags_json: JSON.stringify({ mytag: 'b' }) }))
    assert.equal(def('mytag')?.label, 'Mine')

    deleteTagDefinition(db, 'mytag')
    assert.equal(def('mytag'), undefined)
    // Still in a file, so listed again at the next scan of that file
    upsertTrack(db, makeTrack({ tags_json: JSON.stringify({ mytag: 'b' }) }))
    assert.equal(def('mytag')?.label, 'MYTAG')
  })

  test('databases read with the earlier names are read again once more', () => {
    upsertTrack(db, makeTrack({ path: '/music/a.flac' }))
    db.pragma('user_version = 1')
    rereadTagsOnce(db)
    assert.equal(getTrackByPath(db, '/music/a.flac')?.file_mtime, null)
    assert.equal(db.pragma('user_version', { simple: true }), 4)
  })

  test('databases read before every ID3 frame and M4A atom was a tag are read again once', () => {
    upsertTrack(db, makeTrack({ path: '/music/a.mp3' }))
    db.pragma('user_version = 2')
    rereadTagsOnce(db)
    assert.equal(getTrackByPath(db, '/music/a.mp3')?.file_mtime, null)
    assert.equal(db.pragma('user_version', { simple: true }), 4)
    // Once only
    db.prepare("UPDATE tracks SET file_mtime = 5 WHERE path = '/music/a.mp3'").run()
    rereadTagsOnce(db)
    assert.equal(getTrackByPath(db, '/music/a.mp3')?.file_mtime, 5)
  })
})

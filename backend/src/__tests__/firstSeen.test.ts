// When Graffiti first saw a track: set when the row is first written and
// never changed by later writes or rescans, so "Recently added" doesn't move
// an album to the front when its tags or art are edited.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { upsertTrack, getTrackByPath, getLibraryStats } from '../db.js'
import { firstSeenOf } from '../scanner.js'
import { healthPolicy } from '../pipeline/health.js'

type Track = Parameters<typeof upsertTrack>[1]
const track = (path: string, fields: Partial<Track> = {}): Track => ({
  path, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
  title: null, artist: null, albumartist: 'A', album: 'X', tracknumber: null, discnumber: null,
  date: null, genre: null, duration: null, health_score: null, has_cover_art: null, tags_json: '{}', ...fields,
})

describe('first_seen', () => {
  let db: ReturnType<typeof makeTestDb>
  beforeEach(() => { db = makeTestDb() })

  test('a new track gets the time given, or now', () => {
    upsertTrack(db, track('/m/1.flac', { first_seen: 1000 }))
    assert.equal(getTrackByPath(db, '/m/1.flac')!.first_seen, 1000)
    const before = Math.floor(Date.now() / 1000)
    upsertTrack(db, track('/m/2.flac'))
    const seen = getTrackByPath(db, '/m/2.flac')!.first_seen!
    assert.ok(seen >= before && seen <= before + 5, `${seen} is about now`)
  })

  test('writes and rescans keep it', () => {
    upsertTrack(db, track('/m/1.flac', { first_seen: 1000, file_birthtime: 1000 }))
    upsertTrack(db, track('/m/1.flac', { first_seen: 9000, file_birthtime: 9000, file_mtime: 9000, title: 'new' }))
    upsertTrack(db, track('/m/1.flac'))
    const row = getTrackByPath(db, '/m/1.flac')!
    assert.equal(row.title, null)
    assert.equal(row.file_birthtime, 1)
    assert.equal(row.first_seen, 1000)
  })

  test('a moved track (organize) keeps it', () => {
    upsertTrack(db, track('/m/1.flac', { first_seen: 1000 }))
    db.prepare('UPDATE tracks SET path = ? WHERE path = ?').run('/m/moved.flac', '/m/1.flac')
    upsertTrack(db, track('/m/moved.flac', { first_seen: 5000 }))
    assert.equal(getTrackByPath(db, '/m/moved.flac')!.first_seen, 1000)
  })

  test('from the file: its birth time when the filesystem gives one, else now, never later than now', () => {
    assert.equal(firstSeenOf({ birthtimeMs: 2_000_500, mtimeMs: 9_000_000 }, 10_000_000), 2000)
    assert.equal(firstSeenOf({ birthtimeMs: 0, mtimeMs: 9_000_000 }, 10_000_000), 10_000)
    assert.equal(firstSeenOf({ birthtimeMs: 20_000_000, mtimeMs: 1 }, 10_000_000), 10_000)
  })

  test('Recently added sorts albums by when their first track was seen, not file times', () => {
    upsertTrack(db, track('/m/old1.flac', { album: 'Old', first_seen: 100, file_birthtime: 9999 }))
    upsertTrack(db, track('/m/old2.flac', { album: 'Old', first_seen: 500, file_birthtime: 9999 }))
    upsertTrack(db, track('/m/new.flac', { album: 'New', first_seen: 300, file_birthtime: 1 }))
    upsertTrack(db, track('/m/never.flac', { album: 'Unknown', first_seen: 200 }))
    const recent = getLibraryStats(db, '', healthPolicy({})).recentAlbums
    assert.deepEqual(recent.map(a => [a.album, a.first_seen]), [['New', 300], ['Unknown', 200], ['Old', 100]])
  })
})

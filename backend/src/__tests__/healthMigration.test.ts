import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

// A database from before picture types and album gain were stored
const dir = await mkdtemp(join(tmpdir(), 'gt-health-migrate-'))
process.env.GT_DATA_DIR = dir
{
  const old = new Database(join(dir, 'library.db'))
  old.exec(`
    CREATE TABLE tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL, format TEXT NOT NULL,
      file_size INTEGER, file_mtime INTEGER, title TEXT, artist TEXT, albumartist TEXT, album TEXT,
      tracknumber TEXT, discnumber TEXT, date TEXT, genre TEXT, duration TEXT,
      tags_json TEXT NOT NULL DEFAULT '{}', scanned_at INTEGER DEFAULT (unixepoch()),
      health_score INTEGER, has_cover_art INTEGER);
    CREATE VIEW v_albums_below_full_health AS SELECT 1;`)
  const insert = old.prepare('INSERT INTO tracks (path, format, file_mtime, albumartist, album, tags_json, health_score, has_cover_art) VALUES (?, ?, 5, ?, ?, ?, 100, 1)')
  insert.run('/m/1.mp3', 'mp3', 'A', 'Al', JSON.stringify({ REPLAYGAIN_ALBUM_GAIN: '-7.5 dB' }))
  insert.run('/m/2.mp3', 'mp3', 'A', 'Al', JSON.stringify({ replaygain_album_gain: '-6 dB' }))
  old.pragma('user_version = 3')
  old.close()
}

const { getDb, getHealthSummary, getTrackByPath } = await import('../db.js')
const { healthPolicy, storedTrackHealth } = await import('../pipeline/health.js')

test('an existing database gets the new columns, album gain from its stored tags, and one more full read', () => {
  const db = getDb()
  assert.equal(getTrackByPath(db, '/m/1.mp3')!.album_gain, '-7.50 dB')
  assert.equal(getTrackByPath(db, '/m/2.mp3')!.album_gain, '-6.00 dB')
  // Not read yet: judged as before (any picture is a front cover, length not checked)
  const row = getTrackByPath(db, '/m/1.mp3')!
  assert.equal(row.picture_types, null)
  assert.equal(storedTrackHealth(row, healthPolicy({ tagSettings: { cover_art: 'mandatory' } })).score, 100)
  // The next scan reads every file again, which fills picture types and lengths
  assert.equal(row.file_mtime, null)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'v_albums_below_full_health'").get().n, 0)
  // The album gain check works on the stored values right away
  const policy = healthPolicy({ tagSettings: { cover_art: 'mandatory' } })
  assert.deepEqual(getHealthSummary(db, policy), { tracks: 2, checked: 2, passing: 0, passingPercent: 0, albums: 1, albumsWithIssues: 1 })
  db.close()
})

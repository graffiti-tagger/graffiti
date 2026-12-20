import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

// A database from before first_seen: it is filled from the earliest time
// known for each track (birth time, scan, or an event about its path)
const dir = await mkdtemp(join(tmpdir(), 'gt-first-seen-'))
process.env.GT_DATA_DIR = dir
{
  const old = new Database(join(dir, 'library.db'))
  old.exec(`
    CREATE TABLE tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL, format TEXT NOT NULL,
      file_size INTEGER, file_mtime INTEGER, file_birthtime INTEGER, title TEXT, artist TEXT, albumartist TEXT, album TEXT,
      tracknumber TEXT, discnumber TEXT, date TEXT, genre TEXT, duration TEXT,
      tags_json TEXT NOT NULL DEFAULT '{}', scanned_at INTEGER DEFAULT (unixepoch()));
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, level INTEGER NOT NULL,
      source TEXT NOT NULL, message TEXT NOT NULL, path TEXT, details TEXT);`)
  const insert = old.prepare('INSERT INTO tracks (path, format, file_mtime, file_birthtime, scanned_at) VALUES (?, ?, ?, ?, ?)')
  insert.run('/m/promoted.flac', 'flac', 9000, 8000, 9500)
  insert.run('/m/born.flac', 'flac', 9000, 2000, 9500)
  insert.run('/m/nobirth.flac', 'flac', 9000, null, 9500)
  insert.run('/m/zero.flac', 'flac', 9000, 0, 9500)
  // Promoted at 3000 s (event times are in ms); its file was rewritten since
  old.prepare('INSERT INTO events (ts, level, source, message, path) VALUES (?, 2, ?, ?, ?)').run(3_000_000, 'promote', 'Moved to the library', '/m/promoted.flac')
  old.prepare('INSERT INTO events (ts, level, source, message, path) VALUES (?, 2, ?, ?, ?)').run(9_100_000, 'tags', 'Wrote tags', '/m/promoted.flac')
  old.pragma('user_version = 4')
  old.close()
}

const { getDb, getTrackByPath } = await import('../db.js')

test('an existing database gets first_seen from the earliest known time, not the modified time', () => {
  const db = getDb()
  assert.equal(getTrackByPath(db, '/m/promoted.flac')!.first_seen, 3000)
  assert.equal(getTrackByPath(db, '/m/born.flac')!.first_seen, 2000)
  assert.equal(getTrackByPath(db, '/m/nobirth.flac')!.first_seen, 9500)
  assert.equal(getTrackByPath(db, '/m/zero.flac')!.first_seen, 9500)
})

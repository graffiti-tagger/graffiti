import Database from 'better-sqlite3'
import { logicalTagKey } from './tagKeys.js'
import { ensureEventTable } from './eventLog.js'
import fs from 'fs'
import os from 'os'
import path from 'path'

export function dbPath(): string {
  const dir = process.env.GT_DATA_DIR
    ?? path.join(os.homedir(), '.local', 'share', 'graffiti-tagger')
  return path.join(dir, 'library.db')
}

let _db: Database.Database | null = null

export function getDb(): Database.Database {
  if (!_db) {
    fs.mkdirSync(path.dirname(dbPath()), { recursive: true })
    _db = new Database(dbPath())
    _db.pragma('journal_mode = WAL')
    _db.pragma('foreign_keys = ON')
    migrate(_db)
  }
  return _db
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS track_tag_prefs (
      path    TEXT NOT NULL,
      tag_key TEXT NOT NULL,
      PRIMARY KEY (path, tag_key)
    );
    CREATE TABLE IF NOT EXISTS tracks (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      path             TEXT UNIQUE NOT NULL,
      format           TEXT NOT NULL,
      file_size        INTEGER,
      file_mtime       INTEGER,
      file_birthtime   INTEGER,
      title            TEXT,
      artist           TEXT,
      albumartist      TEXT,
      album            TEXT,
      tracknumber      TEXT,
      discnumber       TEXT,
      date             TEXT,
      genre            TEXT,
      duration         TEXT,
      tags_json        TEXT NOT NULL DEFAULT '{}',
      scanned_at       INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_tracks_albumartist ON tracks (albumartist COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_tracks_album       ON tracks (album COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_tracks_artist      ON tracks (artist COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS acoustid_submission_queue (
      submission_id   INTEGER PRIMARY KEY,
      path            TEXT NOT NULL,
      submitted_at    INTEGER NOT NULL,
      last_checked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS tag_definitions (
      key           TEXT PRIMARY KEY,
      label         TEXT NOT NULL,
      group_key     TEXT NOT NULL,
      sort_order    INTEGER NOT NULL,
      core_field    INTEGER NOT NULL DEFAULT 0,
      grid_default  INTEGER NOT NULL DEFAULT 0,
      read_only     INTEGER NOT NULL DEFAULT 0,
      placeholder   TEXT,
      multi_json    TEXT NOT NULL,
      standard_json TEXT NOT NULL,
      native_json   TEXT NOT NULL,
      notes         TEXT
    );
    CREATE TABLE IF NOT EXISTS tag_groups (
      key        TEXT PRIMARY KEY,
      label      TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tag_vocabularies (
      vocab_key  TEXT NOT NULL,
      value      TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      PRIMARY KEY (vocab_key, value)
    );

    DROP VIEW IF EXISTS v_albums_below_full_health;
    CREATE VIEW v_albums_below_full_health AS
    SELECT
      COALESCE(albumartist, artist, 'Unknown Artist') AS albumartist,
      COALESCE(album, 'Unknown Album') AS album,
      MIN(date) AS date,
      MIN(genre) AS genre,
      MIN(health_score) AS health_score,
      COUNT(*) AS n_tracks,
      SUM(CASE WHEN has_cover_art = 0 THEN 1 ELSE 0 END) AS missing_cover,
      SUM(CASE WHEN duration IS NULL THEN 1 ELSE 0 END) AS missing_duration,
      SUM(CASE WHEN genre IS NULL THEN 1 ELSE 0 END) AS missing_genre,
      SUM(CASE WHEN tracknumber IS NULL THEN 1 ELSE 0 END) AS missing_tracknumber,
      SUM(CASE WHEN discnumber IS NULL THEN 1 ELSE 0 END) AS missing_discnumber
    FROM tracks
    GROUP BY COALESCE(albumartist, artist, 'Unknown Artist'), COALESCE(album, 'Unknown Album')
    HAVING MIN(health_score) < 100
    ORDER BY health_score ASC;
  `)
  // Additive migrations for existing databases
  ensureEventTable(db)
  try { db.exec(`ALTER TABLE tracks ADD COLUMN file_birthtime INTEGER`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE tracks ADD COLUMN health_score INTEGER`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE tracks ADD COLUMN has_cover_art INTEGER`) } catch { /* already exists */ }
  // Indexes supporting grid filter/sort and health rollups.
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tracks_health ON tracks (health_score)`) } catch { /* ignore */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks (genre COLLATE NOCASE)`) } catch { /* ignore */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tracks_date ON tracks (date)`) } catch { /* ignore */ }
}

export interface TrackRow {
  id: number
  path: string
  format: string
  file_size: number | null
  file_mtime: number | null
  file_birthtime: number | null
  title: string | null
  artist: string | null
  albumartist: string | null
  album: string | null
  tracknumber: string | null
  discnumber: string | null
  date: string | null
  genre: string | null
  duration: string | null
  tags_json: string
  scanned_at: number
  health_score?: number | null
  has_cover_art?: number | null  // 0/1/NULL(=unchecked)
}

export function upsertTrack(
  db: Database.Database,
  track: Omit<TrackRow, 'id' | 'scanned_at'>
): void {
  db.prepare(`
    INSERT INTO tracks
      (path, format, file_size, file_mtime, file_birthtime, title, artist, albumartist,
       album, tracknumber, discnumber, date, genre, duration, tags_json,
       health_score, has_cover_art)
    VALUES
      (@path, @format, @file_size, @file_mtime, @file_birthtime, @title, @artist, @albumartist,
       @album, @tracknumber, @discnumber, @date, @genre, @duration, @tags_json,
       @health_score, @has_cover_art)
    ON CONFLICT(path) DO UPDATE SET
      format         = excluded.format,
      file_size      = excluded.file_size,
      file_mtime     = excluded.file_mtime,
      file_birthtime = excluded.file_birthtime,
      title          = excluded.title,
      artist         = excluded.artist,
      albumartist    = excluded.albumartist,
      album          = excluded.album,
      tracknumber    = excluded.tracknumber,
      discnumber     = excluded.discnumber,
      date           = excluded.date,
      genre          = excluded.genre,
      duration       = excluded.duration,
      tags_json      = excluded.tags_json,
      health_score   = excluded.health_score,
      has_cover_art  = excluded.has_cover_art,
      scanned_at     = unixepoch()
  `).run(track)
}

export function getTrackByPath(db: Database.Database, filePath: string): TrackRow | undefined {
  return db.prepare('SELECT * FROM tracks WHERE path = ?').get(filePath) as TrackRow | undefined
}

export function getAllTracks(db: Database.Database): TrackRow[] {
  return db.prepare(`
    SELECT * FROM tracks
    ORDER BY
      LOWER(COALESCE(albumartist, artist, '')),
      LOWER(COALESCE(album, '')),
      -- parse leading integer from tracknumber (handles "03" and "3/11")
      CAST(tracknumber AS INTEGER)
  `).all() as TrackRow[]
}

/** Total number of tracks in the library. */
export function countTracks(db: Database.Database): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM tracks`).get() as { n: number }
  return row.n
}

/**
 * Fetch a single page of tracks using the same ordering as getAllTracks.
 * `limit` and `offset` are applied after the ORDER BY, so pagination is stable.
 */
export function getTracksPage(db: Database.Database, limit: number, offset: number): TrackRow[] {
  const safeLimit = Math.max(0, Math.floor(limit))
  const safeOffset = Math.max(0, Math.floor(offset))
  if (safeLimit === 0) return []
  return db.prepare(`
    SELECT * FROM tracks
    ORDER BY
      LOWER(COALESCE(albumartist, artist, '')),
      LOWER(COALESCE(album, '')),
      -- parse leading integer from tracknumber (handles "03" and "3/11")
      CAST(tracknumber AS INTEGER)
    LIMIT ? OFFSET ?
  `).all(safeLimit, safeOffset) as TrackRow[]
}

// Lists are passed as one JSON parameter and read with json_each(?), so their
// size is not limited by SQLite's maximum number of bound variables.

/**
 * Deletes tracks whose path is not in `knownPaths`. Tracks under any folder in
 * `keepUnder` are kept: those folders could not be read, so their files are
 * not known to be gone.
 */
export function removeOrphanedTracks(db: Database.Database, knownPaths: string[], keepUnder: string[] = []): number {
  const prefixes = keepUnder.map(dir => dir.endsWith(path.sep) ? dir : dir + path.sep)
  return db.prepare(`
    DELETE FROM tracks
    WHERE path NOT IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) k WHERE substr(tracks.path, 1, length(k.value)) = k.value)
  `).run(JSON.stringify(knownPaths), JSON.stringify(prefixes)).changes
}

export function removeTracksByPaths(db: Database.Database, paths: string[]): number {
  if (paths.length === 0) return 0
  return db.prepare('DELETE FROM tracks WHERE path IN (SELECT value FROM json_each(?))').run(JSON.stringify(paths)).changes
}

/** tags_json of the given tracks, by path. Paths not in the index are left out. */
export function getTagsJsonByPaths(db: Database.Database, paths: string[]): Map<string, string> {
  if (paths.length === 0) return new Map()
  const rows = db.prepare('SELECT path, tags_json FROM tracks WHERE path IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(paths)) as { path: string; tags_json: string }[]
  return new Map(rows.map(r => [r.path, r.tags_json]))
}

/** Moves a file's tag preferences and pending AcoustID submissions to its new path. */
export function moveTrackSideRows(db: Database.Database, from: string, to: string): void {
  db.prepare('UPDATE OR REPLACE track_tag_prefs SET path = ? WHERE path = ?').run(to, from)
  db.prepare('UPDATE acoustid_submission_queue SET path = ? WHERE path = ?').run(to, from)
}

export function getTagPrefs(db: Database.Database, paths: string[]): Map<string, Set<string>> {
  if (paths.length === 0) return new Map()
  const rows = db.prepare(
    'SELECT path, tag_key FROM track_tag_prefs WHERE path IN (SELECT value FROM json_each(?))'
  ).all(JSON.stringify(paths)) as { path: string; tag_key: string }[]
  const map = new Map<string, Set<string>>()
  for (const row of rows) {
    if (!map.has(row.path)) map.set(row.path, new Set())
    map.get(row.path)!.add(row.tag_key)
  }
  return map
}

export function upsertTagPrefs(db: Database.Database, prefs: Array<{ path: string; tagKey: string }>): void {
  if (prefs.length === 0) return
  const stmt = db.prepare('INSERT OR IGNORE INTO track_tag_prefs (path, tag_key) VALUES (?, ?)')
  for (const { path, tagKey } of prefs) stmt.run(path, tagKey)
}

export function deleteTagPrefs(db: Database.Database, items: Array<{ path: string; tagKey: string }>): void {
  if (items.length === 0) return
  const stmt = db.prepare('DELETE FROM track_tag_prefs WHERE path = ? AND tag_key = ?')
  for (const { path, tagKey } of items) stmt.run(path, tagKey)
}

// --- AcoustID submission queue ---

export interface AcoustIDQueueRow {
  submission_id: number
  path: string
  submitted_at: number
  last_checked_at: number | null
}

export function insertPendingSubmissions(db: Database.Database, items: Array<{ submissionId: number; path: string }>): void {
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO acoustid_submission_queue (submission_id, path, submitted_at) VALUES (?, ?, unixepoch())'
  )
  for (const { submissionId, path } of items) stmt.run(submissionId, path)
}

export function getPendingSubmissions(db: Database.Database): AcoustIDQueueRow[] {
  return db.prepare(
    'SELECT * FROM acoustid_submission_queue WHERE submitted_at > unixepoch() - 86400 ORDER BY submitted_at'
  ).all() as AcoustIDQueueRow[]
}

export function hasPathInQueue(db: Database.Database, filePath: string): boolean {
  return db.prepare(
    'SELECT 1 FROM acoustid_submission_queue WHERE path = ? AND submitted_at > unixepoch() - 86400'
  ).get(filePath) != null
}

export function resolveSubmissions(db: Database.Database, submissionIds: number[]): void {
  if (submissionIds.length === 0) return
  db.prepare('DELETE FROM acoustid_submission_queue WHERE submission_id IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(submissionIds))
}

export function updateSubmissionsChecked(db: Database.Database, submissionIds: number[]): void {
  if (submissionIds.length === 0) return
  db.prepare(
    'UPDATE acoustid_submission_queue SET last_checked_at = unixepoch() WHERE submission_id IN (SELECT value FROM json_each(?))'
  ).run(JSON.stringify(submissionIds))
}

export function removeStaleSubmissions(db: Database.Database): number {
  return db.prepare(
    'DELETE FROM acoustid_submission_queue WHERE submitted_at <= unixepoch() - 86400'
  ).run().changes
}

// --- Tree / API shapes ---

export interface TrackSummary {
  id: number
  path: string
  n: number
  /** Disc number; 1 when the file has none. */
  disc: number
  title: string
  fmt: string
  dur: string
  health: number | null
}

export interface AlbumSummary {
  name: string
  year: string | null
  genre: string | null
  tracks: TrackSummary[]
}

export interface ArtistSummary {
  artist: string
  albums: AlbumSummary[]
}

function parseTrackNum(tn: string | null): number {
  if (!tn) return 0
  return parseInt(tn.split('/')[0]) || 0
}

// Split albumartist on ; not followed by a space (pseudo-standard used by many taggers).
// "Bach;Handel" → ["Bach","Handel"]   "Bach; Handel" → ["Bach; Handel"]
function splitArtists(albumartist: string | null, artist: string | null): string[] {
  const raw = albumartist || artist || 'Unknown Artist'
  const parts = raw.split(/;(?! )/).map(s => s.trim()).filter(Boolean)
  return parts.length > 0 ? parts : ['Unknown Artist']
}

export function getLibraryTree(db: Database.Database): ArtistSummary[] {
  const rows = getAllTracks(db)

  const artistMap = new Map<string, Map<string, TrackRow[]>>()
  for (const row of rows) {
    const album = row.album || 'Unknown Album'
    for (const artist of splitArtists(row.albumartist, row.artist)) {
      if (!artistMap.has(artist)) artistMap.set(artist, new Map())
      const albums = artistMap.get(artist)!
      if (!albums.has(album)) albums.set(album, [])
      albums.get(album)!.push(row)
    }
  }

  return [...artistMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([artist, albums]) => ({
      artist,
      albums: [...albums.entries()]
        .sort(([, ta], [, tb]) => {
          const ya = ta[0]?.date?.slice(0, 4) ?? ''
          const yb = tb[0]?.date?.slice(0, 4) ?? ''
          return ya.localeCompare(yb)
        })
        .map(([name, tracks]) => ({
          name,
          year: tracks[0]?.date?.slice(0, 4) ?? null,
          genre: tracks[0]?.genre ?? null,
          tracks: tracks
            .sort((a, b) =>
              (parseTrackNum(a.discnumber) || 1) - (parseTrackNum(b.discnumber) || 1) ||
              parseTrackNum(a.tracknumber) - parseTrackNum(b.tracknumber))
            .map(t => ({
              id: t.id,
              path: t.path,
              n: parseTrackNum(t.tracknumber),
              disc: parseTrackNum(t.discnumber) || 1,
              title: t.title ?? '',
              fmt: t.format.toUpperCase(),
              dur: t.duration ?? '',
              health: t.health_score ?? null,
            })),
        })),
    }))
}

export interface UnhealthyAlbum {
  albumartist: string
  album: string
  date: string | null
  genre: string | null
  health_score: number
  n_tracks: number
  missing_cover: number
  missing_duration: number
  missing_genre: number
  missing_tracknumber: number
  missing_discnumber: number
}

export interface TagDefinitionRecord {
  key: string
  label: string
  group: string
  sortOrder: number
  coreField?: boolean
  gridDefault?: boolean
  readOnly?: boolean
  placeholder: string | null
  multi: { vorbis: boolean; id3: boolean; mp4: boolean }
  standard: { vorbis: boolean; id3: boolean; mp4: boolean }
  nativeKey: { vorbis: string; id3: string; mp4: string }
  notes?: string
}

export interface TagGroupRecord {
  key: string
  label: string
  sortOrder: number
}

const DEFAULT_TAG_GROUPS: TagGroupRecord[] = [
  { key: 'core', label: 'Core', sortOrder: 1 },
  { key: 'people', label: 'People', sortOrder: 2 },
  { key: 'content', label: 'Content', sortOrder: 3 },
  { key: 'release', label: 'Release', sortOrder: 4 },
  { key: 'replaygain', label: 'ReplayGain', sortOrder: 5 },
  { key: 'musicbrainz', label: 'MusicBrainz', sortOrder: 6 },
  { key: 'acoustid', label: 'AcoustID', sortOrder: 7 },
  { key: 'technical', label: 'Technical', sortOrder: 8 },
]

const DEFAULT_TAG_DEFS: Omit<TagDefinitionRecord, 'sortOrder'>[] = [
  { key: 'title', label: 'Title', group: 'core', coreField: true, gridDefault: true, placeholder: '%title%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: true, id3: true, mp4: true }, nativeKey: { vorbis: 'TITLE', id3: 'TIT2', mp4: '©nam' } },
  { key: 'artist', label: 'Artist', group: 'core', coreField: true, gridDefault: true, placeholder: '%artist%', multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: true, id3: true, mp4: true }, nativeKey: { vorbis: 'ARTIST', id3: 'TPE1', mp4: '©ART' } },
  { key: 'albumartist', label: 'Album Artist', group: 'core', coreField: true, gridDefault: true, placeholder: '%albumartist%', multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'ALBUMARTIST', id3: 'TPE2', mp4: 'aART' }, notes: 'Also written as ALBUM_ARTIST in some Vorbis tools.' },
  { key: 'album', label: 'Album', group: 'core', coreField: true, gridDefault: true, placeholder: '%album%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: true, id3: true, mp4: true }, nativeKey: { vorbis: 'ALBUM', id3: 'TALB', mp4: '©alb' } },
  { key: 'tracknumber', label: 'Track #', group: 'core', coreField: true, gridDefault: true, placeholder: '%tracknumber%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: true, id3: true, mp4: true }, nativeKey: { vorbis: 'TRACKNUMBER', id3: 'TRCK', mp4: 'trkn' }, notes: "May be stored as 'n' or 'n/total'. In MP4, trkn is a binary atom holding both values." },
  { key: 'tracktotal', label: 'Total Tracks', group: 'core', gridDefault: false, placeholder: '%totaltracks%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'TRACKTOTAL', id3: 'TRCK', mp4: 'trkn' }, notes: "In ID3 and MP4 this shares the same frame/atom as tracknumber. In Vorbis, stored separately or as 'n/total' in TRACKNUMBER." },
  { key: 'discnumber', label: 'Disc #', group: 'core', coreField: true, gridDefault: true, placeholder: '%discnumber%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'DISCNUMBER', id3: 'TPOS', mp4: 'disk' } },
  { key: 'disctotal', label: 'Total Discs', group: 'core', gridDefault: false, placeholder: '%disctotal%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'DISCTOTAL', id3: 'TPOS', mp4: 'disk' }, notes: 'Shares frame/atom with discnumber, same pattern as tracktotal.' },
  { key: 'date', label: 'Date', group: 'core', coreField: true, gridDefault: true, placeholder: '%date%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: true, id3: true, mp4: true }, nativeKey: { vorbis: 'DATE', id3: 'TDRC', mp4: '©day' }, notes: 'ID3v2.3 used TYER (year only) + TDAT; ID3v2.4 uses TDRC which supports full ISO 8601 dates. Vorbis DATE is the canonical field.' },
  { key: 'genre', label: 'Genre', group: 'core', coreField: true, gridDefault: true, placeholder: '%genre%', multi: { vorbis: true, id3: true, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'GENRE', id3: 'TCON', mp4: '©gen' }, notes: 'ID3 TCON also has a numeric genre-code system inherited from ID3v1. MP4 has both gnre (numeric) and ©gen (text); prefer ©gen.' },
  { key: 'composer', label: 'Composer', group: 'people', placeholder: '%composer%', multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: true }, nativeKey: { vorbis: 'COMPOSER', id3: 'TCOM', mp4: '©wrt' } },
  { key: 'performer', label: 'Performer', group: 'people', placeholder: '%performer%', multi: { vorbis: true, id3: true, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'PERFORMER', id3: 'TMCL', mp4: '----:com.apple.iTunes:PERFORMER' } },
  { key: 'lyricist', label: 'Lyricist', group: 'people', placeholder: null, multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'LYRICIST', id3: 'TEXT', mp4: '----:com.apple.iTunes:LYRICIST' } },
  { key: 'conductor', label: 'Conductor', group: 'people', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'CONDUCTOR', id3: 'TPE3', mp4: '----:com.apple.iTunes:CONDUCTOR' } },
  { key: 'remixedby', label: 'Remixed By', group: 'people', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'REMIXER', id3: 'TPE4', mp4: '----:com.apple.iTunes:REMIXEDBY' } },
  { key: 'producer', label: 'Producer', group: 'people', placeholder: null, multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'PRODUCER', id3: 'TIPL:producer', mp4: '----:com.apple.iTunes:PRODUCER' } },
  { key: 'engineer', label: 'Engineer', group: 'people', placeholder: null, multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'ENGINEER', id3: 'TIPL:engineer', mp4: '----:com.apple.iTunes:ENGINEER' } },
  { key: 'mixer', label: 'Mixer', group: 'people', placeholder: null, multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'MIXER', id3: 'TIPL:DJ-mix', mp4: '----:com.apple.iTunes:MIXER' } },
  { key: 'comment', label: 'Comment', group: 'content', placeholder: '%comment%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: true }, nativeKey: { vorbis: 'COMMENT', id3: 'COMM', mp4: '©cmt' } },
  { key: 'lyrics', label: 'Lyrics', group: 'content', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: true }, nativeKey: { vorbis: 'LYRICS', id3: 'USLT', mp4: '©lyr' } },
  { key: 'grouping', label: 'Grouping', group: 'content', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: true }, nativeKey: { vorbis: 'GROUPING', id3: 'TIT1', mp4: '©grp' } },
  { key: 'bpm', label: 'BPM', group: 'content', placeholder: '%bpm%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: true }, nativeKey: { vorbis: 'BPM', id3: 'TBPM', mp4: 'tmpo' } },
  { key: 'key', label: 'Initial Key', group: 'content', placeholder: '%key%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'INITIALKEY', id3: 'TKEY', mp4: '----:com.apple.iTunes:INITIALKEY' }, notes: 'Musical key, e.g. Am, C#m, or Camelot code 8A.' },
  { key: 'mood', label: 'Mood', group: 'content', placeholder: '%mood%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'MOOD', id3: 'TMOO', mp4: '----:com.apple.iTunes:MOOD' } },
  { key: 'catalognumber', label: 'Catalog #', group: 'release', placeholder: '%catalognumber%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'CATALOGNUMBER', id3: 'TXXX:CATALOGNUMBER', mp4: '----:com.apple.iTunes:CATALOGNUMBER' } },
  { key: 'barcode', label: 'Barcode', group: 'release', placeholder: '%barcode%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'BARCODE', id3: 'TXXX:BARCODE', mp4: '----:com.apple.iTunes:BARCODE' } },
  { key: 'label', label: 'Label', group: 'release', placeholder: '%label%', multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'LABEL', id3: 'TPUB', mp4: '----:com.apple.iTunes:LABEL' } },
  { key: 'media', label: 'Media', group: 'release', placeholder: '%media%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: true, mp4: false }, nativeKey: { vorbis: 'MEDIA', id3: 'TMED', mp4: '----:com.apple.iTunes:MEDIA' } },
  { key: 'releasecountry', label: 'Release Country', group: 'release', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'RELEASECOUNTRY', id3: 'TXXX:MusicBrainz Album Release Country', mp4: '----:com.apple.iTunes:MusicBrainz Album Release Country' } },
  { key: 'releasestatus', label: 'Release Status', group: 'release', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'RELEASESTATUS', id3: 'TXXX:MusicBrainz Album Status', mp4: '----:com.apple.iTunes:MusicBrainz Album Status' } },
  { key: 'releasetype', label: 'Release Type', group: 'release', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'RELEASETYPE', id3: 'TXXX:MusicBrainz Album Type', mp4: '----:com.apple.iTunes:MusicBrainz Album Type' } },
  { key: 'isrc', label: 'ISRC', group: 'release', placeholder: '%isrc%', multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'ISRC', id3: 'TSRC', mp4: '----:com.apple.iTunes:ISRC' } },
  { key: 'copyright', label: 'Copyright', group: 'release', placeholder: '%copyright%', multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'COPYRIGHT', id3: 'TCOP', mp4: 'cprt' } },
  { key: 'compilation', label: 'Compilation', group: 'release', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'COMPILATION', id3: 'TCMP', mp4: 'cpil' }, notes: 'Boolean 0/1. ID3 TCMP is an iTunes extension; some tools use TXXX:COMPILATION instead.' },
  { key: 'rg_track_gain', label: 'RG Track Gain', group: 'replaygain', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'REPLAYGAIN_TRACK_GAIN', id3: 'TXXX:REPLAYGAIN_TRACK_GAIN', mp4: '----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN' }, notes: "Value in dB, e.g. '-7.23 dB'." },
  { key: 'rg_track_peak', label: 'RG Track Peak', group: 'replaygain', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'REPLAYGAIN_TRACK_PEAK', id3: 'TXXX:REPLAYGAIN_TRACK_PEAK', mp4: '----:com.apple.iTunes:REPLAYGAIN_TRACK_PEAK' } },
  { key: 'rg_album_gain', label: 'RG Album Gain', group: 'replaygain', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'REPLAYGAIN_ALBUM_GAIN', id3: 'TXXX:REPLAYGAIN_ALBUM_GAIN', mp4: '----:com.apple.iTunes:REPLAYGAIN_ALBUM_GAIN' } },
  { key: 'rg_album_peak', label: 'RG Album Peak', group: 'replaygain', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'REPLAYGAIN_ALBUM_PEAK', id3: 'TXXX:REPLAYGAIN_ALBUM_PEAK', mp4: '----:com.apple.iTunes:REPLAYGAIN_ALBUM_PEAK' } },
  { key: 'musicbrainz_recordingid', label: 'MB Recording ID', group: 'musicbrainz', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'MUSICBRAINZ_RECORDINGID', id3: 'TXXX:MUSICBRAINZ_RECORDINGID', mp4: '----:com.apple.iTunes:MUSICBRAINZ_RECORDINGID' } },
  { key: 'musicbrainz_releaseid', label: 'MB Release ID', group: 'musicbrainz', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'MUSICBRAINZ_RELEASEID', id3: 'TXXX:MUSICBRAINZ_RELEASEID', mp4: '----:com.apple.iTunes:MUSICBRAINZ_RELEASEID' } },
  { key: 'musicbrainz_artistid', label: 'MB Artist ID', group: 'musicbrainz', placeholder: null, multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'MUSICBRAINZ_ARTISTID', id3: 'TXXX:MUSICBRAINZ_ARTISTID', mp4: '----:com.apple.iTunes:MUSICBRAINZ_ARTISTID' } },
  { key: 'musicbrainz_releasegroupid', label: 'MB Release Group ID', group: 'musicbrainz', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'MUSICBRAINZ_RELEASEGROUPID', id3: 'TXXX:MUSICBRAINZ_RELEASEGROUPID', mp4: '----:com.apple.iTunes:MUSICBRAINZ_RELEASEGROUPID' } },
  { key: 'musicbrainz_trackid', label: 'MB Track ID', group: 'musicbrainz', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'MUSICBRAINZ_TRACKID', id3: 'TXXX:MUSICBRAINZ_TRACKID', mp4: '----:com.apple.iTunes:MUSICBRAINZ_TRACKID' }, notes: 'The release-specific track ID, distinct from the recording ID.' },
  { key: 'acoustid_id', label: 'AcoustID', group: 'acoustid', placeholder: null, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'ACOUSTID_ID', id3: 'TXXX:Acoustid Id', mp4: '----:com.apple.iTunes:ACOUSTID_ID' } },
  { key: 'acoustid_fingerprint', label: 'AcoustID Fingerprint', group: 'acoustid', placeholder: null, readOnly: true, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'ACOUSTID_FINGERPRINT', id3: 'TXXX:Acoustid Fingerprint', mp4: '----:com.apple.iTunes:ACOUSTID_FINGERPRINT' }, notes: 'Computed by fpcalc; very long string. Usually not displayed directly.' },
  { key: 'encoder', label: 'Encoder', group: 'technical', placeholder: null, readOnly: true, multi: { vorbis: false, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false }, nativeKey: { vorbis: 'ENCODED_BY', id3: 'TSSE', mp4: '©too' } },
]

const DEFAULT_ID3_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge',
  'Hip-Hop', 'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop',
  'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial', 'Alternative',
  'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient',
  'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance', 'Classical',
  'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'AlternRock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative',
  'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave',
  'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream',
  'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40', 'Christian Rap',
  'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave',
  'Psychadelic', 'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal',
  'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll',
  'Hard Rock', 'Folk', 'Folk-Rock', 'National Folk', 'Swing', 'Fast Fusion',
  'Bebob', 'Latin', 'Revival', 'Celtic', 'Bluegrass', 'Avantgarde',
  'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock',
  'Slow Rock', 'Big Band', 'Chorus', 'Easy Listening', 'Acoustic', 'Humour',
  'Speech', 'Chanson', 'Opera', 'Chamber Music', 'Sonata', 'Symphony',
  'Booty Bass', 'Primus', 'Porn Groove', 'Satire', 'Slow Jam', 'Club',
  'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul',
  'Freestyle', 'Duet', 'Punk Rock', 'Drum Solo', 'A capella', 'Euro-House',
  'Dance Hall', 'Goa', 'Drum & Bass', 'Club-House', 'Hardcore', 'Terror',
  'Indie', 'Britpop', 'Negerpunk', 'Polsk Punk', 'Beat',
  'Christian Gangsta Rap', 'Heavy Metal', 'Black Metal', 'Crossover',
  'Contemporary Christian', 'Christian Rock', 'Merengue', 'Salsa',
  'Trash Metal', 'Anime', 'JPop', 'Synthpop',
]

export function seedTagSchema(db: Database.Database): void {
  const insertGroup = db.prepare(
    'INSERT OR IGNORE INTO tag_groups (key, label, sort_order) VALUES (?, ?, ?)'
  )
  for (const g of DEFAULT_TAG_GROUPS) {
    insertGroup.run(g.key, g.label, g.sortOrder)
  }
  const insertTag = db.prepare(
    'INSERT OR IGNORE INTO tag_definitions (key, label, group_key, sort_order, core_field, grid_default, read_only, placeholder, multi_json, standard_json, native_json, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
  DEFAULT_TAG_DEFS.forEach((t, idx) => {
    insertTag.run(
      t.key,
      t.label,
      t.group,
      idx + 1,
      t.coreField ? 1 : 0,
      t.gridDefault ? 1 : 0,
      t.readOnly ? 1 : 0,
      t.placeholder ?? null,
      JSON.stringify(t.multi),
      JSON.stringify(t.standard),
      JSON.stringify(t.nativeKey),
      t.notes ?? null
    )
  })
  const existingVocab = (
    db.prepare("SELECT COUNT(*) AS cnt FROM tag_vocabularies WHERE vocab_key = 'id3_genre'").get() as { cnt: number }
  ).cnt
  if (existingVocab === 0) {
    const insertVocab = db.prepare("INSERT OR IGNORE INTO tag_vocabularies (vocab_key, value, sort_order) VALUES ('id3_genre', ?, ?)")
    DEFAULT_ID3_GENRES.forEach((val, idx) => {
      insertVocab.run(val, idx + 1)
    })
  }
}

export function getTagSchema(db: Database.Database): {
  tags: TagDefinitionRecord[]
  groups: TagGroupRecord[]
  vocabularies: Record<string, string[]>
} {
  seedTagSchema(db)
  const groupRows = db
    .prepare('SELECT key, label, sort_order AS sortOrder FROM tag_groups ORDER BY sort_order ASC, key ASC')
    .all() as TagGroupRecord[]
  const tagRows = db
    .prepare(
      'SELECT key, label, group_key AS groupKey, sort_order AS sortOrder, core_field AS coreField, grid_default AS gridDefault, read_only AS readOnly, placeholder, multi_json AS multiJson, standard_json AS standardJson, native_json AS nativeJson, notes FROM tag_definitions ORDER BY sort_order ASC, key ASC'
    )
    .all() as Array<{
    key: string
    label: string
    groupKey: string
    sortOrder: number
    coreField: number
    gridDefault: number
    readOnly: number
    placeholder: string | null
    multiJson: string
    standardJson: string
    nativeJson: string
    notes: string | null
  }>
  const vocabRows = db
    .prepare('SELECT vocab_key AS vocabKey, value FROM tag_vocabularies ORDER BY vocab_key ASC, sort_order ASC, value ASC')
    .all() as Array<{ vocabKey: string; value: string }>
  const tags: TagDefinitionRecord[] = tagRows.map(r => ({
    key: r.key,
    label: r.label,
    group: r.groupKey,
    sortOrder: r.sortOrder,
    ...(r.coreField ? { coreField: true } : {}),
    ...(r.gridDefault ? { gridDefault: true } : {}),
    ...(r.readOnly ? { readOnly: true } : {}),
    placeholder: r.placeholder,
    multi: JSON.parse(r.multiJson),
    standard: JSON.parse(r.standardJson),
    nativeKey: JSON.parse(r.nativeJson),
    ...(r.notes ? { notes: r.notes } : {}),
  }))
  const vocabularies: Record<string, string[]> = {}
  for (const v of vocabRows) {
    ;(vocabularies[v.vocabKey] ??= []).push(v.value)
  }
  return { tags, groups: groupRows, vocabularies }
}

export interface TagDefinitionInput {
  key: string
  label: string
  group: string
  sortOrder?: number
  coreField?: boolean
  gridDefault?: boolean
  readOnly?: boolean
  placeholder?: string | null
  multi?: { vorbis: boolean; id3: boolean; mp4: boolean }
  standard?: { vorbis: boolean; id3: boolean; mp4: boolean }
  nativeKey?: { vorbis: string; id3: string; mp4: string }
  notes?: string
}

/** Raised for a tag schema change that isn't allowed; the API answers 400. */
export class TagSchemaError extends Error {}

const TAG_KEY_PATTERN = /^[a-z][a-z0-9_]*$/

function nextTagSortOrder(db: Database.Database): number {
  const row = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tag_definitions').get() as { m: number }
  return row.m + 1
}

/**
 * Add a tag, or update one. Fields left out keep their current value (the
 * Settings form only edits label, group and placeholder), and a built-in
 * read-only tag stays read-only.
 */
export function upsertTagDefinition(db: Database.Database, input: TagDefinitionInput): void {
  if (!TAG_KEY_PATTERN.test(input.key)) {
    throw new TagSchemaError('Tag key must start with a letter and use only a-z, 0-9 and _')
  }
  seedTagSchema(db)
  const existing = getTagSchema(db).tags.find(t => t.key === input.key)
  const builtIn = DEFAULT_TAG_DEFS.find(t => t.key === input.key)
  const upper = input.key.toUpperCase()
  const tag = {
    key: input.key,
    label: input.label,
    group: input.group,
    sortOrder: input.sortOrder ?? existing?.sortOrder,
    coreField: input.coreField ?? existing?.coreField ?? false,
    gridDefault: input.gridDefault ?? existing?.gridDefault ?? false,
    readOnly: !!builtIn?.readOnly || (input.readOnly ?? existing?.readOnly ?? false),
    placeholder: input.placeholder ?? existing?.placeholder ?? null,
    multi: input.multi ?? existing?.multi ?? { vorbis: true, id3: false, mp4: false },
    standard: input.standard ?? existing?.standard ?? { vorbis: false, id3: false, mp4: false },
    nativeKey: input.nativeKey ?? existing?.nativeKey ?? { vorbis: upper, id3: `TXXX:${upper}`, mp4: `----:com.apple.iTunes:${upper}` },
    notes: input.notes ?? existing?.notes,
  }
  db.prepare(
    `INSERT INTO tag_definitions (key, label, group_key, sort_order, core_field, grid_default, read_only, placeholder, multi_json, standard_json, native_json, notes)
     VALUES (@key, @label, @group, @sortOrder, @coreField, @gridDefault, @readOnly, @placeholder, @multiJson, @standardJson, @nativeJson, @notes)
     ON CONFLICT(key) DO UPDATE SET
       label = excluded.label, group_key = excluded.group_key, sort_order = excluded.sort_order,
       core_field = excluded.core_field, grid_default = excluded.grid_default, read_only = excluded.read_only,
       placeholder = excluded.placeholder, multi_json = excluded.multi_json, standard_json = excluded.standard_json,
       native_json = excluded.native_json, notes = excluded.notes`
  ).run({
    key: tag.key,
    label: tag.label,
    group: tag.group,
    sortOrder: tag.sortOrder ?? nextTagSortOrder(db),
    coreField: tag.coreField ? 1 : 0,
    gridDefault: tag.gridDefault ? 1 : 0,
    readOnly: tag.readOnly ? 1 : 0,
    placeholder: tag.placeholder ?? null,
    multiJson: JSON.stringify(tag.multi),
    standardJson: JSON.stringify(tag.standard),
    nativeJson: JSON.stringify(tag.nativeKey),
    notes: tag.notes ?? null,
  })
}

export function deleteTagDefinition(db: Database.Database, key: string): void {
  // Built-ins are re-seeded on every schema read, so deleting one can't work.
  if (DEFAULT_TAG_DEFS.some(t => t.key === key)) throw new TagSchemaError(`"${key}" is a built-in tag and can't be deleted`)
  db.prepare('DELETE FROM tag_definitions WHERE key = ?').run(key)
}

export function upsertTagGroup(db: Database.Database, group: { key: string; label: string; sortOrder?: number }): void {
  seedTagSchema(db)
  const row = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tag_groups').get() as { m: number }
  db.prepare(
    'INSERT INTO tag_groups (key, label, sort_order) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET label = excluded.label, sort_order = excluded.sort_order'
  ).run(group.key, group.label, group.sortOrder ?? row.m + 1)
}

export function deleteTagGroup(db: Database.Database, key: string): void {
  if (DEFAULT_TAG_GROUPS.some(g => g.key === key)) throw new TagSchemaError(`"${key}" is a built-in group and can't be deleted`)
  const used = db.prepare('SELECT COUNT(*) AS n FROM tag_definitions WHERE group_key = ?').get(key) as { n: number }
  if (used.n > 0) throw new TagSchemaError(`Group "${key}" is in use by ${used.n} tag(s); move them to another group first`)
  db.prepare('DELETE FROM tag_groups WHERE key = ?').run(key)
}

export function upsertTagVocabularyValue(db: Database.Database, vocabKey: string, value: string): void {
  seedTagSchema(db)
  const row = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tag_vocabularies WHERE vocab_key = ?').get(vocabKey) as { m: number }
  db.prepare(
    'INSERT INTO tag_vocabularies (vocab_key, value, sort_order) VALUES (?, ?, ?) ON CONFLICT(vocab_key, value) DO UPDATE SET sort_order = excluded.sort_order'
  ).run(vocabKey, value, row.m + 1)
}

export function deleteTagVocabularyValue(db: Database.Database, vocabKey: string, value: string): void {
  db.prepare('DELETE FROM tag_vocabularies WHERE vocab_key = ? AND value = ?').run(vocabKey, value)
}

export function getReadOnlyTagKeys(db: Database.Database): Set<string> {
  seedTagSchema(db)
  const rows = db.prepare('SELECT key FROM tag_definitions WHERE read_only = 1').all() as Array<{ key: string }>
  return new Set(rows.map(r => r.key))
}

/** The keys in a write request that would change a read-only tag. */
export function blockedReadOnlyKeys(db: Database.Database, keys: string[]): string[] {
  // Compare logical keys case-insensitively: "ACOUSTID_FINGERPRINT" or the
  // file name "encoded_by" must not get past a read-only "acoustid_fingerprint"
  // or "encoder".
  const readOnly = getReadOnlyTagKeys(db)
  return keys.filter(k => readOnly.has(logicalTagKey(k)))
}

export function getUnhealthyAlbums(db: Database.Database): UnhealthyAlbum[] {
  const rows = db.prepare(
    'SELECT * FROM v_albums_below_full_health'
  ).all() as UnhealthyAlbum[]
  return rows
}

// Translate lowercase vorbis comment keys (as stored in tags_json) to the
// logical keys used by the frontend TAGS schema (src/data/tags.js).

export function trackToApiRow(row: TrackRow): Record<string, unknown> {
  const rawTags = JSON.parse(row.tags_json || '{}')
  const extraTags: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawTags)) {
    extraTags[logicalTagKey(k)] = v
  }
  return {
    ...extraTags,
    id: row.id,
    path: row.path,
    fmt: row.format.toUpperCase(),
    dur: row.duration ?? '',
    file_size:      row.file_size ?? 0,
    file_birthtime: row.file_birthtime ?? null,
    scanned_at:     row.scanned_at,
    title:       row.title ?? '',
    artist:      row.artist ?? '',
    albumartist: row.albumartist ?? '',
    album:       row.album ?? '',
    tracknumber: row.tracknumber ?? '',
    discnumber:  row.discnumber ?? '',
    date:        row.date ?? '',
    genre:       row.genre ?? '',
    health:      row.health_score ?? null,
  }
}

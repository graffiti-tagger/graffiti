import Database from 'better-sqlite3'
import { logicalTagKey } from './tagKeys.js'
import { customName } from './drivers/standardTags.js'
import { alternateOf, defaultLabel, ID_HOLDS, tagStorage, type TagStorage } from './tagNames.js'
import { formatKeysOf, getMappingRows, keyTablesFromRows, mergedInto } from './tagMappings.js'
import { ensureEventTable } from './eventLog.js'
import { withProbe, type ProbeId, type ProbeRecord } from './pipeline/integrityChecks.js'
import { ALBUM_ARTIST_SQL, ALBUM_CHECK_COLUMNS, ALBUM_TITLE_SQL, albumCheckFailsSql, albumHealth, albumIdentity, albumCheckSql, albumGainOf, albumHasIssuesSql, healthIssues, issueLabel, storedTrackHealth, type HealthContext, type HealthPolicy, type IssueKind } from './pipeline/health.js'
import { duplicateKeys } from './pipeline/duplicates.js'
import { releaseFactsOf } from './pipeline/releaseTracks.js'
import { albumSqlContext, ensureHealthIgnores, followAlbumIgnores, loadHealthIgnores, moveTrackIgnores, trackIgnores } from './healthIgnores.js'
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
    // Library queries read the whole tracks table (40,000 tracks is about
    // 50 MB); the default 2 MB page cache re-reads it from disk each time.
    _db.pragma('cache_size = -65536')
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
      -- multi_json, standard_json and native_json are unused (always '{}'); kept to avoid a migration.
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

    -- Replaced by queries built from the health policy (see pipeline/health.ts)
    DROP VIEW IF EXISTS v_albums_below_full_health;
  `)
  // Additive migrations for existing databases
  ensureEventTable(db)
  ensureHealthIgnores(db)
  try { db.exec(`ALTER TABLE tracks ADD COLUMN file_birthtime INTEGER`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE tracks ADD COLUMN health_score INTEGER`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE tracks ADD COLUMN has_cover_art INTEGER`) } catch { /* already exists */ }
  // Picture types as a JSON list; NULL until the file is read again (see rowFacts)
  try { db.exec(`ALTER TABLE tracks ADD COLUMN picture_types TEXT`) } catch { /* already exists */ }
  // 1 when the track's folder holds a cover image (folderCoverRank in art.ts)
  try { db.exec(`ALTER TABLE tracks ADD COLUMN has_folder_cover INTEGER`) } catch { /* already exists */ }
  try {
    db.exec(`ALTER TABLE tracks ADD COLUMN album_gain TEXT`)
    fillAlbumGain(db)
  } catch { /* already exists */ }
  // Indexes supporting grid filter/sort and health rollups.
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tracks_health ON tracks (health_score)`) } catch { /* ignore */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks (genre COLLATE NOCASE)`) } catch { /* ignore */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tracks_date ON tracks (date)`) } catch { /* ignore */ }
  try { db.exec(`ALTER TABLE tracks ADD COLUMN grid_text TEXT`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE tracks ADD COLUMN grid_fold TEXT`) } catch { /* already exists */ }
  // Integrity probe results, a JSON object by probe (see pipeline/integrityChecks.ts)
  try { db.exec(`ALTER TABLE tracks ADD COLUMN integrity_json TEXT`) } catch { /* already exists */ }
  // When Graffiti first saw the track; never changed by writes or rescans
  try { db.exec(`ALTER TABLE tracks ADD COLUMN first_seen INTEGER`) } catch { /* already exists */ }
  fillFirstSeen(db)
  // Keys of the duplicate tracks check (pipeline/duplicates.ts)
  try {
    db.exec(`ALTER TABLE tracks ADD COLUMN dup_number_key TEXT`)
    db.exec(`ALTER TABLE tracks ADD COLUMN dup_name_key TEXT`)
    db.exec(`ALTER TABLE tracks ADD COLUMN dup_audio_key TEXT`)
  } catch { /* already exist */ }
  fillDuplicateKeys(db)
  // What a track says about its release, for the missing and surplus tracks checks (pipeline/releaseTracks.ts)
  try {
    db.exec(`ALTER TABLE tracks ADD COLUMN release_facts TEXT`)
    fillReleaseFacts(db)
  } catch { /* already exists */ }
  fillGridColumns(db)
  rereadTagsOnce(db)
}

// Raised each time the drivers start reading tags under different keys, or
// the scan starts storing more of what they read
const TAG_READ_VERSION = 4

/**
 * The drivers read each of Graffiti's keys from the name Picard uses
 * (MUSICBRAINZ_TRACKID in FLAC and OGG), and a tag under any other name as a
 * tag of its own ("name:musicbrainz_recordingid"). Version 3 adds every
 * other ID3 text frame ("name:tenc") and M4A atom ("name:soal"). Version 4
 * stores picture types, and the length of MP3, Ogg and M4A files. tags_json from earlier
 * scans may hold other keys, or lack those tags, so the next scan reads every
 * file again. Runs once per database for each TAG_READ_VERSION (user_version).
 */
export function rereadTagsOnce(db: Database.Database): void {
  if ((db.pragma('user_version', { simple: true }) as number) >= TAG_READ_VERSION) return
  db.transaction(() => {
    db.exec('UPDATE tracks SET file_mtime = NULL')
    db.pragma(`user_version = ${TAG_READ_VERSION}`)
  })()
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
  /** Embedded picture types, a JSON list; NULL: not read since the column was added. */
  picture_types?: string | null
  /** 1 when the track's folder holds a cover image (folderCoverRank in art.ts); see refreshFolderCovers. */
  has_folder_cover?: number | null
  /** Written by upsertTrack: the ReplayGain album gain as albumGainOf gives it. */
  album_gain?: string | null
  /** Written by upsertTrack for queryTracks; see gridColumns. */
  grid_text?: string | null
  grid_fold?: string | null
  /** Integrity probe results by probe, each with the size and mtime it was taken at. */
  integrity_json?: string | null
  /** Unix seconds when Graffiti first saw the track. Set on insert (now when not given), then never changed. */
  first_seen?: number | null
  /** Written by upsertTrack: the duplicate tracks check's keys (pipeline/duplicates.ts). */
  dup_number_key?: string | null
  dup_name_key?: string | null
  dup_audio_key?: string | null
  /** Written by upsertTrack: releaseFactsOf (pipeline/releaseTracks.ts). */
  release_facts?: string | null
}

/** Writes a track's row. integrity_json left out (or null) keeps the stored probe results. */
export function upsertTrack(
  db: Database.Database,
  track: Omit<TrackRow, 'id' | 'scanned_at' | 'grid_text' | 'grid_fold' | 'album_gain' | 'dup_number_key' | 'dup_name_key' | 'dup_audio_key' | 'release_facts'>
): void {
  // A write that renames the album takes its album ignores along
  const before = db.prepare('SELECT albumartist, artist, album FROM tracks WHERE path = ?').get(track.path) as Pick<TrackRow, 'albumartist' | 'artist' | 'album'> | undefined
  db.prepare(`
    INSERT INTO tracks
      (path, format, file_size, file_mtime, file_birthtime, title, artist, albumartist,
       album, tracknumber, discnumber, date, genre, duration, tags_json,
       health_score, has_cover_art, picture_types, has_folder_cover, album_gain, grid_text, grid_fold, integrity_json, first_seen,
       dup_number_key, dup_name_key, dup_audio_key, release_facts)
    VALUES
      (@path, @format, @file_size, @file_mtime, @file_birthtime, @title, @artist, @albumartist,
       @album, @tracknumber, @discnumber, @date, @genre, @duration, @tags_json,
       @health_score, @has_cover_art, @picture_types, @has_folder_cover, @album_gain, @grid_text, @grid_fold, @integrity_json,
       COALESCE(@first_seen, unixepoch()),
       @dup_number_key, @dup_name_key, @dup_audio_key, @release_facts)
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
      picture_types  = excluded.picture_types,
      has_folder_cover = excluded.has_folder_cover,
      album_gain     = excluded.album_gain,
      grid_text      = excluded.grid_text,
      grid_fold      = excluded.grid_fold,
      integrity_json = COALESCE(excluded.integrity_json, tracks.integrity_json),
      first_seen     = COALESCE(tracks.first_seen, excluded.first_seen),
      dup_number_key = excluded.dup_number_key,
      dup_name_key   = excluded.dup_name_key,
      dup_audio_key  = excluded.dup_audio_key,
      release_facts  = excluded.release_facts,
      scanned_at     = unixepoch()
  `).run({ picture_types: null, has_folder_cover: null, integrity_json: null, first_seen: null, ...track, album_gain: albumGainOfJson(track.tags_json), ...gridColumns(track), ...duplicateKeys(track), release_facts: releaseFactsOf(track) })
  listFileTags(db, track.tags_json)
  if (before) followAlbumIgnores(db, albumIdentity(before), albumIdentity(track))
}

// Keys that have a tag definition, per database, so a scan only writes new ones
const definedTagKeys = new WeakMap<Database.Database, Set<string>>()

/**
 * Adds a definition, in the Other group, for each tag in tags_json that has
 * none (custom tags, and tags under names that aren't where Graffiti keeps
 * its own fields), so every tag in the library is listed in Settings, the
 * editor's fields and the grid's columns, and can be set mandatory or
 * ignored. Existing definitions are left as they are.
 */
export function listFileTags(db: Database.Database, tagsJson: string): void {
  let tags: Record<string, unknown>
  try { tags = JSON.parse(tagsJson || '{}') } catch { return }
  let defined = definedTagKeys.get(db)
  if (!defined) {
    seedTagSchema(db)
    defined = new Set((db.prepare('SELECT key FROM tag_definitions').all() as Array<{ key: string }>).map(r => r.key))
    definedTagKeys.set(db, defined)
  }
  for (const fileKey of Object.keys(tags)) {
    const key = logicalTagKey(fileKey)
    if (!key || defined.has(key)) continue
    db.prepare(
      `INSERT OR IGNORE INTO tag_definitions (key, label, group_key, sort_order, placeholder, multi_json, standard_json, native_json, notes)
       VALUES (?, ?, 'other', ?, NULL, '{}', '{}', '{}', ?)`
    ).run(key, customName(key), nextTagSortOrder(db), 'Found in files under this name.')
    defined.add(key)
  }
}

export function getTrackByPath(db: Database.Database, filePath: string): TrackRow | undefined {
  return db.prepare('SELECT * FROM tracks WHERE path = ?').get(filePath) as TrackRow | undefined
}

// Album artist, album, track number ("3/11" reads as 3), then id
const LIBRARY_ORDER = `
  LOWER(COALESCE(albumartist, artist, '')),
  LOWER(COALESCE(album, '')),
  CAST(tracknumber AS INTEGER),
  id`

export function getAllTracks(db: Database.Database): TrackRow[] {
  return db.prepare(`SELECT * FROM tracks ORDER BY ${LIBRARY_ORDER}`).all() as TrackRow[]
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
  moveTrackIgnores(db, from, to)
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

export interface UnhealthyAlbum {
  albumartist: string
  album: string
  date: string | null
  genre: string | null
  health_score: number
  n_tracks: number
  /** Tracks with any embedded picture. */
  tracks_with_art: number
  /** Each check the album fails: tracks failing it (for album checks, all its tracks; for duplicates, the copies). Most first. */
  issues: Array<{ key: string; kind: IssueKind; label?: string; count: number }>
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
  notes?: string
  /** The name the tag has when the user hasn't renamed it. */
  defaultLabel?: string
  /** Where the tag is stored in each format (see tagNames.ts). */
  storage?: TagStorage[]
  /** For a MusicBrainz or AcoustID ID: what it holds, in MusicBrainz's terms. */
  holds?: string
  /** For a tag under another name: the standard field that name stands for. */
  alternateOf?: string
  /** Each format's name for the tag, for "Same tag as…" (see tagMappings.ts). */
  formatKeys?: ReturnType<typeof formatKeysOf>
  /** For a tag merged into another: that tag. */
  mergedInto?: string
  /** One of Graffiti's own tags (not found in files or added by the user). */
  builtIn?: boolean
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
  // Tags found in files that Graffiti has no definition for (see listFileTags)
  { key: 'other', label: 'Other', sortOrder: 9 },
]

// Display names come from DEFAULT_LABELS (tagNames.ts), or the user.
const DEFAULT_TAG_DEFS: Omit<TagDefinitionRecord, 'sortOrder' | 'label' | 'defaultLabel' | 'storage' | 'holds' | 'alternateOf' | 'formatKeys' | 'mergedInto' | 'builtIn'>[] = [
  { key: 'title', group: 'core', coreField: true, gridDefault: true, placeholder: '%title%' },
  { key: 'artist', group: 'core', coreField: true, gridDefault: true, placeholder: '%artist%' },
  { key: 'albumartist', group: 'core', coreField: true, gridDefault: true, placeholder: '%albumartist%', notes: 'Also written as ALBUM_ARTIST in some Vorbis tools.' },
  { key: 'album', group: 'core', coreField: true, gridDefault: true, placeholder: '%album%' },
  { key: 'tracknumber', group: 'core', coreField: true, gridDefault: true, placeholder: '%tracknumber%', notes: "May be stored as 'n' or 'n/total'. In MP4, trkn is a binary atom holding both values." },
  { key: 'tracktotal', group: 'core', gridDefault: false, placeholder: '%totaltracks%', notes: "In ID3 and MP4 this shares the same frame/atom as tracknumber. In Vorbis, stored separately or as 'n/total' in TRACKNUMBER." },
  { key: 'discnumber', group: 'core', coreField: true, gridDefault: true, placeholder: '%discnumber%' },
  { key: 'disctotal', group: 'core', gridDefault: false, placeholder: '%disctotal%', notes: 'Shares frame/atom with discnumber, same pattern as tracktotal.' },
  { key: 'date', group: 'core', coreField: true, gridDefault: true, placeholder: '%date%', notes: 'ID3v2.3 used TYER (year only) + TDAT; ID3v2.4 uses TDRC which supports full ISO 8601 dates. Vorbis DATE is the canonical field.' },
  { key: 'genre', group: 'core', coreField: true, gridDefault: true, placeholder: '%genre%', notes: 'ID3 TCON also has a numeric genre-code system inherited from ID3v1. MP4 has both gnre (numeric) and ©gen (text); prefer ©gen.' },
  { key: 'composer', group: 'people', placeholder: '%composer%' },
  { key: 'performer', group: 'people', placeholder: '%performer%' },
  { key: 'lyricist', group: 'people', placeholder: null },
  { key: 'conductor', group: 'people', placeholder: null },
  { key: 'remixedby', group: 'people', placeholder: null },
  { key: 'producer', group: 'people', placeholder: null },
  { key: 'engineer', group: 'people', placeholder: null },
  { key: 'mixer', group: 'people', placeholder: null },
  { key: 'comment', group: 'content', placeholder: '%comment%' },
  { key: 'lyrics', group: 'content', placeholder: null },
  { key: 'grouping', group: 'content', placeholder: null },
  { key: 'bpm', group: 'content', placeholder: '%bpm%' },
  { key: 'key', group: 'content', placeholder: '%key%', notes: 'Musical key, e.g. Am, C#m, or Camelot code 8A.' },
  { key: 'mood', group: 'content', placeholder: '%mood%' },
  { key: 'catalognumber', group: 'release', placeholder: '%catalognumber%' },
  { key: 'barcode', group: 'release', placeholder: '%barcode%' },
  { key: 'label', group: 'release', placeholder: '%label%' },
  { key: 'media', group: 'release', placeholder: '%media%' },
  { key: 'releasecountry', group: 'release', placeholder: null },
  { key: 'releasestatus', group: 'release', placeholder: null },
  { key: 'releasetype', group: 'release', placeholder: null },
  { key: 'isrc', group: 'release', placeholder: '%isrc%' },
  { key: 'copyright', group: 'release', placeholder: '%copyright%' },
  { key: 'originalalbum', group: 'release', placeholder: null },
  { key: 'originalartist', group: 'release', placeholder: null },
  { key: 'compilation', group: 'release', placeholder: null, notes: 'Boolean 0/1. ID3 TCMP is an iTunes extension; some tools use TXXX:COMPILATION instead.' },
  { key: 'rg_track_gain', group: 'replaygain', placeholder: null, notes: "Value in dB, e.g. '-7.23 dB'." },
  { key: 'rg_track_peak', group: 'replaygain', placeholder: null },
  { key: 'rg_album_gain', group: 'replaygain', placeholder: null },
  { key: 'rg_album_peak', group: 'replaygain', placeholder: null },
  { key: 'musicbrainz_recordingid', group: 'musicbrainz', placeholder: null },
  { key: 'musicbrainz_releaseid', group: 'musicbrainz', placeholder: null },
  { key: 'musicbrainz_artistid', group: 'musicbrainz', placeholder: null },
  { key: 'musicbrainz_albumartistid', group: 'musicbrainz', placeholder: null },
  { key: 'musicbrainz_releasegroupid', group: 'musicbrainz', placeholder: null },
  { key: 'musicbrainz_releasetrackid', group: 'musicbrainz', placeholder: null, notes: 'The release-specific track ID, distinct from the recording ID. Picard calls it the Track Id, and writes the recording ID as MUSICBRAINZ_TRACKID.' },
  { key: 'acoustid_id', group: 'acoustid', placeholder: null },
  { key: 'acoustid_fingerprint', group: 'acoustid', placeholder: null, readOnly: true, notes: 'Computed by fpcalc; very long string. Usually not displayed directly.' },
  { key: 'encoder', group: 'technical', placeholder: null, readOnly: true },
]

// Default labels of earlier versions. Before user labels were kept apart
// from the default (user_label), a built-in tag with one of these, its
// current default, or its key in upper case (listed in Other) had not been
// renamed by the user.
const PREVIOUS_DEFAULT_LABELS: Record<string, string> = {
  tracknumber: 'Track #',
  tracktotal: 'Total Tracks',
  discnumber: 'Disc #',
  disctotal: 'Total Discs',
  remixedby: 'Remixed By',
  key: 'Initial Key',
  catalognumber: 'Catalog #',
  rg_track_gain: 'RG Track Gain',
  rg_track_peak: 'RG Track Peak',
  rg_album_gain: 'RG Album Gain',
  rg_album_peak: 'RG Album Peak',
  musicbrainz_recordingid: 'MB Recording ID',
  musicbrainz_releaseid: 'MB Release ID',
  musicbrainz_artistid: 'MB Artist ID',
  musicbrainz_releasegroupid: 'MB Release Group ID',
  musicbrainz_releasetrackid: 'MB Release Track ID',
  acoustid_id: 'AcoustID',
}

// Databases whose tag_definitions have the user_label column
const userLabelsReady = new WeakSet<Database.Database>()

/**
 * Adds user_label, the name the user gave a tag (NULL: the default name,
 * see defaultLabel). Labels saved before it are moved there when they are
 * not a default name, so names the user chose survive the new defaults.
 */
function ensureUserLabels(db: Database.Database): void {
  if (userLabelsReady.has(db)) return
  const columns = db.prepare('PRAGMA table_info(tag_definitions)').all() as Array<{ name: string }>
  if (!columns.some(c => c.name === 'user_label')) {
    db.transaction(() => {
      db.exec('ALTER TABLE tag_definitions ADD COLUMN user_label TEXT')
      const setUserLabel = db.prepare('UPDATE tag_definitions SET user_label = label WHERE key = ?')
      for (const { key, label } of db.prepare('SELECT key, label FROM tag_definitions').all() as Array<{ key: string; label: string }>) {
        const isDefault = label === defaultLabel(key) || label === PREVIOUS_DEFAULT_LABELS[key] || label === customName(key)
        if (!isDefault) setUserLabel.run(key)
      }
    })()
  }
  userLabelsReady.add(db)
}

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
  // The release track ID was defined as musicbrainz_trackid, which is
  // Picard's name for the recording ID
  db.prepare(
    "UPDATE OR IGNORE tag_definitions SET key = 'musicbrainz_releasetrackid', label = CASE WHEN label = 'MB Track ID' THEN 'MB Release Track ID' ELSE label END WHERE key = 'musicbrainz_trackid'"
  ).run()
  db.prepare("DELETE FROM tag_definitions WHERE key = 'musicbrainz_trackid'").run()
  const insertGroup = db.prepare(
    'INSERT OR IGNORE INTO tag_groups (key, label, sort_order) VALUES (?, ?, ?)'
  )
  for (const g of DEFAULT_TAG_GROUPS) {
    insertGroup.run(g.key, g.label, g.sortOrder)
  }
  ensureUserLabels(db)
  // A standard tag found in files before it had a built-in definition was
  // listed in Other (see listFileTags)
  const adoptFromOther = db.prepare("UPDATE tag_definitions SET group_key = ?, notes = ? WHERE key = ? AND group_key = 'other'")
  for (const t of DEFAULT_TAG_DEFS) adoptFromOther.run(t.group, t.notes ?? null, t.key)
  const insertTag = db.prepare(
    "INSERT OR IGNORE INTO tag_definitions (key, label, group_key, sort_order, core_field, grid_default, read_only, placeholder, multi_json, standard_json, native_json, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', '{}', ?)"
  )
  DEFAULT_TAG_DEFS.forEach((t, idx) => {
    insertTag.run(
      t.key,
      defaultLabel(t.key),
      t.group,
      idx + 1,
      t.coreField ? 1 : 0,
      t.gridDefault ? 1 : 0,
      t.readOnly ? 1 : 0,
      t.placeholder ?? null,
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
      'SELECT key, user_label AS userLabel, group_key AS groupKey, sort_order AS sortOrder, core_field AS coreField, grid_default AS gridDefault, read_only AS readOnly, placeholder, notes FROM tag_definitions ORDER BY sort_order ASC, key ASC'
    )
    .all() as Array<{
    key: string
    userLabel: string | null
    groupKey: string
    sortOrder: number
    coreField: number
    gridDefault: number
    readOnly: number
    placeholder: string | null
    notes: string | null
  }>
  const vocabRows = db
    .prepare('SELECT vocab_key AS vocabKey, value FROM tag_vocabularies ORDER BY vocab_key ASC, sort_order ASC, value ASC')
    .all() as Array<{ vocabKey: string; value: string }>
  const mappings = getMappingRows(db)
  const tables = keyTablesFromRows(mappings)
  const merged = mergedInto(mappings)
  const tags: TagDefinitionRecord[] = tagRows.map(r => ({
    key: r.key,
    label: r.userLabel ?? defaultLabel(r.key),
    defaultLabel: defaultLabel(r.key),
    group: r.groupKey,
    sortOrder: r.sortOrder,
    ...(r.coreField ? { coreField: true } : {}),
    ...(r.gridDefault ? { gridDefault: true } : {}),
    ...(r.readOnly ? { readOnly: true } : {}),
    placeholder: r.placeholder,
    ...(r.notes ? { notes: r.notes } : {}),
    storage: tagStorage(r.key, tables),
    ...(ID_HOLDS[r.key] ? { holds: ID_HOLDS[r.key] } : {}),
    ...(alternateOf(r.key, tables) ? { alternateOf: alternateOf(r.key, tables) } : {}),
    formatKeys: formatKeysOf(r.key, tables, mappings),
    ...(merged.has(r.key) ? { mergedInto: merged.get(r.key) } : {}),
    ...(DEFAULT_TAG_DEFS.some(t => t.key === r.key) ? { builtIn: true } : {}),
  }))
  const vocabularies: Record<string, string[]> = {}
  for (const v of vocabRows) {
    ;(vocabularies[v.vocabKey] ??= []).push(v.value)
  }
  return { tags, groups: groupRows, vocabularies }
}

export interface TagDefinitionInput {
  key: string
  /** The user's name for the tag; null or '' for the default name; left out: unchanged. */
  label?: string | null
  group: string
  sortOrder?: number
  coreField?: boolean
  gridDefault?: boolean
  readOnly?: boolean
  placeholder?: string | null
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
  seedTagSchema(db)
  const existing = getTagSchema(db).tags.find(t => t.key === input.key)
  // A tag found in files keeps the name it has there ("name:tenc")
  if (!existing && !TAG_KEY_PATTERN.test(input.key)) {
    throw new TagSchemaError('Tag key must start with a letter and use only a-z, 0-9 and _')
  }
  const builtIn = DEFAULT_TAG_DEFS.find(t => t.key === input.key)
  const newLabel = input.label?.trim()
  const userLabel = input.label === undefined
    ? (existing && existing.label !== existing.defaultLabel ? existing.label : null)
    : (newLabel && newLabel !== defaultLabel(input.key) ? newLabel : null)
  const tag = {
    key: input.key,
    label: defaultLabel(input.key),
    userLabel,
    group: input.group,
    sortOrder: input.sortOrder ?? existing?.sortOrder,
    coreField: input.coreField ?? existing?.coreField ?? false,
    gridDefault: input.gridDefault ?? existing?.gridDefault ?? false,
    readOnly: !!builtIn?.readOnly || (input.readOnly ?? existing?.readOnly ?? false),
    placeholder: input.placeholder ?? existing?.placeholder ?? null,
    notes: input.notes ?? existing?.notes,
  }
  db.prepare(
    `INSERT INTO tag_definitions (key, label, user_label, group_key, sort_order, core_field, grid_default, read_only, placeholder, multi_json, standard_json, native_json, notes)
     VALUES (@key, @label, @userLabel, @group, @sortOrder, @coreField, @gridDefault, @readOnly, @placeholder, '{}', '{}', '{}', @notes)
     ON CONFLICT(key) DO UPDATE SET
       label = excluded.label, user_label = excluded.user_label, group_key = excluded.group_key, sort_order = excluded.sort_order,
       core_field = excluded.core_field, grid_default = excluded.grid_default, read_only = excluded.read_only,
       placeholder = excluded.placeholder, notes = excluded.notes`
  ).run({
    key: tag.key,
    label: tag.label,
    userLabel: tag.userLabel,
    group: tag.group,
    sortOrder: tag.sortOrder ?? nextTagSortOrder(db),
    coreField: tag.coreField ? 1 : 0,
    gridDefault: tag.gridDefault ? 1 : 0,
    readOnly: tag.readOnly ? 1 : 0,
    placeholder: tag.placeholder ?? null,
    notes: tag.notes ?? null,
  })
}

export function deleteTagDefinition(db: Database.Database, key: string): void {
  // Built-ins are re-seeded on every schema read, so deleting one can't work.
  if (DEFAULT_TAG_DEFS.some(t => t.key === key)) throw new TagSchemaError(`"${key}" is a built-in tag and can't be deleted`)
  // Its names per format would go on deciding how files are read
  if (getMappingRows(db).some(r => r.key === key || r.mergedFrom === key)) {
    throw new TagSchemaError(`"${key}" has its own names in files (Same tag as…); reset them or unmerge it first`)
  }
  db.prepare('DELETE FROM tag_definitions WHERE key = ?').run(key)
  definedTagKeys.delete(db)
}

export function upsertTagVocabularyValue(db: Database.Database, vocabKey: string, value: string): void {
  seedTagSchema(db)
  const row = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tag_vocabularies WHERE vocab_key = ?').get(vocabKey) as { m: number }
  db.prepare(
    'INSERT INTO tag_vocabularies (vocab_key, value, sort_order) VALUES (?, ?, ?) ON CONFLICT(vocab_key, value) DO UPDATE SET sort_order = excluded.sort_order'
  ).run(vocabKey, value, row.m + 1)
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

/**
 * Every track of the albums of these tracks, one list per album, albums as
 * Health groups them (albumIdentity: album artist, else artist, and album;
 * not by folder or release ID).
 */
export function healthAlbumRows(db: Database.Database, paths: string[]): TrackRow[][] {
  const seeds = db.prepare('SELECT * FROM tracks WHERE path IN (SELECT value FROM json_each(?))').all(JSON.stringify(paths)) as TrackRow[]
  const albums = new Map<string, TrackRow>()
  for (const row of seeds) albums.set(albumIdentity(row), row)
  const of = db.prepare(`SELECT * FROM tracks WHERE ${ALBUM_ARTIST_SQL} = ? AND ${ALBUM_TITLE_SQL} = ? ORDER BY path`)
  return [...albums.values()].map(row => of.all(row.albumartist ?? row.artist ?? 'Unknown Artist', row.album ?? 'Unknown Album') as TrackRow[])
}

// Albums with issues under the health policy, grouped as albumIdentity groups
// them. With withIgnored, also the albums with an ignore on them or on one of
// their tracks, so ignored issues can be shown.
function unhealthyAlbumsSql(ctx: HealthContext, withIgnored = false): string {
  const ignored = withIgnored
    ? ` OR ${ALBUM_ARTIST_SQL} || char(0) || ${ALBUM_TITLE_SQL} IN (SELECT target FROM health_ignores WHERE scope = 'album')
      OR MAX(path IN (SELECT target FROM health_ignores WHERE scope = 'track'))`
    : ''
  return `
    SELECT
      ${ALBUM_ARTIST_SQL} AS albumartist,
      ${ALBUM_TITLE_SQL} AS album,
      MIN(date) AS date,
      MIN(genre) AS genre,
      MIN(health_score) AS health_score,
      COUNT(*) AS n_tracks,
      SUM(CASE WHEN has_cover_art = 1 THEN 1 ELSE 0 END) AS tracks_with_art,
      ${albumCheckSql(ctx).map((c, i) => `${c.sql} AS album_check_${i}`).join(',\n      ') || '0 AS album_check_none'}
    FROM tracks
    GROUP BY ${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL}
    HAVING ${albumHasIssuesSql(ctx)}${ignored}`
}

/**
 * Albums with issues, lowest health first, with a count per failing check.
 * Ignored issues are not counted; with withIgnored, albums whose issues are
 * all ignored are listed too.
 */
export function getUnhealthyAlbums(db: Database.Database, policy: HealthPolicy, withIgnored = false): UnhealthyAlbum[] {
  const ctx = albumSqlContext(db, policy)
  const ignores = loadHealthIgnores(db)
  const albumChecks = albumCheckSql(ctx).map(c => c.id)
  const albums = db.prepare(`${unhealthyAlbumsSql(ctx, withIgnored)} ORDER BY health_score ASC`).all() as Array<Omit<UnhealthyAlbum, 'issues'> & Record<string, unknown>>
  const tracks = db.prepare(`
    SELECT t.*, ${ALBUM_ARTIST_SQL} AS group_artist, ${ALBUM_TITLE_SQL} AS group_album FROM tracks AS t
    WHERE (${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL}) IN (SELECT albumartist, album FROM (${unhealthyAlbumsSql(ctx, withIgnored)}))
  `).all() as Array<TrackRow & { group_artist: string; group_album: string }>
  const counts = new Map<string, Map<string, { kind: IssueKind; count: number }>>()
  const keyOf = (artist: string, album: string) => `${artist}\u0000${album}`
  for (const t of tracks) {
    const k = keyOf(t.group_artist, t.group_album)
    if (!counts.has(k)) counts.set(k, new Map())
    const album = counts.get(k)!
    for (const issue of storedTrackHealth(t, policy, ignores.tracks.get(t.path)).issues) {
      const c = album.get(issue.key) ?? { kind: issue.kind, count: 0 }
      c.count++
      album.set(issue.key, c)
    }
  }
  const tracksOf = new Map<string, Array<TrackRow & { group_artist: string; group_album: string }>>()
  for (const t of tracks) {
    const k = keyOf(t.group_artist, t.group_album)
    tracksOf.set(k, [...(tracksOf.get(k) ?? []), t])
  }
  return albums.map(row => {
    const a = Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('album_check_'))) as Omit<UnhealthyAlbum, 'issues'>
    const byCheck = counts.get(keyOf(a.albumartist, a.album)) ?? new Map()
    // Album checks count the tracks they concern (duplicates: the copies;
    // surplus: the extra files), else the whole album
    const failing = albumChecks.filter((_, i) => row[`album_check_${i}`])
    if (failing.length) {
      const albumTracks = tracksOf.get(keyOf(a.albumartist, a.album)) ?? []
      const found = albumHealth(albumTracks, policy, ignores.albums.get(keyOf(a.albumartist, a.album)), ignores.tracks).issues
      for (const id of failing) byCheck.set(id, { kind: id, count: found.find(x => x.key === id)?.tracks ?? a.n_tracks })
    }
    const issues = [...byCheck].map(([key, c]) => ({ key, kind: c.kind, ...issueLabel({ kind: c.kind, key }), count: c.count })).sort((x, y) => y.count - x.count)
    return { ...a, issues }
  })
}

// Translate the driver keys stored in tags_json (replaygain_track_gain...) to
// the logical keys used by the frontend TAGS schema (src/data/tags.js).
// When several file keys read as one logical key, the last one wins.
function logicalTags(rawTags: Record<string, unknown>): Record<string, unknown> {
  const extraTags: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawTags)) {
    extraTags[logicalTagKey(k)] = v
  }
  return extraTags
}

export function trackToApiRow(row: TrackRow): Record<string, unknown> {
  return {
    ...logicalTags(JSON.parse(row.tags_json || '{}')),
    id: row.id,
    path: row.path,
    fmt: row.format.toUpperCase(),
    dur: row.duration ?? '',
    file_size:      row.file_size ?? 0,
    file_birthtime: row.file_birthtime ?? null,
    scanned_at:     row.scanned_at,
    first_seen:     row.first_seen ?? null,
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

// --- Library grid queries (GET /api/library/tracks) ---
//
// The grid filters, sorts and pages on the keys of trackToApiRow, compared as
// text. Filtering, counting and paging run in SQL. Sorting compares values as
// String.localeCompare does, which SQLite has no collation for, so SQL returns
// only the id and sort value of each matching track, they are sorted here, and
// the page's rows are then read by id.
//
// Two columns, written by upsertTrack, let SQL read a tag the way
// trackToApiRow does without parsing tags_json in JavaScript:
// - grid_text: a tag's text under its logical key, where `tags_json ->> key`
//   would not give it (a tag under another file key such as
//   replaygain_track_gain, a list, a file key that reads as another key).
// - grid_fold: a value's folded text (foldText), where it differs from
//   SQLite's lower(), which only lower-cases ASCII.

/**
 * Lower case with accents removed, as Library search compares text
 * (searchTree in libraryTree.ts).
 */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

/** A value as the grid shows and compares it. */
export function gridText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}

const asciiLower = (text: string) => text.replace(/[A-Z]+/g, c => c.toLowerCase())

// trackToApiRow's own keys, as SQL text expressions. A tag under one of these
// keys is never shown, so it is never looked up.
const COLUMN_TEXT: Record<string, string> = {
  id: 'CAST(id AS TEXT)',
  path: 'path',
  fmt: 'upper(format)',
  dur: "COALESCE(duration, '')",
  file_size: 'CAST(COALESCE(file_size, 0) AS TEXT)',
  file_birthtime: "COALESCE(CAST(file_birthtime AS TEXT), '')",
  scanned_at: "COALESCE(CAST(scanned_at AS TEXT), '')",
  title: "COALESCE(title, '')",
  artist: "COALESCE(artist, '')",
  albumartist: "COALESCE(albumartist, '')",
  album: "COALESCE(album, '')",
  tracknumber: "COALESCE(tracknumber, '')",
  discnumber: "COALESCE(discnumber, '')",
  date: "COALESCE(date, '')",
  genre: "COALESCE(genre, '')",
  health: "COALESCE(CAST(health_score AS TEXT), '')",
}
const isColumn = (key: string) => Object.hasOwn(COLUMN_TEXT, key)

type GridSource = Pick<TrackRow, 'tags_json' | 'duration' | 'title' | 'artist' | 'albumartist' | 'album' | 'tracknumber' | 'discnumber' | 'date' | 'genre'>

/** grid_text and grid_fold for a track. */
export function gridColumns(track: GridSource): { grid_text: string; grid_fold: string } {
  const raw: Record<string, unknown> = JSON.parse(track.tags_json || '{}')
  const text: Record<string, string> = {}
  const fold: Record<string, string> = {}
  // A file key that reads as another key is not a key of its own
  for (const k of Object.keys(raw)) {
    if (!isColumn(k) && logicalTagKey(k) !== k) text[k] = ''
  }
  const addFold = (key: string, value: string) => {
    const folded = foldText(value)
    if (folded !== asciiLower(value)) fold[key] = folded
  }
  for (const [key, value] of Object.entries(logicalTags(raw))) {
    if (isColumn(key)) continue
    const shown = gridText(value)
    if (raw[key] !== shown) text[key] = shown
    else delete text[key]
    addFold(key, shown)
  }
  for (const key of ['title', 'artist', 'albumartist', 'album', 'tracknumber', 'discnumber', 'date', 'genre'] as const) {
    addFold(key, track[key] ?? '')
  }
  addFold('dur', track.duration ?? '')
  return { grid_text: JSON.stringify(text), grid_fold: JSON.stringify(fold) }
}

/** The album gain column for a track's tags_json. */
export function albumGainOfJson(tagsJson: string | null): string | null {
  try { return albumGainOf(JSON.parse(tagsJson || '{}')) } catch { return null }
}

/** Writes album_gain for tracks indexed before it existed. */
function fillAlbumGain(db: Database.Database): void {
  const rows = db.prepare('SELECT id, tags_json FROM tracks').all() as Array<{ id: number; tags_json: string }>
  const update = db.prepare('UPDATE tracks SET album_gain = ? WHERE id = ?')
  db.transaction(() => { for (const row of rows) update.run(albumGainOfJson(row.tags_json), row.id) })()
}

/**
 * Fills first_seen for tracks indexed before it existed, from the earliest
 * time known for each: its birth time, its last scan, or the first event
 * logged about its path (a promote, a tag write). Never the modified time.
 */
function fillFirstSeen(db: Database.Database): void {
  if (!db.prepare('SELECT 1 FROM tracks WHERE first_seen IS NULL LIMIT 1').get()) return
  db.transaction(() => {
    // The first event per path, looked up by key (the events table has no path index)
    db.exec(`
      DROP TABLE IF EXISTS temp.first_events;
      CREATE TEMP TABLE first_events (path TEXT PRIMARY KEY, ts INTEGER);
      INSERT INTO first_events SELECT path, MIN(ts) / 1000 FROM events WHERE path IS NOT NULL GROUP BY path;
      UPDATE tracks SET first_seen = MIN(
        COALESCE(NULLIF(file_birthtime, 0), scanned_at, unixepoch()),
        COALESCE(scanned_at, unixepoch()),
        COALESCE((SELECT ts FROM first_events WHERE first_events.path = tracks.path), unixepoch())
      )
      WHERE first_seen IS NULL;
      DROP TABLE temp.first_events;`)
  })()
}

/** Writes the duplicate keys for tracks indexed before they existed. */
function fillDuplicateKeys(db: Database.Database): void {
  const rows = db.prepare('SELECT id, path, title, tracknumber, discnumber, tags_json FROM tracks WHERE dup_name_key IS NULL').all() as TrackRow[]
  if (rows.length === 0) return
  const update = db.prepare('UPDATE tracks SET dup_number_key = @dup_number_key, dup_name_key = @dup_name_key, dup_audio_key = @dup_audio_key WHERE id = @id')
  db.transaction(() => { for (const row of rows) update.run({ id: row.id, ...duplicateKeys(row) }) })()
}

/** Writes release_facts for tracks indexed before it existed. */
function fillReleaseFacts(db: Database.Database): void {
  const rows = db.prepare('SELECT id, tracknumber, discnumber, tags_json FROM tracks').all() as TrackRow[]
  const update = db.prepare('UPDATE tracks SET release_facts = ? WHERE id = ?')
  db.transaction(() => { for (const row of rows) update.run(releaseFactsOf(row), row.id) })()
}

/** Writes grid_text and grid_fold for tracks indexed before they existed. */
function fillGridColumns(db: Database.Database): void {
  const rows = db.prepare('SELECT * FROM tracks WHERE grid_text IS NULL').all() as TrackRow[]
  if (rows.length === 0) return
  const update = db.prepare('UPDATE tracks SET grid_text = @grid_text, grid_fold = @grid_fold WHERE id = @id')
  db.transaction(() => {
    for (const row of rows) {
      let columns
      try { columns = gridColumns(row) } catch { columns = { grid_text: '{}', grid_fold: '{}' } }
      update.run({ id: row.id, ...columns })
    }
  })()
}

/**
 * One Grid filter. contains and startsWith ignore case and accents, as
 * filters do; is and isNot compare the whole value exactly, so a value that
 * differs only in case (a typo) is told apart. differs keeps the tracks of
 * every album folder whose tracks don't all have the same value. unhealthy
 * (no key) keeps the tracks the Health page counts as not passing: some
 * mandatory check fails on the track or its album.
 */
export type ConditionOp = 'contains' | 'is' | 'isNot' | 'startsWith' | 'empty' | 'notEmpty' | 'differs' | 'unhealthy'
export const CONDITION_OPS: readonly ConditionOp[] = ['contains', 'is', 'isNot', 'startsWith', 'empty', 'notEmpty', 'differs', 'unhealthy']

export interface TrackCondition {
  key: string
  op: ConditionOp
  value?: string
}

export interface TrackQuery {
  /** Grid filters; all must match. */
  conditions?: TrackCondition[]
  /** The health policy, for the unhealthy condition's album checks. */
  policy?: HealthPolicy
  /** Text any tag value, the path or the format must contain, ignoring case and accents. */
  search?: string
  /** Keys whose text must contain the given text, ignoring case and accents. */
  filters?: Record<string, string>
  /** Keys whose text must equal the given text exactly (e.g. one album's tracks). */
  exact?: Record<string, string>
  /** Keys whose text must be blank. */
  emptyOnly?: string[]
  sortKey?: string
  sortDir?: 'asc' | 'desc'
  /** Page size; null or left out for every matching track. */
  limit?: number | null
  offset?: number
}

export interface TrackQueryResult {
  rows: Record<string, unknown>[]
  total: number
}

// Keys sorted by their number rather than as text.
const NUMERIC_KEYS = new Set(['tracknumber', 'discnumber', 'bpm', 'health', 'dur', 'date'])

// String.prototype.trim's whitespace, for SQLite's trim()
const JS_WHITESPACE = '\t\n\v\f\r                  　﻿'

// The first number in a value, e.g. "3/11" -> 3, "-7.23 dB" -> -7.23.
function firstNumber(text: string): number {
  const m = text.match(/-?\d+(?:\.\d+)?/)
  return m ? parseFloat(m[0]) : NaN
}

// "m:ss" (or "h:mm:ss") duration to seconds, e.g. "3:07" -> 187. NaN otherwise.
function durationSeconds(text: string): number {
  const parts = text.trim().split(':')
  if (parts.length < 2 || parts.length > 3) return NaN
  if (!parts.every(p => /^\d+$/.test(p))) return NaN
  const nums = parts.map(Number)
  return nums.length === 2 ? nums[0] * 60 + nums[1] : nums[0] * 3600 + nums[1] * 60 + nums[2]
}

// Databases with gt_fold() defined
const foldReady = new WeakSet<Database.Database>()

// The folder a track's file is in: what "within album" means for differs.
const FOLDER_SQL = "rtrim(path, replace(replace(path, '/', ''), '\\', ''))"
// Core values search reads from their columns; every other tag from tags_json.
const SEARCH_COLUMNS = ['title', 'artist', 'albumartist', 'album', 'tracknumber', 'discnumber', 'date', 'genre']
// Tag values search skips: long machine data nobody searches for.
const UNSEARCHED_TAGS = ['acoustid_fingerprint']

function ensureFold(db: Database.Database): void {
  if (foldReady.has(db)) return
  db.function('gt_fold', { deterministic: true }, (v: unknown) => typeof v === 'string' ? foldText(v) : v)
  foldReady.add(db)
}

/** SQL text expressions for the grid's keys, collecting their parameters in order. */
function sqlBuilder() {
  const params: unknown[] = []
  const param = (value: unknown) => { params.push(value); return '?' }
  // A key of a JSON object column; ->> can't take every key as a label
  const jsonKey = (column: string, key: string) => key !== '' && !key.startsWith('$') && !key.includes('"')
    ? `(${column} ->> ${param(key)})`
    : `(SELECT value FROM json_each(${column}) WHERE key = ${param(key)})`
  const textOf = (key: string) => isColumn(key)
    ? COLUMN_TEXT[key]
    : `COALESCE(${jsonKey('grid_text', key)}, ${jsonKey('tags_json', key)}, '')`
  const foldedOf = (key: string) => key === 'path'
    ? 'gt_fold(path)'
    : `COALESCE(${jsonKey('grid_fold', key)}, lower(${textOf(key)}))`
  const blank = (key: string) => `trim(${textOf(key)}, ${param(JS_WHITESPACE)}) = ''`
  return { params, param, textOf, foldedOf, blank }
}

type SqlBuilder = ReturnType<typeof sqlBuilder>

/** The SQL for one condition, or null when it keeps every track (a blank needle). */
function conditionSql(b: SqlBuilder, c: TrackCondition, ctx?: HealthContext): string | null {
  const value = c.value ?? ''
  switch (c.op) {
    case 'contains':
    case 'startsWith': {
      const needle = foldText(value).trim()
      if (!needle) return null
      return c.op === 'contains'
        ? `instr(${b.foldedOf(c.key)}, ${b.param(needle)}) > 0`
        : `substr(${b.foldedOf(c.key)}, 1, ${[...needle].length}) = ${b.param(needle)}`
    }
    case 'is': return `${b.textOf(c.key)} = ${b.param(value)}`
    case 'isNot': return `${b.textOf(c.key)} <> ${b.param(value)}`
    case 'empty': return b.blank(c.key)
    case 'notEmpty': return `NOT (${b.blank(c.key)})`
    case 'differs':
      return `${FOLDER_SQL} IN (SELECT ${FOLDER_SQL} FROM tracks GROUP BY 1 HAVING COUNT(DISTINCT ${b.textOf(c.key)}) > 1)`
    case 'unhealthy': {
      // What Health counts as not passing (getHealthSummary): a checked track
      // below full health, or in an album whose album checks fail
      const albumFails = ctx
        ? ` OR (${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL}) IN (SELECT ${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL} FROM tracks GROUP BY 1, 2 HAVING ${albumCheckFailsSql(ctx)})`
        : ''
      return `(health_score IS NOT NULL AND (health_score < 100${albumFails}))`
    }
  }
}

function searchSql(b: SqlBuilder, text: string): string | null {
  const needle = foldText(text).trim()
  if (!needle) return null
  const n = () => b.param(needle)
  const columns = [...SEARCH_COLUMNS.map(k => `instr(${b.foldedOf(k)}, ${n()}) > 0`), `instr(gt_fold(path), ${n()}) > 0`, `instr(lower(format), ${n()}) > 0`]
  const skip = UNSEARCHED_TAGS.map(k => b.param(k)).join(', ')
  const tags = `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE key NOT IN (${skip}) AND instr(gt_fold(CAST(value AS TEXT)), ${n()}) > 0)`
  return `(${[...columns, tags].join(' OR ')})`
}

/** Matching tracks, sorted and paged, as trackToApiRow rows, and how many match. */
export function queryTracks(db: Database.Database, query: TrackQuery): TrackQueryResult {
  ensureFold(db)
  const b = sqlBuilder()
  const { params, param, textOf, foldedOf } = b

  const where: string[] = []
  const ctx = query.policy ? albumSqlContext(db, query.policy) : undefined
  for (const c of query.conditions ?? []) {
    const sql = conditionSql(b, c, ctx)
    if (sql) where.push(sql)
  }
  if (query.search) {
    const sql = searchSql(b, query.search)
    if (sql) where.push(sql)
  }
  for (const [key, expr] of Object.entries(query.filters ?? {})) {
    const needle = foldText(expr).trim()
    if (needle) where.push(`instr(${foldedOf(key)}, ${param(needle)}) > 0`)
  }
  for (const [key, want] of Object.entries(query.exact ?? {})) {
    where.push(`${textOf(key)} = ${param(want)}`)
  }
  for (const key of query.emptyOnly ?? []) {
    where.push(b.blank(key))
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const whereParams = [...params]

  const limit = query.limit ?? null
  const offset = Math.max(0, query.offset ?? 0)
  const sortKey = query.sortKey

  if (!sortKey) {
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM tracks ${whereSql}`).get(...whereParams) as { n: number }).n
    const page = limit === null ? '' : `LIMIT ${Math.max(0, limit)} OFFSET ${offset}`
    const rows = db.prepare(`SELECT * FROM tracks ${whereSql} ORDER BY ${LIBRARY_ORDER} ${page}`).all(...whereParams) as TrackRow[]
    return { rows: rows.map(trackToApiRow), total }
  }

  // The sort value of each match. Numeric keys start from the library order:
  // their comparison mixes numbers and text, so with some values the result
  // depends on the order sorted from.
  params.length = 0
  const numeric = NUMERIC_KEYS.has(sortKey)
  const keys = db.prepare(`SELECT id, ${textOf(sortKey)} AS v FROM tracks ${whereSql} ${numeric ? `ORDER BY ${LIBRARY_ORDER}` : ''}`)
    .all(...params, ...whereParams) as Array<{ id: number; v: string }>
  const sortable = keys.map(k => ({
    id: k.id,
    text: k.v,
    num: numeric ? firstNumber(k.v) : NaN,
    secs: sortKey === 'dur' ? durationSeconds(k.v) : NaN,
  }))
  type Sortable = typeof sortable[number]
  const compare = (a: Sortable, b: Sortable): number => {
    if (numeric) {
      // Durations are "m:ss"; compare by total seconds so "10:00" > "3:00".
      if (!Number.isNaN(a.secs) && !Number.isNaN(b.secs)) return a.secs - b.secs
      if (!Number.isNaN(a.num) && !Number.isNaN(b.num)) return a.num - b.num
    }
    return a.text.localeCompare(b.text)
  }
  const dir = query.sortDir === 'desc' ? -1 : 1
  // Ties fall back to the id so page boundaries are stable between requests.
  sortable.sort((a, b) => dir * compare(a, b) || a.id - b.id)

  const ids = (limit === null ? sortable : sortable.slice(offset, offset + Math.max(0, limit))).map(s => s.id)
  const byId = new Map((db.prepare('SELECT * FROM tracks WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as TrackRow[]).map(r => [r.id, r]))
  return { rows: ids.map(id => trackToApiRow(byId.get(id)!)), total: keys.length }
}

export interface ValuesQuery {
  key: string
  /** Text the values must contain, ignoring case and accents. */
  q?: string
  limit?: number
}

/**
 * The values a tag has in the library and how many tracks have each, most
 * used first. Blank values are left out. For the Grid's filter panel and
 * cell suggestions.
 */
export function libraryValues(db: Database.Database, query: ValuesQuery): Array<{ value: string; count: number }> {
  ensureFold(db)
  const b = sqlBuilder()
  // Parameters are collected in the order they appear in the SQL
  const value = b.textOf(query.key)
  const where = [`NOT (${b.blank(query.key)})`]
  const needle = foldText(query.q ?? '').trim()
  if (needle) where.push(`instr(${b.foldedOf(query.key)}, ${b.param(needle)}) > 0`)
  const limit = Math.max(0, Math.min(query.limit ?? 20, 200))
  return db.prepare(`SELECT ${value} AS value, COUNT(*) AS count FROM tracks WHERE ${where.join(' AND ')}
    GROUP BY 1 ORDER BY count DESC, value LIMIT ${limit}`).all(...b.params) as Array<{ value: string; count: number }>
}

// --- Track aggregates (Dashboard, unhealthy albums, batch refetch resume) ---
//
// The Dashboard used to download every track and add them up in the browser.
// These give it the same numbers from SQL. Albums and artists are grouped as
// it grouped them: by album artist, else artist (blank counts as missing),
// and album.

export interface LibraryStats {
  libraryPath: string
  tracks: number
  artists: number
  albums: number
  /** Durations read as "m:ss" ("1:02:03" reads as 62 minutes, as before). */
  totalSecs: number
  totalBytes: number
  /** Most tracks first. */
  formats: Array<{ fmt: string; count: number; secs: number; bytes: number }>
  /** Ten artists with the longest runtime; path is the artist's first track. */
  topArtists: Array<{ name: string; secs: number; count: number; path: string }>
  /** Five most common genres. */
  topGenres: Array<{ genre: string; count: number }>
  /** Tracks per decade, from years after 1900. */
  decades: Array<{ decade: number; count: number }>
  /** Six albums Graffiti saw most recently (first_seen of the album's first track seen); the fields are of that track. */
  recentAlbums: Array<{ path: string; albumartist: string; album: string; date: string; first_seen: number | null }>
  /** The first FLAC or MP3 track of up to ten albums, for background art. */
  artPaths: string[]
  unhealthyAlbumCount: number
  /** The ten albums with the lowest average health, with their tracks. */
  unhealthyAlbums: Array<{ albumartist: string; album: string; path: string; avgHealth: number; paths: string[] }>
}

// What the album checks read, apart from path and album (library_stats has
// its own path, and the album tag as album_tag)
const STATS_CHECK_COLUMNS = ALBUM_CHECK_COLUMNS.filter(c => c !== 'path' && c !== 'album')

// trackToApiRow's values, with the Dashboard's album artist and album keys,
// and each track's place in library order. Sorting into library order is the
// slow part, so it is done once, into a temp table the queries below read.
const STATS_TABLE = `
  CREATE TEMP TABLE library_stats (
    pos INTEGER PRIMARY KEY, path TEXT, fmt TEXT, who TEXT, album TEXT, secs INTEGER, bytes INTEGER,
    genre TEXT, date TEXT, first_seen INTEGER, health_score INTEGER,
    album_tag TEXT, health_artist TEXT, health_album TEXT,
    ${STATS_CHECK_COLUMNS.map(c => `${c} TEXT`).join(', ')}
  );
  INSERT INTO library_stats
  SELECT ROW_NUMBER() OVER (ORDER BY ${LIBRARY_ORDER}),
    path, upper(format),
    COALESCE(NULLIF(albumartist, ''), NULLIF(artist, ''), ''),
    COALESCE(album, ''),
    CASE
      WHEN COALESCE(duration, '') = '' THEN 0
      WHEN instr(duration, ':') > 0 THEN
        CAST(substr(duration, 1, instr(duration, ':') - 1) AS INTEGER) * 60
        + CAST(substr(duration, instr(duration, ':') + 1) AS INTEGER)
      ELSE CAST(duration AS INTEGER) * 60
    END,
    COALESCE(file_size, 0), COALESCE(genre, ''), COALESCE(date, ''),
    first_seen, health_score, album, ${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL},
    ${STATS_CHECK_COLUMNS.join(', ')}
  FROM tracks;
  CREATE INDEX temp.library_stats_album ON library_stats (who, album, pos);`

export function getLibraryStats(db: Database.Database, libraryPath: string, policy: HealthPolicy): LibraryStats {
  db.exec('DROP TABLE IF EXISTS temp.library_stats')
  try {
    return db.transaction(() => {
      db.exec(STATS_TABLE)
      return libraryStats(db, libraryPath, policy)
    })()
  } finally {
    db.exec('DROP TABLE IF EXISTS temp.library_stats')
  }
}

// Ties keep library order (pos), as the Dashboard's stable sorts did. A
// group's first track is the one at its MIN(pos).
function libraryStats(db: Database.Database, libraryPath: string, policy: HealthPolicy): LibraryStats {
  const all = <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[]

  const totals = all<{ tracks: number; artists: number; albums: number; totalSecs: number; totalBytes: number }>(`
    SELECT COUNT(*) AS tracks,
      COUNT(DISTINCT NULLIF(who, '')) AS artists,
      COUNT(DISTINCT NULLIF(who || '__' || album, '__')) AS albums,
      COALESCE(SUM(secs), 0) AS totalSecs,
      COALESCE(SUM(bytes), 0) AS totalBytes
    FROM library_stats`)[0]

  const formats = all<LibraryStats['formats'][number]>(`
    SELECT fmt, COUNT(*) AS count, SUM(secs) AS secs, SUM(bytes) AS bytes
    FROM library_stats GROUP BY fmt ORDER BY count DESC, MIN(pos)`)

  const topArtists = all<LibraryStats['topArtists'][number]>(`
    SELECT a.who AS name, a.secs, a.count, f.path FROM (
      SELECT who, SUM(secs) AS secs, COUNT(*) AS count, MIN(pos) AS first
      FROM library_stats WHERE who <> '' GROUP BY who
    ) AS a JOIN library_stats AS f ON f.pos = a.first
    ORDER BY a.secs DESC, a.first LIMIT 10`)

  const topGenres = all<LibraryStats['topGenres'][number]>(`
    SELECT genre, COUNT(*) AS count
    FROM library_stats WHERE genre <> '' GROUP BY genre ORDER BY count DESC, MIN(pos) LIMIT 5`)

  // parseInt(date) > 1900; CAST reads the leading number the same way
  const decades = all<LibraryStats['decades'][number]>(`
    SELECT CAST(date AS INTEGER) / 10 * 10 AS decade, COUNT(*) AS count
    FROM library_stats WHERE CAST(date AS INTEGER) > 1900 GROUP BY decade ORDER BY decade`)

  // Each album's first track seen (the first in library order on a tie), newest first
  const recentAlbums = all<LibraryStats['recentAlbums'][number]>(`
    SELECT r.path, r.who AS albumartist, r.album, r.date, r.first_seen FROM (
      SELECT who, album, MIN(pos) AS first FROM library_stats GROUP BY who, album
    ) AS a JOIN library_stats AS r ON r.pos = (
      SELECT pos FROM library_stats AS f WHERE f.who = a.who AND f.album = a.album
      ORDER BY COALESCE(f.first_seen, 0), f.pos LIMIT 1
    )
    ORDER BY COALESCE(r.first_seen, 0) DESC, a.first LIMIT 6`)

  const artPaths = all<{ path: string }>(`
    SELECT f.path FROM (
      SELECT MIN(pos) AS first FROM library_stats WHERE fmt IN ('FLAC', 'MP3') GROUP BY who, album
    ) AS a JOIN library_stats AS f ON f.pos = a.first
    ORDER BY a.first LIMIT 10`).map(r => r.path)

  // Albums below full health (the same rule as getUnhealthyAlbums), shown
  // with the average health of the checked tracks, rounded down
  const unhealthy = all<{ albumartist: string; album: string; path: string; avgHealth: number }>(`
    SELECT a.who AS albumartist, a.album, f.path, CAST(a.total * 1.0 / a.checked AS INTEGER) AS avgHealth FROM (
      SELECT who, album, MIN(pos) AS first, SUM(health_score) AS total, COUNT(health_score) AS checked,
        ${albumHasIssuesSql(albumSqlContext(db, policy), { album: 'album_tag', identity_artist: 'health_artist', identity_album: 'health_album' })} AS below
      FROM library_stats GROUP BY who, album
    ) AS a JOIN library_stats AS f ON f.pos = a.first
    WHERE a.below
    ORDER BY avgHealth, a.first`)
  const albumPaths = db.prepare('SELECT path FROM library_stats WHERE who = ? AND album = ? ORDER BY pos').pluck()

  return {
    libraryPath, ...totals, formats, topArtists, topGenres, decades, recentAlbums, artPaths,
    unhealthyAlbumCount: unhealthy.length,
    unhealthyAlbums: unhealthy.slice(0, 10).map(a => ({ ...a, paths: albumPaths.all(a.albumartist, a.album) as string[] })),
  }
}

/**
 * The tracks of the albums in getUnhealthyAlbums, in library order, with the
 * album artist and album they are listed under there.
 */
export function getUnhealthyAlbumTracks(db: Database.Database, policy: HealthPolicy, withIgnored = false): Array<{ path: string; albumartist: string; album: string }> {
  const ctx = albumSqlContext(db, policy)
  return db.prepare(`
    SELECT path,
      ${ALBUM_ARTIST_SQL} AS albumartist,
      ${ALBUM_TITLE_SQL} AS album
    FROM tracks
    WHERE (${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL})
      IN (SELECT albumartist, album FROM (${unhealthyAlbumsSql(ctx, withIgnored)}))
    ORDER BY ${LIBRARY_ORDER}`).all() as Array<{ path: string; albumartist: string; album: string }>
}

export interface HealthSummary {
  /** Tracks in the index. */
  tracks: number
  /** Tracks with a health score (all but those never scored). */
  checked: number
  /** Checked tracks that pass every check: score 100 and no album check failing on their album. */
  passing: number
  /** passing / checked, 0-100 with one decimal; null when nothing is checked. */
  passingPercent: number | null
  albums: number
  /** Albums with any issue: the Health badge. */
  albumsWithIssues: number
}

/** The Health page's headline numbers. */
export function getHealthSummary(db: Database.Database, policy: HealthPolicy): HealthSummary {
  const ctx = albumSqlContext(db, policy)
  const row = db.prepare(`
    WITH albums AS (
      SELECT ${ALBUM_ARTIST_SQL} AS aa, ${ALBUM_TITLE_SQL} AS al,
        ${albumCheckFailsSql(ctx)} AS album_fails,
        ${albumHasIssuesSql(ctx)} AS has_issues
      FROM tracks GROUP BY aa, al
    )
    SELECT
      (SELECT COUNT(*) FROM tracks) AS tracks,
      (SELECT COUNT(health_score) FROM tracks) AS checked,
      (SELECT COUNT(*) FROM (SELECT ${ALBUM_ARTIST_SQL} AS aa, ${ALBUM_TITLE_SQL} AS al, health_score FROM tracks) AS t
        JOIN albums AS a ON a.aa = t.aa AND a.al = t.al
        WHERE t.health_score = 100 AND NOT a.album_fails) AS passing,
      (SELECT COUNT(*) FROM albums) AS albums,
      (SELECT COUNT(*) FROM albums WHERE has_issues) AS albumsWithIssues
  `).get() as Omit<HealthSummary, 'passingPercent'>
  const passingPercent = row.checked ? Math.round(row.passing / row.checked * 1000) / 10 : null
  return { ...row, passingPercent }
}

export interface IssueAlbums {
  key: string
  kind: IssueKind
  /** As issueLabel gives it; tags have none (the UI names them). */
  label?: string
  /** Albums with this issue. */
  albums: number
  /** Tracks with it, summed over those albums. */
  tracks: number
}

/**
 * Per issue, the albums with issues that have it: the Health page's
 * per-album breakdown (health-issues on each album's tracks), added up.
 * Most albums first, then most tracks.
 */
export function getHealthIssueAlbums(db: Database.Database, policy: HealthPolicy): IssueAlbums[] {
  const ctx = albumSqlContext(db, policy)
  const ignores = loadHealthIgnores(db)
  const rows = db.prepare(`
    SELECT t.*, ${ALBUM_ARTIST_SQL} AS group_artist, ${ALBUM_TITLE_SQL} AS group_album FROM tracks AS t
    WHERE (${ALBUM_ARTIST_SQL}, ${ALBUM_TITLE_SQL}) IN (SELECT albumartist, album FROM (${unhealthyAlbumsSql(ctx)}))
  `).all() as Array<TrackRow & { group_artist: string; group_album: string }>
  const albums = new Map<string, TrackRow[]>()
  for (const r of rows) {
    const k = `${r.group_artist}\u0000${r.group_album}`
    const list = albums.get(k)
    if (list) list.push(r)
    else albums.set(k, [r])
  }
  const totals = new Map<string, IssueAlbums>()
  for (const tracks of albums.values()) {
    for (const issue of healthIssues(tracks, policy, ignores).issues) {
      const t = totals.get(issue.key) ?? { key: issue.key, kind: issue.kind, ...issueLabel(issue), albums: 0, tracks: 0 }
      t.albums += 1
      t.tracks += issue.missing
      totals.set(issue.key, t)
    }
  }
  return [...totals.values()].sort((a, b) => b.albums - a.albums || b.tracks - a.tracks)
}

/**
 * The album fields of these tracks as trackToApiRow gives them, in the order
 * asked; paths not in the index are left out.
 */
export function getTrackAlbums(db: Database.Database, paths: string[]): Array<Record<string, unknown>> {
  const rows = db.prepare('SELECT * FROM tracks WHERE path IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(paths)) as TrackRow[]
  const byPath = new Map(rows.map(r => [r.path, r]))
  return paths.flatMap(p => {
    const row = byPath.get(p)
    if (!row) return []
    const api = trackToApiRow(row)
    const out: Record<string, unknown> = { path: p, albumartist: api.albumartist, artist: api.artist, album: api.album }
    for (const key of ['musicbrainz_releaseid', 'release_id']) if (api[key] !== undefined) out[key] = api[key]
    return [out]
  })
}

/**
 * Stores one integrity probe's result for a track and updates its health
 * score. False when the track is not in the index.
 */
export function saveProbeResult(db: Database.Database, filePath: string, probe: ProbeId, record: ProbeRecord & Record<string, unknown>, policy: HealthPolicy): boolean {
  const row = getTrackByPath(db, filePath)
  if (!row) return false
  const integrity = withProbe(row.integrity_json, probe, record)
  const score = storedTrackHealth({ ...row, integrity_json: integrity }, policy, trackIgnores(db, filePath)).score
  db.prepare('UPDATE tracks SET integrity_json = ?, health_score = ? WHERE path = ?').run(integrity, score, filePath)
  return true
}

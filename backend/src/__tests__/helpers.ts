// Shared test helpers — imported by test files, not a test file itself.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import Database from 'better-sqlite3'

export const execFileP = promisify(execFile)

// Absolute paths to tools used in tests, found on PATH (Linux, CI) or in
// Homebrew's prefix (macOS). Tests skip themselves when the required binary
// is absent rather than failing the suite.
function findBin(name: string): string {
  const dirs = [...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = join(dir, name)
    try { accessSync(candidate, constants.X_OK); return candidate } catch { /* keep looking */ }
  }
  return join('/opt/homebrew/bin', name)
}

export const BINS = {
  metaflac:  findBin('metaflac'),
  ffmpeg:    findBin('ffmpeg'),
  ffprobe:   findBin('ffprobe'),
  fpcalc:    findBin('fpcalc'),
  rsgain:    findBin('rsgain'),
  vorbiscomment: findBin('vorbiscomment'),
  AtomicParsley: process.env.TEST_ATOMIC_PARSLEY ?? findBin('AtomicParsley'),
}

export async function hasBin(p: string): Promise<boolean> {
  return access(p).then(() => true, () => false)
}

let fpcalcCheck: Promise<string | null> | undefined

/**
 * Why fingerprint tests can't run here, or null when fpcalc works. fpcalc is
 * run once on a 10-second FLAC file. Some builds (Debian bookworm's fpcalc
 * 1.5.1 with FFmpeg 5.1) print a fingerprint but exit with code 3 because
 * they treat the end of the file as a decoding error.
 */
export function fpcalcProblem(): Promise<string | null> {
  fpcalcCheck ??= (async () => {
    if (!(await hasBin(BINS.ffmpeg))) return 'ffmpeg not found'
    if (!(await hasBin(BINS.fpcalc))) return 'fpcalc not found (install libchromaprint-tools)'
    const dir = await mkdtemp(join(tmpdir(), 'gt-fpcalc-check-'))
    try {
      const f = join(dir, 'check.flac')
      await makeSilentFlac(f, 10)
      await execFileP(BINS.fpcalc, ['-json', f])
      return null
    } catch (err) {
      const e = err as { code?: unknown; stderr?: string; message: string }
      const why = (e.stderr || e.message).trim().split('\n')[0]
      return `fpcalc at ${BINS.fpcalc} is broken (exit code ${e.code}: ${why})`
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })()
  return fpcalcCheck
}

/** Create a silent FLAC file (mono, 44.1 kHz). Default duration is 1 second. */
export async function makeSilentFlac(destPath: string, durationSecs = 1): Promise<void> {
  await execFileP(BINS.ffmpeg, [
    '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSecs}`,
    '-ac', '1', '-ar', '44100',
    destPath,
  ], { env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } })
}

/** Create a silent MP3 file (mono, 44.1 kHz, 128 kbps). Default duration is 1 second. */
export async function makeSilentMp3(destPath: string, durationSecs = 1): Promise<void> {
  await execFileP(BINS.ffmpeg, [
    '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSecs}`,
    '-ac', '1', '-ar', '44100', '-b:a', '128k',
    destPath,
  ])
}

/** Create a 1-second silent OGG file. */
export async function makeSilentOgg(destPath: string): Promise<void> {
  await execFileP(BINS.ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-ac', '1', '-ar', '44100',
    '-c:a', 'libvorbis', '-q:a', '3',
    destPath,
  ])
}

/** Create a 1-second silent M4A file. */
export async function makeSilentM4a(destPath: string): Promise<void> {
  await execFileP(BINS.ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-ac', '1', '-ar', '44100',
    '-c:a', 'aac', '-b:a', '128k',
    destPath,
  ])
}

/** Schema SQL mirroring db.ts migrate(). Used to create isolated test DBs. */
const SCHEMA_SQL = `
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
    scanned_at       INTEGER DEFAULT (unixepoch()),
    health_score     INTEGER,
    has_cover_art    INTEGER,
    grid_text        TEXT,
    grid_fold        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_tracks_albumartist ON tracks (albumartist COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_tracks_album       ON tracks (album COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_tracks_artist      ON tracks (artist COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_tracks_health     ON tracks (health_score);
  CREATE INDEX IF NOT EXISTS idx_tracks_genre      ON tracks (genre COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_tracks_date       ON tracks (date);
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
`

/** Create a fully-migrated in-memory SQLite database for testing. */
export function makeTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA_SQL)
  return db
}

/** A minimal valid JSON fetch response. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

import type Database from 'better-sqlite3'
import { ALBUM_ARTIST_SQL, ALBUM_TITLE_SQL, PER_FILE_ALBUM_CHECKS, healthContext, registerHealthSql, type HealthContext, type HealthIgnores, type HealthPolicy, type IgnoredIssues } from './pipeline/health.js'

// Health issues the user chose to ignore, one row per issue instance:
// - track: a track (its path) and a check. The path follows the track when
//   it moves (moveTrackSideRows).
// - album: an album as Health groups it (albumIdentity: album artist and
//   album, "\u0000" between) and an album check.
// The fingerprint is the issue's facts when it was ignored (health.ts); the
// ignore holds only while they are the same. ANY_INSTANCE instead holds
// whatever the facts: an album check ignored on the album as a whole.
// Rescans don't touch this table. An album ignore follows the album when a
// write renames it (followAlbumIgnores).

export type IgnoreScope = 'track' | 'album'

export { ANY_INSTANCE } from './pipeline/health.js'

export interface IgnoreRecord {
  scope: IgnoreScope
  /** The track's path, or the album's identity. */
  target: string
  key: string
  fingerprint: string
  reason: string | null
  /** Unix seconds. */
  createdAt: number
}

const ready = new WeakSet<Database.Database>()

export function ensureHealthIgnores(db: Database.Database): void {
  if (ready.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS health_ignores (
      scope       TEXT NOT NULL,
      target      TEXT NOT NULL,
      issue_key   TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      reason      TEXT,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (scope, target, issue_key)
    )`)
  ready.add(db)
}

interface Row { scope: IgnoreScope; target: string; issue_key: string; fingerprint: string; reason: string | null; created_at: number }
const toRecord = (r: Row): IgnoreRecord => ({ scope: r.scope, target: r.target, key: r.issue_key, fingerprint: r.fingerprint, reason: r.reason, createdAt: r.created_at })

/** The ignores, of one scope and these targets when given. */
export function listIgnores(db: Database.Database, scope?: IgnoreScope, targets?: string[]): IgnoreRecord[] {
  ensureHealthIgnores(db)
  const where: string[] = []
  const params: unknown[] = []
  if (scope) { where.push('scope = ?'); params.push(scope) }
  if (targets) { where.push('target IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(targets)) }
  const rows = db.prepare(`SELECT * FROM health_ignores ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, target, issue_key`).all(...params) as Row[]
  return rows.map(toRecord)
}

const byTarget = (records: IgnoreRecord[]): Map<string, Map<string, string>> => {
  const out = new Map<string, Map<string, string>>()
  for (const r of records) {
    if (!out.has(r.target)) out.set(r.target, new Map())
    out.get(r.target)!.set(r.key, r.fingerprint)
  }
  return out
}

/** Every ignore, for health.ts. */
export function loadHealthIgnores(db: Database.Database): HealthIgnores {
  const all = listIgnores(db)
  return { tracks: byTarget(all.filter(r => r.scope === 'track')), albums: byTarget(all.filter(r => r.scope === 'album')) }
}

/** One track's ignores. */
export function trackIgnores(db: Database.Database, path: string): IgnoredIssues {
  return byTarget(listIgnores(db, 'track', [path])).get(path) ?? new Map()
}

/** The health context for album SQL on this connection: the policy and the album ignores. */
export function albumSqlContext(db: Database.Database, policy: HealthPolicy): HealthContext {
  registerHealthSql(db)
  const fileIgnores = listIgnores(db, 'track').filter(r => PER_FILE_ALBUM_CHECKS.includes(r.key))
  return healthContext(policy, byTarget(listIgnores(db, 'album')), byTarget(fileIgnores))
}

/** Adds or replaces ignores (one per scope, target and key). */
export function saveIgnores(db: Database.Database, records: Array<Omit<IgnoreRecord, 'createdAt'> & { createdAt?: number }>): void {
  ensureHealthIgnores(db)
  const insert = db.prepare('INSERT OR REPLACE INTO health_ignores (scope, target, issue_key, fingerprint, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
  const now = Math.floor(Date.now() / 1000)
  db.transaction(() => {
    for (const r of records) insert.run(r.scope, r.target, r.key, r.fingerprint, r.reason, r.createdAt ?? now)
  })()
}

/** Removes the ignores of a key on these targets. How many went. */
export function removeIgnores(db: Database.Database, scope: IgnoreScope, targets: string[], key: string): number {
  ensureHealthIgnores(db)
  return db.prepare('DELETE FROM health_ignores WHERE scope = ? AND issue_key = ? AND target IN (SELECT value FROM json_each(?))')
    .run(scope, key, JSON.stringify(targets)).changes
}

/** A moved track keeps its ignores. */
export function moveTrackIgnores(db: Database.Database, from: string, to: string): void {
  ensureHealthIgnores(db)
  db.prepare("UPDATE OR REPLACE health_ignores SET target = ? WHERE scope = 'track' AND target = ?").run(to, from)
}

/**
 * A track's album changed from `from` to `to` (albumIdentity). When no track
 * is left under `from`, its album ignores move to `to`, so an album renamed
 * by a write keeps them. One track retagged out of an album takes nothing.
 */
export function followAlbumIgnores(db: Database.Database, from: string, to: string): void {
  if (from === to) return
  ensureHealthIgnores(db)
  if (!db.prepare("SELECT 1 FROM health_ignores WHERE scope = 'album' AND target = ? LIMIT 1").get(from)) return
  const [artist, album] = from.split('\u0000')
  const left = db.prepare(`SELECT 1 FROM tracks WHERE ${ALBUM_ARTIST_SQL} = ? AND ${ALBUM_TITLE_SQL} = ? LIMIT 1`).get(artist, album)
  if (left) return
  db.transaction(() => {
    // An ignore the new name already has stays
    db.prepare("INSERT OR IGNORE INTO health_ignores (scope, target, issue_key, fingerprint, reason, created_at) SELECT scope, ?, issue_key, fingerprint, reason, created_at FROM health_ignores WHERE scope = 'album' AND target = ?").run(to, from)
    db.prepare("DELETE FROM health_ignores WHERE scope = 'album' AND target = ?").run(from)
  })()
}

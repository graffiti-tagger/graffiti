// Event log: what the app did and what went wrong, kept in the database so
// it can be looked up in the UI afterwards (System → Events).
import type Database from 'better-sqlite3'
import { getDb } from './db.js'

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const
export type LogLevel = typeof LOG_LEVELS[number]

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const LEVEL_OF_RANK = Object.fromEntries(Object.entries(RANK).map(([k, v]) => [v, k])) as Record<number, LogLevel>

export const isLogLevel = (v: unknown): v is LogLevel => typeof v === 'string' && (LOG_LEVELS as readonly string[]).includes(v)

export interface NewEvent {
  level: LogLevel
  /** The part of the app, e.g. "promote", "batch", "watcher". */
  source: string
  message: string
  /** The file or folder the event is about, if any. */
  path?: string | null
  details?: Record<string, unknown> | null
}

export interface StoredEvent {
  id: number
  ts: number
  level: LogLevel
  source: string
  message: string
  path: string | null
  details: Record<string, unknown> | null
}

export function ensureEventTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      ts      INTEGER NOT NULL,
      level   INTEGER NOT NULL,
      source  TEXT NOT NULL,
      message TEXT NOT NULL,
      path    TEXT,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS events_level ON events (level, id);
    CREATE INDEX IF NOT EXISTS events_source ON events (source, id);
  `)
}

/** Stores an event if it is at or above `threshold`. Returns its id, or undefined when below. */
export function writeEvent(db: Database.Database, threshold: LogLevel, event: NewEvent, ts = Date.now()): number | undefined {
  if (RANK[event.level] < RANK[threshold]) return undefined
  const result = db.prepare(
    'INSERT INTO events (ts, level, source, message, path, details) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ts, RANK[event.level], event.source, event.message, event.path ?? null,
    event.details && Object.keys(event.details).length ? JSON.stringify(event.details) : null)
  return Number(result.lastInsertRowid)
}

export interface EventQuery {
  minLevel?: LogLevel
  source?: string
  /** Case-insensitive text in the message or path. */
  q?: string
  /** Only events older than this id (for paging). */
  before?: number
  limit?: number
}

type Row = { id: number; ts: number; level: number; source: string; message: string; path: string | null; details: string | null }

const toEvent = (r: Row): StoredEvent => ({
  id: r.id, ts: r.ts, level: LEVEL_OF_RANK[r.level] ?? 'info', source: r.source, message: r.message, path: r.path,
  details: r.details ? JSON.parse(r.details) as Record<string, unknown> : null,
})

export function queryEvents(db: Database.Database, query: EventQuery): { events: StoredEvent[]; hasMore: boolean } {
  const where: string[] = []
  const args: unknown[] = []
  if (query.minLevel) { where.push('level >= ?'); args.push(RANK[query.minLevel]) }
  if (query.source) { where.push('source = ?'); args.push(query.source) }
  if (query.before) { where.push('id < ?'); args.push(query.before) }
  if (query.q?.trim()) {
    const like = `%${query.q.trim().toLowerCase().replace(/[\\%_]/g, c => `\\${c}`)}%`
    where.push("(lower(message) LIKE ? ESCAPE '\\' OR lower(coalesce(path, '')) LIKE ? ESCAPE '\\')")
    args.push(like, like)
  }
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500)
  const rows = db.prepare(
    `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
  ).all(...args, limit + 1) as Row[]
  return { events: rows.slice(0, limit).map(toEvent), hasMore: rows.length > limit }
}

export function eventSources(db: Database.Database): string[] {
  return (db.prepare('SELECT DISTINCT source FROM events ORDER BY source').all() as { source: string }[]).map(r => r.source)
}

export function clearEvents(db: Database.Database): void {
  db.prepare('DELETE FROM events').run()
}

/** Errors and warnings logged after event `afterId`, for the "new problems" marker in the nav. */
export function errorsSince(db: Database.Database, afterId: number): { errors: number; warnings: number; latestId: number } {
  const row = db.prepare(`
    SELECT
      coalesce(sum(CASE WHEN level >= ? AND id > ? THEN 1 ELSE 0 END), 0) AS errors,
      coalesce(sum(CASE WHEN level = ? AND id > ? THEN 1 ELSE 0 END), 0) AS warnings,
      coalesce(max(id), 0) AS latestId
    FROM events
  `).get(RANK.error, afterId, RANK.warn, afterId) as { errors: number; warnings: number; latestId: number }
  return row
}

export interface Retention { maxAgeDays: number; maxRows: number }
export const DEFAULT_RETENTION: Retention = { maxAgeDays: 30, maxRows: 50_000 }

export function pruneEvents(db: Database.Database, retention: Retention = DEFAULT_RETENTION, now = Date.now()): void {
  db.prepare('DELETE FROM events WHERE ts < ?').run(now - retention.maxAgeDays * 86_400_000)
  db.prepare('DELETE FROM events WHERE id <= (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?)').run(retention.maxRows)
}

// ── The app's logger ─────────────────────────────────────────────────────────

let threshold: LogLevel = 'info'
let writesSincePrune = 0

/** Set from config.logLevel at startup and whenever settings are saved. */
export function setLogLevel(level: unknown): void {
  if (isLogLevel(level)) threshold = level
}
export const getLogLevel = (): LogLevel => threshold

function emit(level: LogLevel, source: string, message: string, extra?: { path?: string | null; details?: Record<string, unknown> | null }): void {
  if (RANK[level] < RANK[threshold]) return
  // Also to stdout/stderr, so `docker logs` shows the same lines
  const line = `[${level.toUpperCase()}] ${source}: ${message}${extra?.path ? ` (${extra.path})` : ''}`
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
  try {
    const db = getDb()
    writeEvent(db, threshold, { level, source, message, path: extra?.path, details: extra?.details })
    if (++writesSincePrune >= 500) { writesSincePrune = 0; pruneEvents(db) }
  } catch (err) {
    // Logging must never break the work it describes
    console.error(`[ERROR] eventLog: could not store event: ${(err as Error).message}`)
  }
}

type Extra = { path?: string | null; details?: Record<string, unknown> | null }

export const log = {
  debug: (source: string, message: string, extra?: Extra) => emit('debug', source, message, extra),
  info: (source: string, message: string, extra?: Extra) => emit('info', source, message, extra),
  warn: (source: string, message: string, extra?: Extra) => emit('warn', source, message, extra),
  error: (source: string, message: string, extra?: Extra) => emit('error', source, message, extra),
}

/** An error's message plus its code (EACCES, ENOENT…), for event details. */
export function errorDetails(err: unknown): Record<string, unknown> {
  const e = err as NodeJS.ErrnoException
  return { error: e?.message ?? String(err), ...(e?.code ? { code: e.code } : {}) }
}

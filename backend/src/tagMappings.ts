// Per-format keys the user chose in Settings → Tags ("Same tag as…"): a tag
// stored under different names in different formats is read as one tag,
// and written back to each file's own name. Only how Graffiti reads and
// names tags changes; files are never rewritten by a mapping.
//
// Kept in the database with the rest of the tag schema. Each row puts one
// key under one name in one format; formats without a row use the built-in
// table (standardTags.ts). merged_from is the tag whose name was taken by a
// merge, so the merge can be undone by that tag.
//
// tags_json keeps each tag under the key it was read as. When the mappings
// change, those keys are moved to the new tables in the database
// (rekeyStoredTags), so no file is read again.
import type Database from 'better-sqlite3'
import {
  BUILT_IN_KEY_TABLES, buildKeyTables, setKeyTables, formatKeyName, formatKeyProblem, formatNameOf, KEY_FORMATS, keyFormatOf, rekeyStoredKey,
  type FormatKey, type KeyFormat, type KeyTables,
} from './drivers/keyTables.js'
import { canonicalKey, otherName } from './drivers/standardTags.js'
import type { TagMap } from './drivers/ITagDriver.js'
import { albumGainOf, healthPolicy, storedTrackHealth, type HealthPolicy, type HealthRow } from './pipeline/health.js'
import { trackIgnores } from './healthIgnores.js'
import { releaseFactsOf } from './pipeline/releaseTracks.js'
import { listFileTags, TagSchemaError, upsertTagDefinition } from './db.js'
import { duplicateKeys } from './pipeline/duplicates.js'

export interface MappingRow extends FormatKey {
  mergedFrom: string | null
}

// The fields with their own column in tracks: their keys keep their places
const CORE_COLUMNS = new Set(['title', 'artist', 'albumartist', 'album', 'tracknumber', 'discnumber', 'date', 'genre'])

const ready = new WeakSet<Database.Database>()

function ensureTable(db: Database.Database): void {
  if (ready.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS tag_format_keys (
      tag_key     TEXT NOT NULL,
      format      TEXT NOT NULL,
      name        TEXT NOT NULL,
      merged_from TEXT,
      PRIMARY KEY (tag_key, format)
    )
  `)
  ready.add(db)
}

export function getMappingRows(db: Database.Database): MappingRow[] {
  ensureTable(db)
  return db.prepare('SELECT tag_key AS key, format, name, merged_from AS mergedFrom FROM tag_format_keys ORDER BY tag_key, format')
    .all() as MappingRow[]
}

/** The key tables: the built-in ones with the user's per-format keys. */
export function keyTablesFromRows(rows: readonly FormatKey[]): KeyTables {
  return buildKeyTables(BUILT_IN_KEY_TABLES, rows)
}

/** Puts the database's key tables in use (at startup). */
export function applyStoredMappings(db: Database.Database): KeyTables {
  const tables = keyTablesFromRows(getMappingRows(db))
  setKeyTables(tables)
  return tables
}

/** Whether a tag's per-format keys can be chosen. */
export function mappableKey(key: string): boolean {
  return otherName(key) === undefined && !CORE_COLUMNS.has(key) && canonicalKey(key) === key
}

/** For Settings: each format's current name for the key, whether it can change, and whether it is the user's. */
export function formatKeysOf(key: string, tables: KeyTables, rows: readonly MappingRow[]) {
  const out: Partial<Record<KeyFormat, { name: string; editable: boolean; mapped: boolean }>> = {}
  if (!mappableKey(key)) return out
  for (const format of KEY_FORMATS) {
    const name = formatNameOf(key, format, tables)
    const spec = tables[format].spec(key)
    const editable = !spec || formatKeyName(format, spec) !== undefined
    if (name) out[format] = { name, editable, mapped: rows.some(r => r.key === key && r.format === format) }
  }
  return out
}

/** The tag each merged tag went into, by merged tag. */
export function mergedInto(rows: readonly MappingRow[]): Map<string, string> {
  return new Map(rows.filter(r => r.mergedFrom).map(r => [r.mergedFrom!, r.key]))
}

// --- Changes ---

export type MappingChange =
  /** Put a key under these names (null: back to the built-in name) */
  | { kind: 'set'; key: string; keys: Partial<Record<KeyFormat, string | null>>; mergedFrom?: string }
  /** Back to the built-in names: a tag's own, or those a merge took from a tag */
  | { kind: 'reset'; key?: string; mergedFrom?: string }

/** The rows after a change. Throws TagSchemaError for a change that can't be made. */
export function rowsAfter(rows: readonly MappingRow[], change: MappingChange): MappingRow[] {
  if (change.kind === 'reset') {
    return rows.filter(r => !(change.key !== undefined && r.key === change.key) && !(change.mergedFrom !== undefined && r.mergedFrom === change.mergedFrom))
  }
  const { key, mergedFrom } = change
  if (!mappableKey(key)) throw new TagSchemaError(`"${key}" keeps the names it has in files`)
  if (mergedFrom === key) throw new TagSchemaError('A tag can\'t be merged into itself')
  let next = [...rows]
  const builtIn = keyTablesFromRows([])
  for (const format of KEY_FORMATS) {
    if (!(format in change.keys)) continue
    const raw = change.keys[format]?.trim()
    next = next.filter(r => !(r.key === key && r.format === format))
    if (!raw) continue
    const problem = formatKeyProblem(keyTablesFromRows(next), key, format, raw)
    if (problem) throw new TagSchemaError(problem)
    // A name the same as the built-in one needs no row
    const own = formatNameOf(key, format, builtIn)
    if (own !== undefined && (format === 'vorbis' ? own === raw.toUpperCase() : own === raw)) continue
    next.push({ key, format, name: raw, mergedFrom: mergedFrom ?? null })
  }
  return next
}

/** How the stored tags of the library change between two sets of tables. */
export interface MappingPreview {
  /** Formats whose names change, with the name before and after. */
  formats: Array<{ format: KeyFormat; key: string; from: string | null; to: string | null }>
  /** Values that move to another tag: from key, to key, number of files. */
  moves: Array<{ from: string; to: string; files: number }>
  /** Files whose tags change, the first few. */
  files: Array<{ path: string; moves: Array<{ from: string; to: string; value: TagMap[string] }> }>
  fileCount: number
  /** Files with values under both names of a tag: both values, under the keys they will have. */
  conflicts: Array<{ path: string; key: string; values: Array<{ key: string; value: TagMap[string] }> }>
  conflictCount: number
}

const SAMPLE = 100

interface Rekeyed {
  path: string
  moves: Array<{ from: string; to: string; value: TagMap[string] }>
  tagsJson: string
  /** The row's other health facts. */
  row: HealthRow & { title?: string | null; tracknumber?: string | null; discnumber?: string | null }
}

function rekeyLibrary(db: Database.Database, from: KeyTables, to: KeyTables, formats: KeyFormat[]): Rekeyed[] {
  if (formats.length === 0) return []
  const fileFormats = ['flac', 'ogg', 'mp3', 'm4a'].filter(f => formats.includes(keyFormatOf(f)!))
  const rows = db.prepare('SELECT path, format, title, tracknumber, discnumber, tags_json, has_cover_art, picture_types, has_folder_cover, duration, integrity_json, file_size, file_mtime FROM tracks WHERE format IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(fileFormats)) as Array<HealthRow & { path: string; format: string; tags_json: string }>
  const out: Rekeyed[] = []
  for (const row of rows) {
    let before: TagMap
    try { before = JSON.parse(row.tags_json || '{}') } catch { continue }
    const format = keyFormatOf(row.format)!
    const after: TagMap = {}
    const moves: Rekeyed['moves'] = []
    for (const [key, value] of Object.entries(before)) {
      const next = rekeyStoredKey(key, format, from, to)
      after[next] = value
      if (next !== key) moves.push({ from: key, to: next, value })
    }
    if (moves.length) out.push({ path: row.path, moves, tagsJson: JSON.stringify(after), row })
  }
  return out
}

function changedFormats(before: readonly MappingRow[], after: readonly MappingRow[]) {
  const id = (r: MappingRow) => `${r.key}\0${r.format}`
  const b = new Map(before.map(r => [id(r), r]))
  const a = new Map(after.map(r => [id(r), r]))
  const builtIn = keyTablesFromRows([])
  const changes: MappingPreview['formats'] = []
  for (const k of new Set([...b.keys(), ...a.keys()])) {
    const was = b.get(k)
    const now = a.get(k)
    if (was?.name === now?.name) continue
    const { key, format } = (was ?? now)!
    const builtInName = formatNameOf(key, format, builtIn) ?? null
    changes.push({ format, key, from: was?.name ?? builtInName, to: now?.name ?? builtInName })
  }
  return changes
}

/** What a change to the mappings would do to the library's tags, without making it. */
export function previewMappingChange(db: Database.Database, change: MappingChange): MappingPreview {
  const rows = getMappingRows(db)
  const next = rowsAfter(rows, change)
  const formats = changedFormats(rows, next)
  const changed = rekeyLibrary(db, keyTablesFromRows(rows), keyTablesFromRows(next), [...new Set(formats.map(f => f.format))])
  const moveCount = new Map<string, number>()
  const files: MappingPreview['files'] = []
  const conflicts: MappingPreview['conflicts'] = []
  let conflictCount = 0
  for (const c of changed) {
    const { moves } = c
    for (const m of moves) {
      const id = `${m.from}\0${m.to}`
      moveCount.set(id, (moveCount.get(id) ?? 0) + 1)
    }
    if (files.length < SAMPLE) files.push({ path: c.path, moves })
    // A key that both gets a value from another name and gives its own away:
    // the file had values under both names
    for (const m of moves) {
      const gave = moves.find(x => x.from === m.to)
      if (!gave) continue
      conflictCount++
      if (conflicts.length < SAMPLE) {
        conflicts.push({ path: c.path, key: m.to, values: [{ key: m.to, value: m.value }, { key: gave.to, value: gave.value }] })
      }
    }
  }
  return {
    formats,
    moves: [...moveCount].map(([id, files]) => { const [from, to] = id.split('\0'); return { from, to, files } }),
    files,
    fileCount: changed.length,
    conflicts,
    conflictCount,
  }
}

export interface ApplyOptions {
  /** The health policy (healthPolicy(config)), for the health scores of the tracks whose tags move. */
  policy?: HealthPolicy
  /** For a new tag: its name and group. */
  label?: string
  group?: string
}

/**
 * Makes a change to the mappings: saves it, moves the stored tags of the
 * library to the new tables, and puts the tables in use. Returns the
 * number of tracks whose tags moved.
 */
export function applyMappingChange(db: Database.Database, change: MappingChange, opts: ApplyOptions = {}): { tracks: number; tables: KeyTables } {
  const rows = getMappingRows(db)
  const next = rowsAfter(rows, change)
  const before = keyTablesFromRows(rows)
  const after = keyTablesFromRows(next)
  let tracks = 0
  db.transaction(() => {
    if (change.kind === 'set' && opts.label) {
      const exists = db.prepare('SELECT 1 FROM tag_definitions WHERE key = ?').get(change.key)
      if (!exists) upsertTagDefinition(db, { key: change.key, label: opts.label, group: opts.group ?? 'other' })
    }
    db.prepare('DELETE FROM tag_format_keys').run()
    const insert = db.prepare('INSERT INTO tag_format_keys (tag_key, format, name, merged_from) VALUES (?, ?, ?, ?)')
    for (const r of next) insert.run(r.key, r.format, r.name, r.mergedFrom)
    const formats = [...new Set(changedFormats(rows, next).map(f => f.format))]
    const update = db.prepare('UPDATE tracks SET tags_json = ?, health_score = ?, album_gain = ?, dup_number_key = ?, dup_audio_key = ?, release_facts = ? WHERE path = ?')
    const policy = opts.policy ?? healthPolicy({})
    for (const c of rekeyLibrary(db, before, after, formats)) {
      const health = storedTrackHealth({ ...c.row, tags_json: c.tagsJson }, policy, trackIgnores(db, c.path)).score
      const dup = duplicateKeys({ ...c.row, path: c.path, tags_json: c.tagsJson })
      update.run(c.tagsJson, health, albumGainOf(JSON.parse(c.tagsJson)), dup.dup_number_key, dup.dup_audio_key, releaseFactsOf({ ...c.row, tags_json: c.tagsJson }), c.path)
      // A value now under a key of its own (name:mytag) gets a definition, as a scan gives it
      listFileTags(db, c.tagsJson)
      tracks++
    }
  })()
  setKeyTables(after)
  return { tracks, tables: after }
}

/**
 * The names a merge of one tag into another would give the other: in each
 * format the merged tag is found in, its name there; else the name the tag
 * has now.
 */
export function mergeProposal(db: Database.Database, from: string, into: string): Partial<Record<KeyFormat, string>> {
  const tables = keyTablesFromRows(getMappingRows(db))
  const found = new Set((db.prepare(
    'SELECT DISTINCT t.format AS format FROM tracks t, json_each(t.tags_json) j WHERE j.key = ?'
  ).all(from) as Array<{ format: string }>).map(r => keyFormatOf(r.format)))
  const out: Partial<Record<KeyFormat, string>> = {}
  for (const format of KEY_FORMATS) {
    const own = formatNameOf(into, format, tables)
    const theirs = found.has(format) ? formatNameOf(from, format, tables) : undefined
    const name = theirs ?? own
    if (name) out[format] = name
  }
  return out
}

// Duplicate tracks within an album: an album check (health.ts) and its fix.
// Three signals, each stored per track as a key (db.ts upsertTrack), so the
// album rollups stay in SQL: two tracks of one album with the same key are
// copies of each other.
// - number: the same disc and track number and the same title (normalised).
// - name: the same file name in the same folder once a copy suffix is
//   removed (" (1)", " copy", " - Copy"), the extension ignored.
// - audio: the same Chromaprint fingerprint, where the file already holds
//   one (the ACOUSTID_FINGERPRINT tag). Nothing is fingerprinted for this.
import { createHash } from 'crypto'
import path from 'path'
import { toLogicalTags } from '../tagKeys.js'

export const DUPLICATE_TRACKS = 'duplicate_tracks'

export type DuplicateReason = 'number' | 'name' | 'audio'

export interface DuplicateKeys {
  dup_number_key: string | null
  dup_name_key: string | null
  dup_audio_key: string | null
}

export const DUPLICATE_KEY_COLUMNS = ['dup_number_key', 'dup_name_key', 'dup_audio_key'] as const

const REASON_OF: Record<(typeof DUPLICATE_KEY_COLUMNS)[number], DuplicateReason> = {
  dup_number_key: 'number',
  dup_name_key: 'name',
  dup_audio_key: 'audio',
}

// " (1)", " (12)"; " copy", " copy 2"; " - Copy", " - Copy (2)"
const COPY_SUFFIX = /(?:\s*-\s*copy(?:\s*\(\d+\))?|\s+copy(?:\s+\d+)?|\s*\(\d+\))$/i

/** A file name (without extension) with its copy suffixes removed. */
export function withoutCopySuffix(stem: string): string {
  let s = stem.trim()
  for (let prev = ''; prev !== s;) {
    prev = s
    s = s.replace(COPY_SUFFIX, '').trim()
  }
  return s
}

/** Whether a file's name ends in a copy suffix (" (1)", " copy", " - Copy"). */
export function hasCopySuffix(filePath: string): boolean {
  const stem = path.basename(filePath, path.extname(filePath))
  return withoutCopySuffix(stem) !== stem.trim()
}

/** A title as compared: case, accents, punctuation and spacing ignored. */
export function normalTitle(title: string): string {
  return title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 20)

const leadingNumber = (v: string | null | undefined): number | null => {
  const m = typeof v === 'string' ? v.trim().match(/^\d+/) : null
  return m ? Number(m[0]) : null
}

const firstString = (v: unknown): string | null => {
  const s = Array.isArray(v) ? v.find(x => typeof x === 'string') : v
  return typeof s === 'string' && s.trim() !== '' ? s.trim() : null
}

/** The name key of a file: its folder and its name without copy suffix or extension. */
export function duplicateNameKey(filePath: string): string {
  const stem = path.basename(filePath, path.extname(filePath))
  return hash(`${path.dirname(filePath)}\u0000${withoutCopySuffix(stem).normalize('NFC').toLowerCase()}`)
}

/** A track's duplicate keys, from what is stored in its row. */
export function duplicateKeys(row: { path: string; title?: string | null; tracknumber?: string | null; discnumber?: string | null; tags_json?: string | null }): DuplicateKeys {
  let tags: Record<string, unknown> = {}
  try { tags = toLogicalTags(JSON.parse(row.tags_json || '{}')) } catch { /* no tags */ }
  const track = leadingNumber(row.tracknumber ?? firstString(tags.tracknumber))
  const disc = leadingNumber(row.discnumber ?? firstString(tags.discnumber)) ?? 1
  const title = normalTitle(row.title ?? firstString(tags.title) ?? '')
  const fingerprint = firstString(tags.acoustid_fingerprint)
  return {
    dup_number_key: track !== null && title !== '' ? `${disc}/${track}/${title}` : null,
    dup_name_key: duplicateNameKey(row.path),
    dup_audio_key: fingerprint ? hash(fingerprint) : null,
  }
}

export interface DuplicateSet {
  /** The copies, in the order given. */
  paths: string[]
  /** The signals that tie them, in a fixed order. */
  reasons: DuplicateReason[]
}

/**
 * The sets of copies among one album's tracks: tracks tied by any key, and
 * through each other (A and B by number, B and C by audio: one set).
 */
export function duplicateSets<T extends { path: string } & Partial<DuplicateKeys>>(tracks: T[]): DuplicateSet[] {
  const keyed = tracks.map(t => ({ path: t.path, keys: t.dup_name_key === undefined ? duplicateKeys(t as never) : t as DuplicateKeys }))
  const parent = keyed.map((_, i) => i)
  const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]))
  const reasons = new Map<number, Set<DuplicateReason>>()
  for (const column of DUPLICATE_KEY_COLUMNS) {
    const first = new Map<string, number>()
    keyed.forEach((t, i) => {
      const key = t.keys[column]
      if (key == null) return
      const j = first.get(key)
      if (j === undefined) { first.set(key, i); return }
      const [a, b] = [find(i), find(j)]
      const merged = new Set([...(reasons.get(a) ?? []), ...(reasons.get(b) ?? []), REASON_OF[column]])
      parent[a] = b
      reasons.set(b, merged)
    })
  }
  const sets = new Map<number, number[]>()
  keyed.forEach((_, i) => { const r = find(i); sets.set(r, [...(sets.get(r) ?? []), i]) })
  const order: DuplicateReason[] = ['number', 'name', 'audio']
  return [...sets.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([root, members]) => ({
      paths: members.map(i => keyed[i].path),
      reasons: order.filter(r => reasons.get(root)?.has(r)),
    }))
}

/** For SQL over tracks grouped into albums: true when two tracks share a duplicate key. */
export const duplicatesSql = (): string =>
  `(${DUPLICATE_KEY_COLUMNS.map(c => `COUNT(${c}) > COUNT(DISTINCT ${c})`).join(' OR ')})`

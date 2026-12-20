// Duplicate tracks within an album: an album check (health.ts) and its fix.
// Signals, each stored per track as a key (db.ts upsertTrack), so the album
// rollups stay in SQL:
// - number: the same folder, disc and track number and the same title
//   (normalised). Two editions in separate folders with the same album
//   artist and title are one album to Health, but not copies of each other.
// - audio: the same Chromaprint fingerprint, where the file already holds
//   one (the ACOUSTID_FINGERPRINT tag). Nothing is fingerprinted for this.
//   The only signal that ties tracks in different folders; such a set is
//   only "possible", and the fix picks nothing in it.
// - name: the same file name in the same folder once a copy suffix is
//   removed (" (1)", " copy", " - Copy"), the extension ignored. A weak
//   signal: "Interlude (1)" and "Interlude (2)" can be different songs. It
//   never ties tracks on its own; it is only shown as a reason for a set the
//   other signals already tie.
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

/** The keys that tie tracks into a set. The name key only adds a reason. */
const STRONG_KEYS = [['dup_number_key', 'number'], ['dup_audio_key', 'audio']] as const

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
    dup_number_key: track !== null && title !== '' ? `${hash(path.dirname(row.path)).slice(0, 12)}:${disc}/${track}/${title}` : null,
    dup_name_key: duplicateNameKey(row.path),
    dup_audio_key: fingerprint ? hash(fingerprint) : null,
  }
}

export interface DuplicateSet {
  /** The copies, in the order given. */
  paths: string[]
  /** The signals that tie them, in a fixed order. */
  reasons: DuplicateReason[]
  /** The copies are in more than one folder (tied by the audio key alone): possibly not copies. */
  possible: boolean
}

/**
 * The sets of copies among one album's tracks: tracks tied by the number or
 * audio key, and through each other (A and B by number, B and C by audio:
 * one set). The name key never ties tracks.
 */
export function duplicateSets<T extends { path: string } & Partial<DuplicateKeys>>(tracks: T[]): DuplicateSet[] {
  const keyed = tracks.map(t => ({ path: t.path, keys: t.dup_name_key === undefined ? duplicateKeys(t as never) : t as DuplicateKeys }))
  const parent = keyed.map((_, i) => i)
  const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]))
  for (const [column] of STRONG_KEYS) {
    const first = new Map<string, number>()
    keyed.forEach((t, i) => {
      const key = t.keys[column]
      if (key == null) return
      const j = first.get(key)
      if (j === undefined) first.set(key, i)
      else parent[find(i)] = find(j)
    })
  }
  const sets = new Map<number, number[]>()
  keyed.forEach((_, i) => { const r = find(i); sets.set(r, [...(sets.get(r) ?? []), i]) })
  // A reason holds when two copies of the set share that key
  const shared = (members: number[], column: (typeof DUPLICATE_KEY_COLUMNS)[number]) => {
    const keys = members.map(i => keyed[i].keys[column]).filter((k): k is string => k != null)
    return new Set(keys).size < keys.length
  }
  return [...sets.values()]
    .filter(members => members.length > 1)
    .map(members => ({
      paths: members.map(i => keyed[i].path),
      reasons: ([['dup_number_key', 'number'], ['dup_name_key', 'name'], ['dup_audio_key', 'audio']] as const)
        .filter(([column]) => shared(members, column)).map(([, reason]) => reason),
      possible: new Set(members.map(i => path.dirname(keyed[i].path))).size > 1,
    }))
}

/** For SQL over tracks grouped into albums: true when two tracks share a number or audio key. */
export const duplicatesSql = (): string =>
  `(${STRONG_KEYS.map(([c]) => `COUNT(${c}) > COUNT(DISTINCT ${c})`).join(' OR ')})`

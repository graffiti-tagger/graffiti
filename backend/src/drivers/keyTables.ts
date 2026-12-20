// Key tables built from the tag schema: the built-in tables (standardTags.ts)
// with the user's per-format keys put in. A per-format key says where one of
// Graffiti's keys is stored in that format, so a tag kept under different
// names in FLAC and MP3 files can be read as one tag.
//
// Changing a table changes how files are read, never the files. The keys in
// tags_json can be moved to the new table without reading the files again
// (rekeyStoredTags), because each key there stands for one name in the file.
import { ID3_KEYS, MP4_KEYS, VORBIS_KEYS, KeyTable, otherName, otherNameKey, id3Other, isId3TextId, sameName, type Id3Spec, type Mp4Spec } from './standardTags.js'
import type { TagMap } from './ITagDriver.js'

export type KeyFormat = 'vorbis' | 'id3' | 'mp4'
export const KEY_FORMATS: readonly KeyFormat[] = ['vorbis', 'id3', 'mp4']

export interface KeyTables {
  vorbis: KeyTable<string[]>
  id3: KeyTable<Id3Spec>
  mp4: KeyTable<Mp4Spec>
}

export const BUILT_IN_KEY_TABLES: KeyTables = { vorbis: VORBIS_KEYS, id3: ID3_KEYS, mp4: MP4_KEYS }

// The tables built from the tag schema (built-in keys and the user's
// per-format keys). Drivers made without tables of their own use these.
let current: KeyTables = BUILT_IN_KEY_TABLES
let version = 0

/** The key tables in use. */
export const currentKeyTables = (): KeyTables => current

/** Raised each time other tables are put in use. */
export const keyTablesVersion = (): number => version

/** Puts new key tables in use, for every driver made without tables of its own. */
export function setKeyTables(tables: KeyTables): void {
  current = tables
  version++
}

/** A key stored under another name in one format. */
export interface FormatKey {
  key: string
  format: KeyFormat
  /** Vorbis comment name; "TXXX:<description>" or a text frame ID; MP4 freeform name. */
  name: string
}

/** The key format of a track's file format (tracks.format); undefined for others. */
export function keyFormatOf(fileFormat: string): KeyFormat | undefined {
  switch (fileFormat.toLowerCase()) {
    case 'flac': case 'ogg': return 'vorbis'
    case 'mp3': return 'id3'
    case 'm4a': return 'mp4'
    default: return undefined
  }
}

// Frames that hold more than one key, or a key read in its own way
const RESERVED_ID3 = new Set(['TXXX', 'TRCK', 'TPOS', 'TDRC', 'TYER', 'TDAT', 'TIME', 'TRDA', 'TIPL', 'TMCL'])

type Spec = string[] | Id3Spec | Mp4Spec

/**
 * Where a name puts a key in this format, or an error message. Vorbis names
 * are kept in upper case, as Graffiti writes them.
 */
export function parseFormatKey(format: KeyFormat, raw: string): { spec: Spec } | { error: string } {
  const name = raw.trim()
  if (!name) return { error: 'Give a name' }
  if (name.includes('\0')) return { error: 'The name has a NUL character' }
  switch (format) {
    case 'vorbis':
      // Vorbis comment names are printable ASCII without "="
      if (!/^[\x20-\x3C\x3E-\x7D]+$/.test(name)) return { error: 'A FLAC/OGG name uses ASCII letters, digits, spaces and punctuation, without "="' }
      return { spec: [name.toUpperCase()] }
    case 'id3': {
      const txxx = name.match(/^TXXX:(.+)$/i)
      if (txxx) return { spec: { kind: 'txxx', desc: txxx[1] } }
      const id = name.toUpperCase()
      if (isId3TextId(id) && /^T/.test(id) && !RESERVED_ID3.has(id)) return { spec: { kind: 'text', id } }
      return { error: 'An MP3 name is TXXX:<description> or a text frame such as TMOO' }
    }
    case 'mp4': {
      const n = name.replace(/^----:com\.apple\.iTunes:/i, '')
      if (/[\];]/.test(n)) return { error: 'An M4A name can\'t have "]" or ";"' }
      return { spec: { kind: 'freeform', name: n } }
    }
  }
}

/** The name a spec has in Settings, in the form parseFormatKey reads; undefined for specs that can't be changed. */
export function formatKeyName(format: KeyFormat, spec: Spec | undefined): string | undefined {
  if (!spec) return undefined
  if (format === 'vorbis') return (spec as string[])[0]
  if (format === 'id3') {
    const s = spec as Id3Spec
    return s.kind === 'txxx' ? `TXXX:${s.desc}` : s.kind === 'text' ? s.id : undefined
  }
  const s = spec as Mp4Spec
  return s.kind === 'freeform' ? s.name : undefined
}

/** The name in the file of a spec, for comparing two specs (case as the format compares). */
function specId(format: KeyFormat, spec: Spec): string[] {
  if (format === 'vorbis') return [`v:${(spec as string[])[0].toLowerCase()}`]
  if (format === 'id3') {
    const s = spec as Id3Spec
    switch (s.kind) {
      case 'txxx': return [`txxx:${s.desc.toLowerCase()}`]
      case 'text': case 'number': case 'people': return [`frame:${s.id}`]
      case 'date': return ['TDRC', 'TYER', 'TDAT', 'TIME'].map(id => `frame:${id}`)
      default: return [`${s.kind}`]
    }
  }
  const s = spec as Mp4Spec
  return s.kind === 'freeform' ? [`ff:${s.name.toLowerCase()}`] : [`atom:${s.atom}`]
}

function table(tables: KeyTables, format: KeyFormat): KeyTable<Spec> {
  return tables[format] as KeyTable<Spec>
}

/**
 * Why a key can't be put under this name in this format, or undefined when
 * it can: the name holds another key, or the key's own place is one the
 * driver reads in its own way (a number, the date, an atom...).
 */
export function formatKeyProblem(tables: KeyTables, key: string, format: KeyFormat, name: string): string | undefined {
  const parsed = parseFormatKey(format, name)
  if ('error' in parsed) return parsed.error
  const t = table(tables, format)
  const current = t.spec(key)
  if (current && formatKeyName(format, current) === undefined) return `"${key}" is stored in its own way in this format and keeps its place`
  const ids = specId(format, parsed.spec)
  const holder = t.entries.find(([k, s]) => k !== key && specId(format, s).some(id => ids.includes(id)))
  if (holder) return `${formatKeyName(format, parsed.spec)} is where "${holder[0]}" is stored`
  return undefined
}

/** The built-in tables with these per-format keys put in. */
export function buildKeyTables(base: KeyTables, keys: readonly FormatKey[]): KeyTables {
  const out = { ...base } as Record<KeyFormat, KeyTable<Spec>>
  for (const format of KEY_FORMATS) {
    const mine = keys.filter(k => k.format === format)
    if (mine.length === 0) continue
    const entries = [...table(base, format).entries] as Array<readonly [string, Spec]>
    for (const { key, name } of mine) {
      const parsed = parseFormatKey(format, name)
      if ('error' in parsed) continue
      const at = entries.findIndex(([k]) => k === key)
      if (at >= 0) entries[at] = [key, parsed.spec]
      else entries.push([key, parsed.spec])
    }
    out[format] = new KeyTable(entries)
  }
  return out as unknown as KeyTables
}

// --- Moving stored tags to another table ---

// The one place in a file a stored key stands for, when it is a plain name:
// a Vorbis comment, a TXXX or text frame, or a com.apple.iTunes freeform atom.
type Place =
  | { kind: 'vorbis'; name: string }
  | { kind: 'txxx'; desc: string }
  | { kind: 'frame'; id: string }
  | { kind: 'freeform'; name: string }

/** Where a key read with this table came from; undefined when it is not a plain name. */
function placeOf(key: string, format: KeyFormat, tables: KeyTables): Place | undefined {
  const name = otherName(key)
  if (format === 'vorbis') {
    const spec = tables.vorbis.spec(key)
    if (spec && name === undefined) return { kind: 'vorbis', name: spec[0].toLowerCase() }
    return { kind: 'vorbis', name: name ?? key }
  }
  if (format === 'id3') {
    const spec = name === undefined ? tables.id3.spec(key) : undefined
    if (spec) {
      if (spec.kind === 'txxx') return { kind: 'txxx', desc: spec.desc.toLowerCase() }
      if (spec.kind === 'text') return { kind: 'frame', id: spec.id }
      return undefined
    }
    if (name === undefined) return { kind: 'txxx', desc: key }
    const other = id3Other(key)
    if (other?.kind === 'text') return { kind: 'frame', id: other.id }
    if (other) return undefined
    return { kind: 'txxx', desc: name }
  }
  const spec = name === undefined ? tables.mp4.spec(key) : undefined
  if (spec) return spec.kind === 'freeform' ? { kind: 'freeform', name: spec.name.toLowerCase() } : undefined
  if (name === undefined) return { kind: 'freeform', name: key }
  // "name:x" is a freeform atom only when x reads as a known key; else an
  // atom of its own (name:soal) or one outside com.apple.iTunes
  return tables.mp4.isKnown(name) && !name.startsWith('----:') ? { kind: 'freeform', name } : undefined
}

/** The key a plain name reads as with this table, as the drivers read it. */
function keyOfPlace(place: Place, tables: KeyTables): string {
  const ownName = (n: string, t: KeyTable<unknown>) => t.isKnown(n) ? otherNameKey(n) : n
  switch (place.kind) {
    case 'vorbis': {
      const hit = tables.vorbis.entries.find(([, [n]]) => n.toLowerCase() === place.name)
      return hit ? hit[0] : ownName(place.name, tables.vorbis)
    }
    case 'txxx': {
      const hit = tables.id3.entries.find(([, s]) => s.kind === 'txxx' && sameName(s.desc, place.desc))
      return hit ? hit[0] : ownName(place.desc, tables.id3)
    }
    case 'frame': {
      const hit = tables.id3.entries.find(([, s]) => s.kind === 'text' && s.id === place.id)
      return hit ? hit[0] : otherNameKey(place.id)
    }
    case 'freeform': {
      const hit = tables.mp4.entries.find(([, s]) => s.kind === 'freeform' && sameName(s.name, place.name))
      return hit ? hit[0] : ownName(place.name, tables.mp4)
    }
  }
}

/** The key a stored key (read with one table) has when read with the other. */
export function rekeyStoredKey(key: string, format: KeyFormat, from: KeyTables, to: KeyTables): string {
  const place = placeOf(key, format, from)
  return place ? keyOfPlace(place, to) : key
}

/**
 * Tags read with one table (as stored in tags_json), keyed as the other
 * table reads them. Only keys that stand for a plain name can move; the
 * values are the same whichever key they are under.
 */
export function rekeyStoredTags(tags: TagMap, format: KeyFormat, from: KeyTables, to: KeyTables): TagMap {
  const out: TagMap = {}
  for (const [key, value] of Object.entries(tags)) out[rekeyStoredKey(key, format, from, to)] = value
  return out
}

/**
 * The name in files of this format a key read with these tables stands for,
 * in the form parseFormatKey reads (TXXX:MY TAG); undefined when the key is
 * not a plain name there (the date, an M4A atom, a WXXX frame...). Names
 * Graffiti only has in lower case are given in upper case, as it writes
 * custom tags; TXXX and freeform names are matched in any case.
 */
export function formatNameOf(key: string, format: KeyFormat, tables: KeyTables): string | undefined {
  const own = formatKeyName(format, otherName(key) === undefined ? table(tables, format).spec(key) : undefined)
  if (own) return own
  const place = placeOf(key, format, tables)
  switch (place?.kind) {
    case undefined: return undefined
    case 'vorbis': return place.name.toUpperCase()
    case 'txxx': return `TXXX:${place.desc.toUpperCase()}`
    case 'frame': return place.id
    case 'freeform': return place.name.toUpperCase()
  }
}

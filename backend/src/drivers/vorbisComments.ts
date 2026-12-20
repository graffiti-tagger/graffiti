// Vorbis comments, shared by the FLAC and OGG drivers: parsing the tools'
// output, and Graffiti's keys to and from comment names.
import type { TagMap, TagValue } from './ITagDriver.js'
import { customName, otherNameKey, type VorbisKeyTable } from './standardTags.js'

// vorbiscomment -e escapes: \\ \n \r \0. -R keeps values in UTF-8 whatever
// the locale, so non-ASCII text is not mangled on read or write.
const VORBIS_ESCAPES: Record<string, string> = { '\\': '\\', n: '\n', r: '\r', '0': '\0' }
export const escapeVorbis = (s: string) =>
  s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\0/g, '\\0')
export const unescapeVorbis = (s: string) => s.replace(/\\([\\nr0])/g, (_, c: string) => VORBIS_ESCAPES[c])

/** Adds one "KEY=value" comment to tags (name in lower case); repeated names become arrays. */
export function addVorbisComment(tags: TagMap, comment: string): void {
  const eq = comment.indexOf('=')
  if (eq === -1) return
  const key = comment.slice(0, eq).toLowerCase().trim()
  const value = comment.slice(eq + 1)
  if (!key) return
  const existing = tags[key]
  if (existing !== undefined) {
    tags[key] = Array.isArray(existing) ? [...existing, value] : [existing as string, value]
  } else {
    tags[key] = value
  }
}

/** One comment per line, as `metaflac --export-tags-to` writes them. */
export function parseVorbisComments(output: string): TagMap {
  const tags: TagMap = {}
  for (const line of output.split('\n')) addVorbisComment(tags, line)
  return tags
}

/** The Vorbis comment name a key is written under. */
export const vorbisName = (key: string, keys: VorbisKeyTable): string => keys.spec(key)?.[0] ?? customName(key)

/** The comment names to remove for these keys (each key's own name only). */
export const vorbisRemoveNames = (names: string[], keys: VorbisKeyTable): string[] =>
  [...new Set(names.map(n => vorbisName(n, keys)))]

/**
 * A file's Vorbis comments (names in lower case) keyed by Graffiti's keys.
 * Each key is read from its name in the key table. Every other comment is a
 * tag of its own: under its name, or under otherNameKey(name) when the name
 * would read as a known key (MUSICBRAINZ_RECORDINGID, REMIXEDBY...).
 */
export function fromVorbis(raw: TagMap, keys: VorbisKeyTable): TagMap {
  const keyByName = new Map(keys.entries.map(([key, [name]]) => [name.toLowerCase(), key]))
  const tags: TagMap = {}
  for (const [name, value] of Object.entries(raw)) {
    const key = keyByName.get(name) ?? (keys.isKnown(name) ? otherNameKey(name) : name)
    tags[key] = value
  }
  return tags
}

export const isEmptyValue = (value: TagValue) => (Array.isArray(value) ? value : [value]).every(v => v === '')

/**
 * Vorbis comments to set for a write keyed by Graffiti's keys, and the names
 * to clear first (each key's own name only). An empty value removes the tag.
 */
export function toVorbis(tags: TagMap, keys: VorbisKeyTable): { set: TagMap; remove: string[] } {
  const set: TagMap = {}
  const remove = new Set<string>()
  for (const [key, value] of Object.entries(tags)) {
    const name = vorbisName(key, keys)
    if (!isEmptyValue(value)) set[name] = value
    remove.add(name)
  }
  return { set, remove: [...remove] }
}

// Parse `metaflac --with-filename --list --block-type=VORBIS_COMMENT f1 f2 …`.
// Each block reads:
//   <file>:METADATA block #N
//   <file>:  type: 4 (VORBIS_COMMENT)
//   <file>:  is last: …
//   <file>:  length: <bytes>
//   <file>:  vendor string: …
//   <file>:  comments: <count>
//   <file>:    comment[0]: KEY=value      (a value may run over several lines)
// A comment ends where "<file>:    comment[k+1]: " starts; the last one ends
// when the block's byte length is used up. Files without a block print
// nothing and get an empty map. Returns null if the output does not add up.
export function parseFlacCommentList(output: string, files: string[]): TagMap[] | null {
  const results: TagMap[] = files.map(() => ({}))
  const lines = output.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
  let i = 0
  let fi = 0
  while (i < lines.length) {
    while (fi < files.length && !lines[i].startsWith(`${files[fi]}:METADATA block #`)) fi++
    if (fi === files.length) return null
    const p = `${files[fi]}:`
    i++
    const field = (name: string): string | null => {
      const head = `${p}  ${name}: `
      return lines[i]?.startsWith(head) ? lines[i++].slice(head.length) : null
    }
    if (field('type') === null || field('is last') === null) return null
    const length = Number(field('length'))
    const vendor = field('vendor string')
    const count = Number(field('comments'))
    if (vendor === null || !Number.isInteger(length) || !Number.isInteger(count)) return null

    let used = 4 + bytes(vendor) + 4
    for (let k = 0; k < count; k++) {
      const head = `${p}    comment[${k}]: `
      if (!lines[i]?.startsWith(head)) return null
      let entry = lines[i++].slice(head.length)
      if (k < count - 1) {
        const nextHead = `${p}    comment[${k + 1}]: `
        while (i < lines.length && !lines[i].startsWith(nextHead)) entry += '\n' + lines[i++]
      } else {
        const want = length - used - 4
        while (bytes(entry) < want && i < lines.length) entry += '\n' + lines[i++]
      }
      used += 4 + bytes(entry)
      addVorbisComment(results[fi], entry)
    }
    if (used !== length) return null
  }
  return results
}

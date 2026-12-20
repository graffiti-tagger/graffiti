// Graffiti's keys to and from an MP3's ID3v2 frames. Each key of
// standardTags.ts has one home frame: the first frame of its kind (the first
// TIT2, the first COMM with no description...). Every other text, URL,
// comment or lyrics frame is a tag of its own, keyed by the frame (see
// id3Other), and a TXXX frame is a custom tag. Binary frames are not read.
import type { TagMap, TagValue } from './ITagDriver.js'
import {
  customName, id3Entries, id3Other, id3OtherKey, id3Spec, isId3TextId, isId3UrlId, isKnownKey,
  joinPeople, otherNameKey, peoplePairs, type Id3Other,
} from './standardTags.js'
import {
  describedFrame, langFrame, ownerFrame, readDescribed, readLang, readOwner, readText, readUrl,
  textFrame, urlFrame, type Id3Frame, type Id3Tag,
} from './id3Tag.js'

const sameName = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

const values = (value: TagValue | undefined): string[] =>
  (value === undefined ? [] : Array.isArray(value) ? value : [value]).filter(v => v !== '')

/** Whether two values hold the same non-empty strings, in order. */
export const sameValues = (a: TagValue | undefined, b: TagValue | undefined): boolean => {
  const x = values(a)
  const y = values(b)
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/** Values of a text frame: ID3v2.4 separates them with NUL. */
const textValues = (body: Buffer) => readText(body).split('\0')

// --- Finding a key's frame ---

const readable = (f: Id3Frame): f is Id3Frame & { body: Buffer } => f.body !== null

const firstOf = (frames: Id3Frame[], id: string) => frames.findIndex(f => f.id === id && readable(f))

const firstDescribed = (frames: Id3Frame[], id: 'TXXX' | 'WXXX', desc: string) =>
  frames.findIndex(f => f.id === id && readable(f) && sameName(readDescribed(id, f.body).desc, desc))

/** The first COMM or USLT with this description, in this language or any. */
const firstLang = (frames: Id3Frame[], id: 'COMM' | 'USLT', desc: string, lang?: string) =>
  frames.findIndex(f => {
    if (f.id !== id || !readable(f)) return false
    const l = readLang(f.body)
    return sameName(l.desc, desc) && (lang === undefined || sameName(l.lang, lang))
  })

const firstUfid = (frames: Id3Frame[], owner: string) =>
  frames.findIndex(f => f.id === 'UFID' && readable(f) && readOwner(f.body).owner === owner)

/** The date is TDRC; in a file with only TYER (ID3v2.3), TYER. */
const dateFrame = (frames: Id3Frame[]) => {
  const tdrc = firstOf(frames, 'TDRC')
  return tdrc >= 0 ? tdrc : firstOf(frames, 'TYER')
}

function otherFrame(frames: Id3Frame[], o: Id3Other): number {
  switch (o.kind) {
    case 'text': case 'url': return firstOf(frames, o.id)
    case 'wxxx': return firstDescribed(frames, 'WXXX', o.desc)
    case 'lang': return firstLang(frames, o.id, o.desc, o.lang)
  }
}

/** The key a frame would have as a tag of its own, if it is text. */
function otherOf(f: Id3Frame & { body: Buffer }): Id3Other | undefined {
  if (isId3TextId(f.id)) return { kind: 'text', id: f.id }
  if (isId3UrlId(f.id)) return { kind: 'url', id: f.id }
  if (f.id === 'WXXX') return { kind: 'wxxx', desc: readDescribed('WXXX', f.body).desc }
  if (f.id === 'COMM' || f.id === 'USLT') {
    const { desc, lang } = readLang(f.body)
    return { kind: 'lang', id: f.id, desc, lang }
  }
  return undefined
}

// --- Reading ---

/** A file's ID3 frames keyed by Graffiti's keys. */
export function readId3Tags(frames: Id3Frame[]): TagMap {
  const tags: TagMap = {}
  const used = new Set<number>()
  const add = (key: string, value: string | string[] | undefined) => {
    for (const v of values(value)) {
      const existing = tags[key]
      tags[key] = existing === undefined ? v : [...(Array.isArray(existing) ? existing : [existing]), v]
    }
  }
  const take = (i: number): Buffer | undefined => {
    if (i < 0) return undefined
    used.add(i)
    return frames[i].body ?? undefined
  }

  for (const [key, spec] of id3Entries) {
    switch (spec.kind) {
      case 'text': { const b = take(firstOf(frames, spec.id)); if (b) add(key, textValues(b)); break }
      case 'number': {
        // 0 means none: a total with no number is stored as 0/N
        const b = take(firstOf(frames, spec.id))
        const part = (b ? readText(b) : '').split('/')[spec.part]?.trim()
        if (part && Number(part) !== 0) add(key, part)
        break
      }
      case 'date': { const b = take(dateFrame(frames)); if (b) add(key, textValues(b)); break }
      case 'comment': { const b = take(firstLang(frames, 'COMM', '')); if (b) add(key, readLang(b).value); break }
      case 'lyrics': { const b = take(firstLang(frames, 'USLT', '')); if (b) add(key, readLang(b).value); break }
      case 'txxx': { const b = take(firstDescribed(frames, 'TXXX', spec.desc)); if (b) add(key, readDescribed('TXXX', b).value.split('\0')); break }
      case 'ufid': { const b = take(firstUfid(frames, spec.owner)); if (b) add(key, readOwner(b).data.toString('latin1')); break }
      case 'people': {
        const b = take(firstOf(frames, spec.id))
        for (const [role, name] of peoplePairs(b ? readText(b) : undefined)) {
          if (spec.role !== undefined) { if (role === spec.role) add(key, name) }
          // Picard's Vorbis form of a TMCL credit is "Name (instrument)"
          else add(key, role && role !== 'performer' ? `${name} (${role})` : name)
        }
        break
      }
    }
  }

  // Other TXXX frames are custom tags. One whose name would read as a known
  // key (TXXX:LYRICS, as older versions wrote it) is keyed otherNameKey(name),
  // next to the standard field. Every other text frame is keyed by the frame.
  const standard = id3Entries.flatMap(([, s]) => s.kind === 'txxx' ? [s.desc] : [])
  frames.forEach((f, i) => {
    if (used.has(i) || !readable(f)) return
    if (f.id === 'TXXX') {
      const { desc, value } = readDescribed('TXXX', f.body)
      if (standard.some(d => sameName(d, desc))) return
      const name = desc.toLowerCase()
      const key = isKnownKey(name, 'id3') ? otherNameKey(name) : name
      if (!(key in tags)) add(key, value.split('\0'))
      return
    }
    const other = otherOf(f)
    if (!other) return
    // Only a frame its key would write back to: not a second TIT2 or a
    // second COMM with the same description and language
    const key = id3OtherKey(other)
    if (key in tags || otherFrame(frames, other) !== i) return
    if (other.kind === 'text') add(key, textValues(f.body))
    else if (other.kind === 'url') add(key, readUrl(f.body))
    else if (other.kind === 'wxxx') add(key, readDescribed('WXXX', f.body).value)
    else add(key, readLang(f.body).value)
  })
  return tags
}

// --- Writing ---

/** Sets each key's frame in the tag; an empty value removes it. */
export function applyId3Tags(tag: Id3Tag, tags: TagMap): void {
  const { frames, version } = tag
  const first = (value: TagValue | undefined) => Array.isArray(value) ? value[0] : value
  // Replaces frame i (in place), removes it (frame null), or adds a frame (i < 0)
  const put = (i: number, frame: Id3Frame | null) => {
    if (i >= 0) { if (frame) frames[i] = frame; else frames.splice(i, 1) }
    else if (frame) frames.push(frame)
  }
  const textAt = (i: number) => i >= 0 && frames[i].body ? readText(frames[i].body!) : ''
  const setText = (id: string, vals: string[]) => put(firstOf(frames, id), vals.length ? textFrame(version, id, vals) : null)
  const setTxxx = (desc: string, vals: string[]) => {
    // Keep the name's case as found in the file (replaygain_track_gain...)
    const i = firstDescribed(frames, 'TXXX', desc)
    const found = i >= 0 ? readDescribed('TXXX', frames[i].body!).desc : desc
    put(i, vals.length ? describedFrame(version, 'TXXX', found, vals.join(version === 4 ? '\0' : '/')) : null)
  }
  const setLang = (i: number, id: 'COMM' | 'USLT', lang: string, desc: string, val: string | undefined) => {
    // Keep the language and description as found in the file
    const found = i >= 0 ? readLang(frames[i].body!) : { lang, desc }
    put(i, val ? langFrame(version, id, found.lang, found.desc, val) : null)
  }

  // Number and total share one frame: "n/total". A number given as "n/total"
  // sets the total too, unless the total is given on its own.
  const numbers: Partial<Record<'TRCK' | 'TPOS', Array<string | undefined>>> = {}
  const explicitTotal = new Set<string>()
  for (const [key, value] of Object.entries(tags)) {
    const spec = id3Spec(key)
    if (spec?.kind !== 'number') continue
    const parts = numbers[spec.id] ??= textAt(firstOf(frames, spec.id)).split('/').slice(0, 2)
    if (spec.part === 1) { parts[1] = first(value); explicitTotal.add(spec.id); continue }
    const [num, total] = (first(value) ?? '').split('/')
    parts[0] = num
    if (total && !explicitTotal.has(spec.id)) parts[1] = total
  }
  // ID3 has no form for a total alone, so that is written as 0/N, as M4A
  // stores it. Both empty removes the frame.
  const isSet = (v: string | undefined) => !!v && Number(v) !== 0
  for (const [id, [num, total]] of Object.entries(numbers)) {
    const value = isSet(total) ? `${isSet(num) ? num : '0'}/${total}` : isSet(num) ? num! : undefined
    setText(id, value ? [value] : [])
  }

  const people: Partial<Record<'TIPL' | 'TMCL', Array<[string, string]>>> = {}
  for (const [key, value] of Object.entries(tags)) {
    const vals = values(value)
    const val = vals[0]
    const spec = id3Spec(key)
    if (!spec) {
      const other = id3Other(key)
      if (other) setOther(other, vals)
      else setTxxx(customName(key), vals)
      continue
    }
    switch (spec.kind) {
      case 'text': setText(spec.id, vals); break
      case 'number': break
      case 'date': {
        const tdrc = firstOf(frames, 'TDRC')
        const tyer = firstOf(frames, 'TYER')
        const year = val?.match(/^\d{4}/)?.[0]
        if (tdrc < 0 && tyer >= 0) {
          // The date is in TYER (ID3v2.3): it keeps the year, and TDRC the
          // full date when there is more than a year
          put(tyer, val ? textFrame(version, 'TYER', [year ?? val]) : null)
          if (val && year && val !== year) put(-1, textFrame(version, 'TDRC', [val]))
        } else {
          put(tdrc, val ? textFrame(version, 'TDRC', [val]) : null)
          // A new date in an ID3v2.3 tag also goes to TYER, for v2.3 readers
          if (tdrc < 0 && version === 3 && year) put(-1, textFrame(version, 'TYER', [year]))
        }
        break
      }
      // A comment in English, lyrics in an unknown language ("XXX") with no
      // description, as Picard reads them
      case 'comment': setLang(firstLang(frames, 'COMM', ''), 'COMM', 'eng', '', val); break
      case 'lyrics': setLang(firstLang(frames, 'USLT', ''), 'USLT', 'XXX', '', val); break
      case 'txxx': setTxxx(spec.desc, vals); break
      case 'ufid': put(firstUfid(frames, spec.owner), val ? ownerFrame('UFID', spec.owner, Buffer.from(val, 'latin1')) : null); break
      case 'people': {
        const pairs = people[spec.id] ??= peoplePairs(textAt(firstOf(frames, spec.id)))
        if (spec.role !== undefined) {
          const role = spec.role
          const kept = pairs.filter(([r]) => r !== role)
          pairs.splice(0, pairs.length, ...kept, ...vals.map(v => [role, v] as [string, string]))
        } else {
          // "Name (instrument)" back to an instrument credit
          pairs.splice(0, pairs.length, ...vals.map(v => {
            const m = v.match(/^(.*\S)\s+\(([^()]+)\)$/)
            return (m ? [m[2], m[1]] : ['performer', v]) as [string, string]
          }))
        }
        break
      }
    }
  }
  for (const [id, pairs] of Object.entries(people)) {
    put(firstOf(frames, id), pairs.length ? textFrame(version, id, [joinPeople(pairs)]) : null)
  }

  function setOther(o: Id3Other, vals: string[]): void {
    const i = otherFrame(frames, o)
    const val = vals[0]
    switch (o.kind) {
      case 'text': put(i, vals.length ? textFrame(version, o.id, vals) : null); break
      case 'url': put(i, val ? urlFrame(o.id, val) : null); break
      case 'wxxx': {
        const desc = i >= 0 ? readDescribed('WXXX', frames[i].body!).desc : o.desc.toUpperCase()
        put(i, val ? describedFrame(version, 'WXXX', desc, val) : null)
        break
      }
      case 'lang': setLang(i, o.id, o.lang, o.desc.toUpperCase(), val); break
    }
  }
}

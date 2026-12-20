// Graffiti's keys to and from an MP3's ID3v2 frames. Each key of
// standardTags.ts owns the frames of its kind: every TIT2, every COMM with no
// description, every TXXX with its name... Their values are read in order;
// writing the key puts its value in the first of them and removes the rest,
// and removing the key removes them all. Every other text, URL, comment or
// lyrics frame is a tag of its own, keyed by the frame (see id3Other), and a
// TXXX frame is a custom tag. Binary frames are not read.
import type { TagMap, TagValue } from './ITagDriver.js'
import {
  customName, id3Entries, id3Other, id3OtherKey, id3Spec, isId3TextId, isId3UrlId, isKnownKey,
  joinPeople, otherNameKey, peoplePairs, type Id3Other, type Id3Spec,
} from './standardTags.js'
import {
  describedFrame, langFrame, ownerFrame, readDescribed, readLang, readOwner, readText, readUrl,
  textFrame, urlFrame, type Id3Frame, type Id3Tag, type Id3Version,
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

/**
 * Values of a text frame (or a TXXX value). ID3v2.4 separates them with NUL;
 * v2.3 has one value, and anything after its NUL is not part of it.
 */
const split = (text: string, version: Id3Version) => version === 4 ? text.split('\0') : [text.split('\0')[0]]

type Readable = Id3Frame & { body: Buffer }
const readable = (f: Id3Frame): f is Readable => f.body !== null
type Match = (f: Readable) => boolean

const byId = (id: string): Match => f => f.id === id
const txxxNamed = (desc: string): Match => f => f.id === 'TXXX' && sameName(readDescribed('TXXX', f.body).desc, desc)
const langNamed = (id: 'COMM' | 'USLT', desc: string, lang?: string): Match => f => {
  if (f.id !== id) return false
  const l = readLang(f.body)
  return sameName(l.desc, desc) && (lang === undefined || sameName(l.lang, lang))
}

/** The frames a key with this spec owns. The date is matched apart (dateFrames). */
function specMatch(spec: Exclude<Id3Spec, { kind: 'date' }>): Match {
  switch (spec.kind) {
    case 'text': case 'number': case 'people': return byId(spec.id)
    case 'comment': return langNamed('COMM', '')
    case 'lyrics': return langNamed('USLT', '')
    case 'txxx': return txxxNamed(spec.desc)
    case 'ufid': return f => f.id === 'UFID' && readOwner(f.body).owner === spec.owner
  }
}

function otherMatch(o: Id3Other): Match {
  switch (o.kind) {
    case 'text': case 'url': return byId(o.id)
    case 'wxxx': return f => f.id === 'WXXX' && sameName(readDescribed('WXXX', f.body).desc, o.desc)
    case 'lang': return langNamed(o.id, o.desc, o.lang)
  }
}

const indexes = (frames: Id3Frame[], match: Match) =>
  frames.flatMap((f, i) => readable(f) && match(f) ? [i] : [])

const has = (frames: Id3Frame[], id: string) => frames.some(f => f.id === id && readable(f))

// --- The date ---

// The date is TDRC in ID3v2.4, and TYER, TDAT (DDMM) and TIME (HHMM) in
// v2.3. A tag with only the other version's frames reads those. The other
// version's frames next to the date's own are tags of their own (name:tyer).
const DATE_FRAMES = ['TDRC', 'TYER', 'TDAT', 'TIME', 'TRDA']
const V23_DATE = ['TYER', 'TDAT', 'TIME']

/** The IDs of the frames that hold the date in this tag. */
function dateFrames(frames: Id3Frame[], version: Id3Version): string[] {
  const v24 = has(frames, 'TDRC') ? ['TDRC'] : []
  const v23 = has(frames, 'TYER') ? V23_DATE : []
  return version === 4 ? (v24.length ? v24 : v23) : (v23.length ? v23 : v24)
}

function readDate(frames: Id3Frame[], ids: string[], version: Id3Version): string[] {
  const text = (id: string) => {
    const f = frames.find(x => x.id === id && readable(x))
    return f ? split(readText(f.body!), version)[0].trim() : ''
  }
  if (ids[0] === 'TDRC') return indexes(frames, byId('TDRC')).flatMap(i => split(readText(frames[i].body!), version))
  const year = text('TYER')
  const day = text('TDAT').match(/^(\d\d)(\d\d)$/)
  const time = text('TIME').match(/^(\d\d)(\d\d)$/)
  if (!/^\d{4}$/.test(year) || !day) return [year]
  return [`${year}-${day[2]}-${day[1]}${time ? `T${time[1]}:${time[2]}` : ''}`]
}

// --- Reading ---

/** A file's ID3 frames keyed by Graffiti's keys. */
export function readId3Tags(frames: Id3Frame[], version: Id3Version): TagMap {
  const tags: TagMap = {}
  const used = new Set<number>()
  const add = (key: string, value: string | string[] | undefined) => {
    for (const v of values(value)) {
      const existing = tags[key]
      tags[key] = existing === undefined ? v : [...(Array.isArray(existing) ? existing : [existing]), v]
    }
  }
  const take = (match: Match): Readable[] => indexes(frames, match).map(i => { used.add(i); return frames[i] as Readable })

  for (const [key, spec] of id3Entries) {
    if (spec.kind === 'date') {
      const ids = dateFrames(frames, version)
      take(f => ids.includes(f.id))
      if (ids.length) add(key, readDate(frames, ids, version))
      continue
    }
    const found = take(specMatch(spec))
    switch (spec.kind) {
      case 'text': for (const f of found) add(key, split(readText(f.body), version)); break
      case 'number': {
        // 0 means none: a total with no number is stored as 0/N
        const part = (found[0] ? split(readText(found[0].body), version)[0] : '').split('/')[spec.part]?.trim()
        if (part && Number(part) !== 0) add(key, part)
        break
      }
      case 'comment': case 'lyrics': for (const f of found) add(key, readLang(f.body).value); break
      case 'txxx': for (const f of found) add(key, split(readDescribed('TXXX', f.body).value, version)); break
      case 'ufid': for (const f of found) add(key, readOwner(f.body).data.toString('latin1')); break
      case 'people':
        // Role/name pairs are NUL-separated in both versions
        for (const [role, name] of peoplePairs(found[0] ? readText(found[0].body) : undefined)) {
          if (spec.role !== undefined) { if (role === spec.role) add(key, name) }
          // Picard's Vorbis form of a TMCL credit is "Name (instrument)"
          else add(key, role && role !== 'performer' ? `${name} (${role})` : name)
        }
        break
    }
  }

  // Other TXXX frames are custom tags. One whose name would read as a known
  // key (TXXX:LYRICS, as older versions wrote it) is keyed otherNameKey(name),
  // next to the standard field. Every other text frame is keyed by the frame.
  frames.forEach((f, i) => {
    if (used.has(i) || !readable(f)) return
    if (f.id === 'TXXX') {
      const { desc, value } = readDescribed('TXXX', f.body)
      const name = desc.toLowerCase()
      add(isKnownKey(name, 'id3') ? otherNameKey(name) : name, split(value, version))
      return
    }
    const other = otherOf(f)
    if (!other) return
    const key = id3OtherKey(other)
    if (other.kind === 'text') add(key, split(readText(f.body), version))
    else if (other.kind === 'url') add(key, readUrl(f.body))
    else if (other.kind === 'wxxx') add(key, readDescribed('WXXX', f.body).value)
    else add(key, readLang(f.body).value)
  })
  return tags
}

/** The key a frame has as a tag of its own, if it is text. */
function otherOf(f: Readable): Id3Other | undefined {
  if (isId3TextId(f.id)) return { kind: 'text', id: f.id }
  if (isId3UrlId(f.id)) return { kind: 'url', id: f.id }
  if (f.id === 'WXXX') return { kind: 'wxxx', desc: readDescribed('WXXX', f.body).desc }
  if (f.id === 'COMM' || f.id === 'USLT') {
    const { desc, lang } = readLang(f.body)
    return { kind: 'lang', id: f.id, desc, lang }
  }
  return undefined
}

// --- Writing ---

/** Sets each key's frames in the tag; an empty value removes them all. */
export function applyId3Tags(tag: Id3Tag, tags: TagMap): void {
  const { version } = tag
  let frames = tag.frames
  const first = (value: TagValue | undefined) => Array.isArray(value) ? value[0] : value

  /**
   * Replaces the frames that match with next: next takes the place of the
   * first of them (or goes at the end), the others are removed.
   */
  const replace = (match: Match, next: Id3Frame[]) => {
    const at = indexes(frames, match)
    const out: Id3Frame[] = []
    frames.forEach((f, i) => {
      if (i === at[0]) out.push(...next)
      else if (!at.includes(i)) out.push(f)
    })
    if (at.length === 0) out.push(...next)
    frames = out
  }
  const found = (match: Match) => indexes(frames, match).map(i => frames[i] as Readable)
  const textAt = (id: string) => { const f = found(byId(id))[0]; return f ? split(readText(f.body), version)[0] : '' }
  const setTxxx = (desc: string, vals: string[]) => {
    // Keep the name's case as found in the file (replaygain_track_gain...)
    const name = found(txxxNamed(desc))[0]
    const d = name ? readDescribed('TXXX', name.body).desc : desc
    replace(txxxNamed(desc), vals.length ? [describedFrame(version, 'TXXX', d, vals.join(version === 4 ? '\0' : '/'))] : [])
  }
  /** One COMM or USLT per value, keeping the language and description of those it replaces. */
  const setLang = (match: Match, id: 'COMM' | 'USLT', lang: string, desc: string, vals: string[]) => {
    const old = found(match).map(f => readLang(f.body))
    replace(match, vals.map((v, i) => langFrame(version, id, old[i]?.lang ?? lang, old[i]?.desc ?? desc, v)))
  }

  // Number and total share one frame: "n/total". A number given as "n/total"
  // sets the total too, unless the total is given on its own.
  const numbers: Partial<Record<'TRCK' | 'TPOS', Array<string | undefined>>> = {}
  const explicitTotal = new Set<string>()
  for (const [key, value] of Object.entries(tags)) {
    const spec = id3Spec(key)
    if (spec?.kind !== 'number') continue
    const parts = numbers[spec.id] ??= textAt(spec.id).split('/').slice(0, 2)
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
    replace(byId(id), value ? [textFrame(version, id, [value])] : [])
  }

  const people: Partial<Record<'TIPL' | 'TMCL', Array<[string, string]>>> = {}
  for (const [key, value] of Object.entries(tags)) {
    const vals = values(value)
    const spec = id3Spec(key)
    if (!spec) {
      const other = id3Other(key)
      if (other) setOther(other, vals)
      else setTxxx(customName(key), vals)
      continue
    }
    switch (spec.kind) {
      case 'text': replace(byId(spec.id), vals.length ? [textFrame(version, spec.id, vals)] : []); break
      case 'number': break
      case 'date': setDate(vals); break
      // A comment in English, lyrics in an unknown language ("XXX") with no
      // description, as Picard reads them
      case 'comment': setLang(specMatch(spec), 'COMM', 'eng', '', vals); break
      case 'lyrics': setLang(specMatch(spec), 'USLT', 'XXX', '', vals); break
      case 'txxx': setTxxx(spec.desc, vals); break
      case 'ufid': replace(specMatch(spec), vals.map(v => ownerFrame('UFID', spec.owner, Buffer.from(v, 'latin1')))); break
      case 'people': {
        const pairs = people[spec.id] ??= peoplePairs(found(byId(spec.id))[0] ? readText(found(byId(spec.id))[0].body) : '')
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
    replace(byId(id), pairs.length ? [textFrame(version, id, [joinPeople(pairs)])] : [])
  }
  tag.frames = frames

  function setDate(vals: string[]): void {
    const val = vals[0]
    // Removing the date removes every frame that holds one
    if (!val) { replace(f => DATE_FRAMES.includes(f.id), []); return }
    const own = dateFrames(frames, version)
    const holds = (f: Readable) => own.includes(f.id)
    if (version === 4) {
      // Into TDRC, where the date was (TYER... in a tag without TDRC)
      replace(own.length ? holds : byId('TDRC'), [textFrame(4, 'TDRC', vals)])
      return
    }
    const m = vals.length > 1 ? null : val.match(/^(\d{4})(?:-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d))?)?$/)
    // More than one date, or one TYER can't hold, goes to TYER as it is
    const next = !m ? [textFrame(3, 'TYER', vals)] : [
      textFrame(3, 'TYER', [m[1]]),
      ...(m[2] ? [textFrame(3, 'TDAT', [m[3] + m[2]])] : []),
      ...(m[4] ? [textFrame(3, 'TIME', [m[4] + m[5]])] : []),
    ]
    // TDAT and TIME go with TYER, even where the date was in TDRC
    replace(f => holds(f) || V23_DATE.includes(f.id), next)
  }

  function setOther(o: Id3Other, vals: string[]): void {
    const match = otherMatch(o)
    switch (o.kind) {
      case 'text': replace(match, vals.length ? [textFrame(version, o.id, vals)] : []); break
      case 'url': replace(match, vals.map(v => urlFrame(o.id, v))); break
      case 'wxxx': {
        const old = found(match).map(f => readDescribed('WXXX', f.body).desc)
        replace(match, vals.map((v, i) => describedFrame(version, 'WXXX', old[i] ?? o.desc.toUpperCase(), v)))
        break
      }
      case 'lang': setLang(match, o.id, o.lang, o.desc.toUpperCase(), vals); break
    }
  }
}

// An ID3v2 tag in another version (2.3 <-> 2.4), for the tag format
// preference (tagFormats.ts). The conversion is frame by frame, so every
// frame keeps its description (in its case), language and values; only what
// the other version can't hold changes, and each such change is listed:
//
// - Text: ID3v2.4's UTF-8 and UTF-16BE become UTF-16 in 2.3. Several values
//   in one frame become one, joined with "/" as Picard (mutagen) writes them
//   (listed: the join can't be undone)
//   for 2.3 (listed). 2.3's text is valid in 2.4 as it is.
// - The date: TDRC <-> TYER, TDAT, TIME; TDOR <-> TORY; IPLS <-> TIPL and
//   TMCL. A TDRC or TDOR 2.3 can't hold (a month with no day, a full original
//   date) is kept as it is (listed).
// - ID3v2.4 frames ID3v2.3 has no frame for (TDRL, TSST, TMOO, TIPL, TMCL...)
//   are kept as they are: most readers, Picard among them, read them in 2.3
//   too (listed). Graffiti reads them there as well.
// - Frames the other version has no place for at all (RVA2, EQU2, ASPI,
//   SEEK, SIGN in 2.3; TRDA, TSIZ, RVAD, EQUA in 2.4), chapters (CHAP, CTOC:
//   their sub-frames are not converted), and frames whose text
//   encoding 2.3 lacks that can't be re-encoded here (GEOB, SYLT, USER...),
//   are returned in notMoved: the caller does not convert such a tag unless
//   the user accepts their loss.
// Every frame's flags are cleared: their bits mean different things in the
// two versions, and the body is stored as read (decompressed, not
// unsynchronised).
import { isId3TextId } from './standardTags.js'
import { decode, encode, splitAtNul, type Id3Frame, type Id3Tag, type Id3Version } from './id3Tag.js'

export interface Id3Conversion {
  tag: Id3Tag
  /** What changed in a way the other version can't avoid, one line each. */
  lossy: string[]
  /** Frames the other version can't hold (frame IDs). */
  notMoved: string[]
}

/** Why a tag can't be converted at all, or null. */
export function id3ConvertProblem(tag: Id3Tag): string | null {
  if (tag.problem) return tag.problem
  const unreadable = tag.frames.find(f => f.body === null)
  return unreadable ? `its ${unreadable.id} frame is encrypted or can't be read` : null
}

const frame = (id: string, body: Buffer): Id3Frame => ({ id, flags: Buffer.alloc(2), stored: body, body })

/** ID3v2.4 frames 2.3 has no frame for, kept as they are. */
const V24_TEXT_KEPT = new Set(['TDRL', 'TSST', 'TMOO', 'TPRO', 'TIPL', 'TMCL', 'TDEN', 'TDTG'])
/** Sort frames iTunes and Picard write in 2.3 too: kept, nothing to say. */
const SORT_FRAMES = new Set(['TSOA', 'TSOP', 'TSOT'])
const V24_ONLY = new Set(['RVA2', 'EQU2', 'ASPI', 'SEEK', 'SIGN'])
const V23_ONLY = new Set(['TRDA', 'TSIZ', 'RVAD', 'EQUA'])
/** Frames with a text encoding byte this converter does not re-encode. */
const ENCODED_OTHER = new Set(['GEOB', 'SYLT', 'USER', 'OWNE', 'COMR'])
/** How a join for ID3v2.3 is listed: it can't be undone. */
const JOIN_NOTE = 'joined into one with "/": ID3v2.3 holds one value per frame, and the join can\'t be split back (a value may hold "/")'

/**
 * Frames that hold frames (chapters, their table of contents): their
 * sub-frames would need converting too, which this does not do.
 */
const NESTED = new Set(['CHAP', 'CTOC'])

/** TIPL roles (Picard's); other roles in IPLS are musicians (TMCL). */
const TIPL_ROLES = new Set(['arranger', 'engineer', 'producer', 'dj-mix', 'mix'])

/** The values of a text frame. */
function textValues(body: Buffer): string[] {
  const parts = decode(body[0], body.subarray(1)).split('\0')
  while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** A text frame body in v2.3: Latin-1 when it fits, else UTF-16. */
function v23Text(s: string): Buffer {
  if (/^[\x00-\xff]*$/.test(s)) return Buffer.concat([Buffer.from([0]), Buffer.from(s, 'latin1')])
  const { enc, bytes } = encode(3, s)
  return Buffer.concat([Buffer.from([enc]), bytes])
}

/** "described" bodies (TXXX, WXXX, COMM, USLT, APIC...): the encoded string at `at`, up to its NUL. */
function splitEncoded(enc: number, b: Buffer): { text: string; rest: Buffer } {
  const [head, rest] = splitAtNul(enc, b)
  return { text: decode(enc, head), rest }
}

/** The tag in another version. Throws when the tag can't be read in full (id3ConvertProblem). */
export function convertId3(tag: Id3Tag, to: Id3Version): Id3Conversion {
  const problem = id3ConvertProblem(tag)
  if (problem) throw new Error(`The ID3 tag can't be converted: ${problem}`)
  const lossy: string[] = []
  const notMoved: string[] = []
  const frames = to === 3 ? toV23(tag.frames, lossy, notMoved) : toV24(tag.frames, notMoved)
  return { tag: { version: to, frames, size: tag.size }, lossy, notMoved }
}

function toV23(input: Id3Frame[], lossy: string[], notMoved: string[]): Id3Frame[] {
  const out: Id3Frame[] = []
  const has = (id: string) => input.some(f => f.id === id)
  for (const f of input) {
    const body = f.body!
    const enc = body[0]
    if (V24_ONLY.has(f.id) || NESTED.has(f.id)) { notMoved.push(f.id); continue }
    if (f.id === 'TDRC') {
      const values = textValues(body)
      const m = values.length === 1 ? values[0].match(/^(\d{4})(?:-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::\d\d)?)?)?$/) : null
      if (!m || has('TYER')) {
        out.push(frame('TDRC', enc === 3 || enc === 2 ? v23Text(values.join('/')) : body))
        lossy.push(`TDRC "${values.join('; ')}" kept as it is: ID3v2.3 has no frame for such a date`)
        continue
      }
      out.push(frame('TYER', v23Text(m[1])))
      if (m[2]) out.push(frame('TDAT', v23Text(`${m[3]}${m[2]}`)))
      if (m[4]) out.push(frame('TIME', v23Text(`${m[4]}${m[5]}`)))
      if (/:\d\d:\d\d$/.test(values[0])) lossy.push(`TDRC "${values[0]}": ID3v2.3 holds the time without seconds`)
      continue
    }
    if (f.id === 'TDOR') {
      const values = textValues(body)
      if (values.length === 1 && /^\d{4}$/.test(values[0]) && !has('TORY')) { out.push(frame('TORY', v23Text(values[0]))); continue }
      out.push(frame('TDOR', enc === 3 || enc === 2 ? v23Text(values.join('/')) : body))
      lossy.push(`TDOR "${values.join('; ')}" kept as it is: ID3v2.3's TORY holds a year only`)
      continue
    }
    if (f.id === 'TXXX') {
      const { text: desc, rest } = splitEncoded(enc, body.subarray(1))
      const values = decode(enc, rest).split('\0')
      while (values.length > 1 && values[values.length - 1] === '') values.pop()
      if (values.length > 1) lossy.push(`TXXX:${desc}: ${values.length} values ${JOIN_NOTE}`)
      if (enc <= 1 && values.length <= 1) { out.push(frame('TXXX', body)); continue }
      const d = encode(3, desc)
      const v = encode(3, values.join('/'))
      out.push(frame('TXXX', Buffer.concat([Buffer.from([d.enc]), d.bytes, Buffer.alloc(2), v.bytes])))
      continue
    }
    if (isId3TextId(f.id)) {
      const values = textValues(body)
      const pairs = f.id === 'TIPL' || f.id === 'TMCL'
      if (V24_TEXT_KEPT.has(f.id)) lossy.push(`${f.id} kept as it is: it is not part of ID3v2.3, though most players read it`)
      if (!pairs && values.length > 1) lossy.push(`${f.id}: ${values.length} values ${JOIN_NOTE}`)
      if (enc <= 1 && (pairs || values.length <= 1)) { out.push(frame(f.id, body)); continue }
      out.push(frame(f.id, v23Text(values.join(pairs ? '\0' : '/'))))
      continue
    }
    if ((f.id === 'COMM' || f.id === 'USLT') && (enc === 2 || enc === 3)) {
      const { text: desc, rest } = splitEncoded(enc, body.subarray(4))
      const values = decode(enc, rest).split('\0')
      while (values.length > 1 && values[values.length - 1] === '') values.pop()
      if (values.length > 1) {
        lossy.push(`${f.id}${desc ? `:${desc}` : ''}: ${values.length} values, ID3v2.3 holds one; dropped: ${values.slice(1).map(v => `"${v}"`).join(', ')}`)
      }
      const { enc: e, bytes } = encode(3, `${desc}\0${values[0]}`)
      out.push(frame(f.id, Buffer.concat([Buffer.from([e]), body.subarray(1, 4), bytes])))
      continue
    }
    if (f.id === 'WXXX' && (enc === 2 || enc === 3)) {
      const { text: desc, rest } = splitEncoded(enc, body.subarray(1))
      const d = encode(3, desc)
      out.push(frame('WXXX', Buffer.concat([Buffer.from([d.enc]), d.bytes, Buffer.alloc(2), rest])))
      continue
    }
    if (f.id === 'APIC' && (enc === 2 || enc === 3)) {
      const mimeEnd = body.indexOf(0, 1)
      if (mimeEnd < 0) { notMoved.push('APIC'); continue }
      const { text: desc, rest } = splitEncoded(enc, body.subarray(mimeEnd + 2))
      const d = encode(3, desc)
      out.push(frame('APIC', Buffer.concat([Buffer.from([d.enc]), body.subarray(1, mimeEnd + 2), d.bytes, Buffer.alloc(2), rest])))
      continue
    }
    if (ENCODED_OTHER.has(f.id) && (enc === 2 || enc === 3)) { notMoved.push(f.id); continue }
    if (SORT_FRAMES.has(f.id)) { out.push(frame(f.id, body)); continue }
    out.push(frame(f.id, body))
  }
  return out
}

function toV24(input: Id3Frame[], notMoved: string[]): Id3Frame[] {
  const out: Id3Frame[] = []
  const text = (id: string) => { const f = input.find(x => x.id === id); return f ? textValues(f.body!)[0].trim() : null }
  const year = text('TYER')
  const day = text('TDAT')?.match(/^(\d\d)(\d\d)$/)
  const time = text('TIME')?.match(/^(\d\d)(\d\d)$/)
  const dateOk = !input.some(f => f.id === 'TDRC') && year !== null && /^\d{4}$/.test(year)
    && (text('TDAT') === null || !!day) && (text('TIME') === null || (!!time && !!day))
  for (const f of input) {
    const body = f.body!
    if (V23_ONLY.has(f.id) || NESTED.has(f.id)) { notMoved.push(f.id); continue }
    if (f.id === 'TYER' || f.id === 'TDAT' || f.id === 'TIME') {
      if (!dateOk) { notMoved.push(f.id); continue }
      if (f.id !== 'TYER') continue
      const value = `${year}${day ? `-${day[2]}-${day[1]}` : ''}${time ? `T${time[1]}:${time[2]}` : ''}`
      out.push(frame('TDRC', Buffer.concat([Buffer.from([0]), Buffer.from(value, 'latin1')])))
      continue
    }
    if (f.id === 'TORY') {
      if (input.some(x => x.id === 'TDOR')) { notMoved.push('TORY'); continue }
      out.push(frame('TDOR', body))
      continue
    }
    if (f.id === 'IPLS') {
      const parts = textValues(body)
      // Pairs of role and name; anything else can't be told apart
      if (parts.length < 2 || parts.length % 2) { notMoved.push('IPLS'); continue }
      const tipl: string[] = []
      const tmcl: string[] = []
      for (let i = 0; i + 1 < parts.length; i += 2) (TIPL_ROLES.has(parts[i].toLowerCase()) ? tipl : tmcl).push(parts[i], parts[i + 1])
      const enc = (s: string) => { const e = encode(4, s); return Buffer.concat([Buffer.from([e.enc]), e.bytes]) }
      if (tipl.length) out.push(frame('TIPL', enc(tipl.join('\0'))))
      if (tmcl.length) out.push(frame('TMCL', enc(tmcl.join('\0'))))
      continue
    }
    out.push(frame(f.id, body))
  }
  return out
}

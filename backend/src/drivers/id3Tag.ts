// Reads and writes an MP3's ID3v2 tag as a list of frames. A frame Graffiti
// doesn't change keeps its bytes (ID, flags and body), whatever its kind, so
// frames it can't read (PRIV, GEOB, APIC, encrypted frames...) stay as they
// were. The tag keeps its version (2.3 or 2.4); an ID3v2.2 tag becomes 2.3,
// frame by frame. A tag that can't be read in full (a frame that runs past
// the end, bytes that aren't frames or padding, a size larger than the file)
// is not written: parseId3 says why in problem.
import { inflateSync } from 'zlib'

export type Id3Version = 3 | 4

export interface Id3Frame {
  id: string
  /** The two flag bytes, as in the file */
  flags: Buffer
  /** The body as stored in the file */
  stored: Buffer
  /** The body to read: unsynchronised, decompressed. null if encrypted or unreadable */
  body: Buffer | null
}

export interface Id3Tag {
  version: Id3Version
  frames: Id3Frame[]
  /** Bytes the tag takes at the start of the file (0 when there is none) */
  size: number
  /** Why the tag can't be written back without losing part of it */
  problem?: string
}

const synchsafe = (b: Buffer, at: number) =>
  ((b[at] & 0x7f) << 21) | ((b[at + 1] & 0x7f) << 14) | ((b[at + 2] & 0x7f) << 7) | (b[at + 3] & 0x7f)

const toSynchsafe = (n: number) =>
  Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f])

/** Undoes unsynchronisation: FF 00 becomes FF. */
function resync(b: Buffer): Buffer {
  const out: number[] = []
  for (let i = 0; i < b.length; i++) {
    out.push(b[i])
    if (b[i] === 0xff && b[i + 1] === 0x00) i++
  }
  return Buffer.from(out)
}

const isFrameId = (s: string) => /^[A-Z0-9]{4}$/.test(s)
const allZero = (b: Buffer) => b.every(x => x === 0)

function readBody(version: Id3Version, flags: Buffer, stored: Buffer): Buffer | null {
  let body = stored
  try {
    if (version === 4) {
      const f = flags[1]
      if (f & 0x04) return null // encrypted
      const skip = (f & 0x40 ? 1 : 0) + (f & 0x01 ? 4 : 0) // group ID, data length
      body = body.subarray(skip)
      if (f & 0x02) body = resync(body)
      if (f & 0x08) body = inflateSync(body)
    } else {
      const f = flags[1]
      if (f & 0x40) return null // encrypted
      const skip = (f & 0x80 ? 4 : 0) + (f & 0x20 ? 1 : 0) // decompressed size, group ID
      body = body.subarray(skip)
      if (f & 0x80) body = inflateSync(body)
    }
  } catch {
    return null
  }
  return body
}

interface Parsed { frames: Id3Frame[]; clean: boolean; end: number }

/**
 * The frames in data, up to the first that can't be read. clean: everything
 * after them is zero padding. syncsafeSizes: frame sizes as ID3v2.4 has them;
 * iTunes wrote v2.4 tags with plain sizes, as in v2.3.
 */
function parseFrames(version: Id3Version, data: Buffer, syncsafeSizes: boolean, tagUnsync: boolean): Parsed {
  const frames: Id3Frame[] = []
  let at = 0
  while (at + 10 <= data.length) {
    const id = data.toString('latin1', at, at + 4)
    if (!isFrameId(id)) break
    const size = syncsafeSizes ? synchsafe(data, at + 4) : data.readUInt32BE(at + 4)
    if (syncsafeSizes && data.subarray(at + 4, at + 8).some(b => b & 0x80)) break
    if (at + 10 + size > data.length) break
    const flags = Buffer.from(data.subarray(at + 8, at + 10))
    let stored: Buffer = Buffer.from(data.subarray(at + 10, at + 10 + size))
    // A v2.4 tag marked unsynchronised as a whole, with frames that don't
    // say so themselves: keep those frames' bytes without it, as the new
    // tag isn't marked
    if (version === 4 && tagUnsync && !(flags[1] & 0x02)) stored = resync(stored)
    frames.push({ id, flags, stored, body: readBody(version, flags, stored) })
    at += 10 + size
  }
  return { frames, clean: allZero(data.subarray(at)), end: at }
}

// ID3v2.2 frame IDs and the v2.3 frames they become (as mutagen maps them).
// PIC's body changes too; the others are the same in both.
const V22: Record<string, string> = {
  TT1: 'TIT1', TT2: 'TIT2', TT3: 'TIT3', TP1: 'TPE1', TP2: 'TPE2', TP3: 'TPE3', TP4: 'TPE4',
  TCM: 'TCOM', TXT: 'TEXT', TLA: 'TLAN', TCO: 'TCON', TAL: 'TALB', TPA: 'TPOS', TRK: 'TRCK',
  TRC: 'TSRC', TYE: 'TYER', TDA: 'TDAT', TIM: 'TIME', TRD: 'TRDA', TMT: 'TMED', TFT: 'TFLT',
  TBP: 'TBPM', TCR: 'TCOP', TPB: 'TPUB', TEN: 'TENC', TSS: 'TSSE', TOF: 'TOFN', TLE: 'TLEN',
  TSI: 'TSIZ', TDY: 'TDLY', TKE: 'TKEY', TOT: 'TOAL', TOA: 'TOPE', TOL: 'TOLY', TOR: 'TORY',
  TXX: 'TXXX', TCP: 'TCMP', TST: 'TSOT', TSA: 'TSOA', TSP: 'TSOP', TS2: 'TSO2', TSC: 'TSOC',
  GP1: 'GRP1', MVN: 'MVNM', MVI: 'MVIN',
  WAF: 'WOAF', WAR: 'WOAR', WAS: 'WOAS', WCM: 'WCOM', WCP: 'WCOP', WPB: 'WPUB', WXX: 'WXXX',
  IPL: 'IPLS', MCI: 'MCDI', ETC: 'ETCO', MLL: 'MLLT', STC: 'SYTC', ULT: 'USLT', SLT: 'SYLT',
  COM: 'COMM', RVA: 'RVAD', EQU: 'EQUA', REV: 'RVRB', GEO: 'GEOB', CNT: 'PCNT', POP: 'POPM',
  BUF: 'RBUF', CRA: 'AENC', UFI: 'UFID', PIC: 'APIC',
}
const PIC_MIME: Record<string, string> = { JPG: 'image/jpeg', PNG: 'image/png', GIF: 'image/gif', BMP: 'image/bmp' }

/** ID3v2.2 frames as v2.3 frames; problem names a frame that has no v2.3 form. */
function parseV22(data: Buffer): { frames: Id3Frame[]; problem?: string } {
  const frames: Id3Frame[] = []
  let problem: string | undefined
  let at = 0
  while (at + 6 <= data.length && /^[A-Z0-9]{3}$/.test(data.toString('latin1', at, at + 3))) {
    const old = data.toString('latin1', at, at + 3)
    const size = data.readUIntBE(at + 3, 3)
    if (at + 6 + size > data.length) break
    let body: Buffer = Buffer.from(data.subarray(at + 6, at + 6 + size))
    at += 6 + size
    const id = V22[old]
    // Read on, but don't write: the frame would be lost
    if (!id) { problem ??= `its ID3v2.2 frame ${old} has no ID3v2.3 form`; continue }
    if (old === 'PIC') {
      const format = body.toString('latin1', 1, 4).toUpperCase()
      const mime = PIC_MIME[format] ?? `image/${format.toLowerCase()}`
      body = Buffer.concat([body.subarray(0, 1), Buffer.from(`${mime}\0`, 'latin1'), body.subarray(4)])
    }
    frames.push({ id, flags: Buffer.alloc(2), stored: body, body })
  }
  if (!allZero(data.subarray(at))) problem ??= 'part of its ID3v2.2 tag can\'t be read'
  return { frames, problem }
}

/** Where the frames start after a v2.3 or v2.4 extended header; -1 if unclear. */
function extendedHeaderEnd(version: Id3Version, data: Buffer): number {
  if (data.length < 4) return -1
  const startsFrames = (at: number) => at <= data.length && (isFrameId(data.toString('latin1', at, at + 4)) || allZero(data.subarray(at)))
  const v24 = synchsafe(data, 0)
  const v23 = 4 + data.readUInt32BE(0)
  // Some taggers write a v2.3-style extended header into a v2.4 tag
  const tries = version === 4 ? [v24, v23] : [v23]
  return tries.find(at => at >= 6 && startsFrames(at)) ?? -1
}

/**
 * The ID3v2 tag at the start of a file; an empty v2.4 tag if there is none.
 * What can be read is read. problem says why the tag can't be written back
 * without losing something: Graffiti refuses to write then.
 */
export function parseId3(file: Buffer): Id3Tag {
  if (file.length < 10 || file.toString('latin1', 0, 3) !== 'ID3') return { version: 4, frames: [], size: 0 }
  const major = file[3]
  const flags = file[5]
  if (major < 2 || major > 4) return { version: 4, frames: [], size: 0, problem: `it has an ID3v2.${major} tag, which Graffiti can't read` }
  if (file.subarray(6, 10).some(b => b & 0x80)) return { version: 4, frames: [], size: 0, problem: 'its ID3 tag header is damaged' }
  const declared = synchsafe(file, 6)
  const size = 10 + declared + (major === 4 && flags & 0x10 ? 10 : 0) // footer
  const problems: string[] = []
  if (size > file.length) problems.push('its ID3 tag says it is larger than the file')
  let data = file.subarray(10, Math.min(10 + declared, file.length))
  // v2.2 and v2.3 unsynchronise the whole tag; v2.4 marks each frame
  if (major < 4 && flags & 0x80) data = resync(data)

  if (major === 2) {
    if (flags & 0x40) return { version: 3, frames: [], size, problem: 'its ID3v2.2 tag is compressed' }
    const { frames, problem } = parseV22(data)
    if (problem) problems.push(problem)
    return { version: 3, frames, size, problem: problems[0] }
  }

  const version = major as Id3Version
  if (flags & 0x40) {
    const end = extendedHeaderEnd(version, data)
    if (end < 0) return { version, frames: [], size, problem: 'its ID3 extended header can\'t be read' }
    data = data.subarray(end)
  }
  const tagUnsync = !!(flags & 0x80)
  // v2.4 as the standard has it first; then as some taggers write it: frame
  // sizes that aren't syncsafe (iTunes), the whole tag unsynchronised as in
  // v2.3. The first reading that accounts for every byte is used.
  const tries: Array<() => Parsed> = version === 3 ? [() => parseFrames(3, data, false, false)] : [
    () => parseFrames(4, data, true, tagUnsync),
    () => parseFrames(4, data, false, tagUnsync),
    ...(tagUnsync ? [() => parseFrames(4, resync(data), true, false), () => parseFrames(4, resync(data), false, false)] : []),
  ]
  let parsed = tries[0]()
  for (const next of tries.slice(1)) {
    if (parsed.clean) break
    const other = next()
    if (other.clean || other.frames.length > parsed.frames.length) parsed = other
  }
  if (!parsed.clean) problems.push('part of its ID3 tag can\'t be read')
  return { version, frames: parsed.frames, size, problem: problems[0] }
}

/** Throws if writing this tag back would lose part of the old one. */
export function assertWritable(tag: Id3Tag, filePath: string): void {
  if (tag.problem) throw new Error(`Not writing tags to ${filePath}: ${tag.problem}. The file was not changed.`)
}

/**
 * The file with its tag replaced by one holding these frames. The tag keeps
 * the old one's size when the frames fit, so the audio does not move.
 */
export function buildId3File(file: Buffer, tag: Id3Tag): Buffer {
  const frames = Buffer.concat(tag.frames.map(f => {
    const size = tag.version === 4 ? toSynchsafe(f.stored.length) : Buffer.alloc(4)
    if (tag.version === 3) size.writeUInt32BE(f.stored.length)
    return Buffer.concat([Buffer.from(f.id, 'latin1'), size, f.flags, f.stored])
  }))
  const oldBody = tag.size - 10
  const bodySize = frames.length <= oldBody ? oldBody : frames.length
  const header = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, tag.version, 0, 0]), toSynchsafe(bodySize)])
  return Buffer.concat([header, frames, Buffer.alloc(bodySize - frames.length), file.subarray(tag.size)])
}

// --- Frame bodies ---

const UTF16_BOM = Buffer.from([0xff, 0xfe])

/** Encodes text in UTF-8 (v2.4) or UTF-16 (v2.3), as the encoding byte and the bytes. */
export function encode(version: Id3Version, s: string): { enc: number; bytes: Buffer } {
  if (version === 4) return { enc: 3, bytes: Buffer.from(s, 'utf8') }
  // v2.3 has one BOM for the whole string; each NUL-separated part gets its own
  return { enc: 1, bytes: Buffer.concat(s.split('\0').flatMap((part, i) => [
    ...(i > 0 ? [Buffer.alloc(2)] : []), UTF16_BOM, Buffer.from(part, 'utf16le')])) }
}

const nul = (enc: number) => Buffer.alloc(enc === 1 || enc === 2 ? 2 : 1)

const newFrame = (id: string, body: Buffer): Id3Frame => ({ id, flags: Buffer.alloc(2), stored: body, body })

export function textFrame(version: Id3Version, id: string, values: string[]): Id3Frame {
  // ID3v2.4 separates values with NUL. v2.3 has no form for more than one
  // value: they are joined with "/", as mutagen and Picard do, so none is lost
  const { enc, bytes } = encode(version, values.join(version === 4 ? '\0' : '/'))
  return newFrame(id, Buffer.concat([Buffer.from([enc]), bytes]))
}

/** TXXX and WXXX: a description, then the value (WXXX's URL is Latin-1). */
export function describedFrame(version: Id3Version, id: 'TXXX' | 'WXXX', desc: string, value: string): Id3Frame {
  const d = encode(version, desc)
  const v = id === 'WXXX' ? Buffer.from(value, 'latin1') : encode(version, value).bytes
  return newFrame(id, Buffer.concat([Buffer.from([d.enc]), d.bytes, nul(d.enc), v]))
}

/** COMM and USLT: a language, a description, then the text. */
export function langFrame(version: Id3Version, id: 'COMM' | 'USLT', lang: string, desc: string, value: string): Id3Frame {
  const d = encode(version, desc)
  const l = Buffer.alloc(3, 0x20)
  l.write(lang.slice(0, 3), 'latin1')
  return newFrame(id, Buffer.concat([Buffer.from([d.enc]), l, d.bytes, nul(d.enc), encode(version, value).bytes]))
}

export const urlFrame = (id: string, url: string): Id3Frame => newFrame(id, Buffer.from(url, 'latin1'))

export const ownerFrame = (id: string, owner: string, data: Buffer): Id3Frame =>
  newFrame(id, Buffer.concat([Buffer.from(`${owner}\0`, 'latin1'), data]))

/** Decodes an encoded string; keeps NUL separators. */
export function decode(enc: number, b: Buffer): string {
  if (enc === 0) return b.toString('latin1')
  if (enc === 3) return b.toString('utf8')
  // UTF-16: every NUL-separated string may start with its own byte order mark
  const parts: string[] = []
  let bigEndian = enc === 2
  for (let i = 0; i < b.length;) {
    let j = i
    while (j + 1 < b.length && !(b[j] === 0 && b[j + 1] === 0)) j += 2
    let part = b.subarray(i, Math.min(j, b.length))
    if (part[0] === 0xff && part[1] === 0xfe) { bigEndian = false; part = part.subarray(2) }
    else if (part[0] === 0xfe && part[1] === 0xff) { bigEndian = true; part = part.subarray(2) }
    if (part.length % 2) part = part.subarray(0, part.length - 1)
    parts.push(bigEndian ? Buffer.from(part).swap16().toString('utf16le') : part.toString('utf16le'))
    i = j + 2
  }
  return parts.join('\0')
}

/** Splits b after its first encoded NUL: [before, after]. */
export function splitAtNul(enc: number, b: Buffer): [Buffer, Buffer] {
  const step = enc === 1 || enc === 2 ? 2 : 1
  for (let i = 0; i + step <= b.length; i += step) {
    if (b[i] === 0 && (step === 1 || b[i + 1] === 0)) return [b.subarray(0, i), b.subarray(i + step)]
  }
  return [b, Buffer.alloc(0)]
}

const trimNul = (s: string) => s.replace(/\0+$/, '')
const firstPart = (s: string) => s.split('\0')[0]

/** A text frame's value, with NUL separators kept and trailing NULs dropped. */
export function readText(body: Buffer): string {
  return body.length ? trimNul(decode(body[0], body.subarray(1))) : ''
}

/** TXXX and WXXX. A TXXX value keeps its NUL separators. */
export function readDescribed(id: string, body: Buffer): { desc: string; value: string } {
  if (!body.length) return { desc: '', value: '' }
  const [d, rest] = splitAtNul(body[0], body.subarray(1))
  const value = id === 'WXXX' ? firstPart(rest.toString('latin1')) : trimNul(decode(body[0], rest))
  return { desc: decode(body[0], d), value }
}

/** COMM and USLT; the text ends at its first NUL. */
export function readLang(body: Buffer): { lang: string; desc: string; value: string } {
  if (body.length < 4) return { lang: body.toString('latin1', 1), desc: '', value: '' }
  const [d, rest] = splitAtNul(body[0], body.subarray(4))
  return { lang: body.toString('latin1', 1, 4), desc: decode(body[0], d), value: firstPart(decode(body[0], rest)) }
}

export const readUrl = (body: Buffer): string => firstPart(body.toString('latin1'))

export function readOwner(body: Buffer): { owner: string; data: Buffer } {
  const i = body.indexOf(0)
  return i < 0 ? { owner: body.toString('latin1'), data: Buffer.alloc(0) } : { owner: body.toString('latin1', 0, i), data: body.subarray(i + 1) }
}

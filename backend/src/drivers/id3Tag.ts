// Reads and writes an MP3's ID3v2 tag as a list of frames. A frame Graffiti
// doesn't change keeps its bytes (ID, flags and body), whatever its kind, so
// frames it can't read (PRIV, GEOB, APIC, encrypted frames...) stay as they
// were. The tag keeps its version (2.3 or 2.4). An ID3v2.2 tag is converted
// to 2.3 by node-id3 first, as before; frames node-id3 can't read are lost
// there, as v2.2 frames can't go into a v2.3 tag as they are.
import { inflateSync } from 'zlib'
import NodeID3 from 'node-id3'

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

function parseFrames(version: Id3Version, data: Buffer): Id3Frame[] {
  const frames: Id3Frame[] = []
  for (let at = 0; at + 10 <= data.length;) {
    const id = data.toString('latin1', at, at + 4)
    if (!isFrameId(id)) break // padding, or the end of what can be read
    const size = version === 4 ? synchsafe(data, at + 4) : data.readUInt32BE(at + 4)
    if (at + 10 + size > data.length) break
    const flags = Buffer.from(data.subarray(at + 8, at + 10))
    const stored = Buffer.from(data.subarray(at + 10, at + 10 + size))
    frames.push({ id, flags, stored, body: readBody(version, flags, stored) })
    at += 10 + size
  }
  return frames
}

/** The ID3v2 tag at the start of a file; an empty v2.4 tag if there is none. */
export function parseId3(file: Buffer): Id3Tag {
  if (file.length < 10 || file.toString('latin1', 0, 3) !== 'ID3') return { version: 4, frames: [], size: 0 }
  const major = file[3]
  const flags = file[5]
  const size = 10 + synchsafe(file, 6) + (major === 4 && flags & 0x10 ? 10 : 0) // footer
  if (major === 2) {
    // node-id3 reads v2.2 frames under their v2.3 IDs
    const converted = NodeID3.create(NodeID3.read(file, { onlyRaw: true }) as Parameters<typeof NodeID3.create>[0])
    return { version: 3, frames: parseFrames(3, converted.subarray(10)), size }
  }
  if (major !== 3 && major !== 4) return { version: 4, frames: [], size: 0 }
  const version = major as Id3Version
  let data = file.subarray(10, 10 + synchsafe(file, 6))
  // v2.3 unsynchronises the whole tag; v2.4 marks each frame instead
  if (version === 3 && flags & 0x80) data = resync(data)
  if (flags & 0x40) {
    const ext = version === 4 ? synchsafe(data, 0) : 4 + data.readUInt32BE(0)
    data = data.subarray(ext)
  }
  return { version, frames: parseFrames(version, data), size }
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
function encode(version: Id3Version, s: string): { enc: number; bytes: Buffer } {
  if (version === 4) return { enc: 3, bytes: Buffer.from(s, 'utf8') }
  // v2.3 has one BOM for the whole string; each NUL-separated part gets its own
  return { enc: 1, bytes: Buffer.concat(s.split('\0').flatMap((part, i) => [
    ...(i > 0 ? [Buffer.alloc(2)] : []), UTF16_BOM, Buffer.from(part, 'utf16le')])) }
}

const nul = (enc: number) => Buffer.alloc(enc === 1 || enc === 2 ? 2 : 1)

const newFrame = (id: string, body: Buffer): Id3Frame => ({ id, flags: Buffer.alloc(2), stored: body, body })

export function textFrame(version: Id3Version, id: string, values: string[]): Id3Frame {
  // ID3v2.4 separates values with NUL; v2.3 has no form for that, so "/"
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
function decode(enc: number, b: Buffer): string {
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
function splitAtNul(enc: number, b: Buffer): [Buffer, Buffer] {
  const step = enc === 1 || enc === 2 ? 2 : 1
  for (let i = 0; i + step <= b.length; i += step) {
    if (b[i] === 0 && (step === 1 || b[i + 1] === 0)) return [b.subarray(0, i), b.subarray(i + step)]
  }
  return [b, Buffer.alloc(0)]
}

const trimNul = (s: string) => s.replace(/\0+$/, '')

/** A text frame's value, with NUL separators kept and trailing NULs dropped. */
export function readText(body: Buffer): string {
  return trimNul(decode(body[0], body.subarray(1)))
}

export function readDescribed(id: string, body: Buffer): { desc: string; value: string } {
  const [d, rest] = splitAtNul(body[0], body.subarray(1))
  const value = id === 'WXXX' ? trimNul(rest.toString('latin1')) : trimNul(decode(body[0], rest))
  return { desc: decode(body[0], d), value }
}

export function readLang(body: Buffer): { lang: string; desc: string; value: string } {
  const [d, rest] = splitAtNul(body[0], body.subarray(4))
  return { lang: body.toString('latin1', 1, 4), desc: decode(body[0], d), value: trimNul(decode(body[0], rest)) }
}

export const readUrl = (body: Buffer): string => trimNul(body.toString('latin1'))

export function readOwner(body: Buffer): { owner: string; data: Buffer } {
  const i = body.indexOf(0)
  return i < 0 ? { owner: body.toString('latin1'), data: Buffer.alloc(0) } : { owner: body.toString('latin1', 0, i), data: body.subarray(i + 1) }
}

// The layout of a FLAC file, read from its bytes, for the decode repairs
// (decodeRepair.ts): what is before the stream, each metadata block and
// whether it parses, where the audio frames start and end, which frames
// are damaged, and what follows the audio.
//
// Tag data is never taken for junk. In front of the stream, everything from
// an ID3v2 tag at the start up to "fLaC" is kept as one stretch, whatever
// its size fields say. After the audio, only tag blocks that end exactly at
// the end of the file (or one another) are recognised (ID3v1, APEv2,
// Lyrics3, ID3v2 with a footer, and an ID3v2 tag that fills exactly the
// space after the audio); every other byte there is unrecognised, and only
// zeros are ever removed (decodeRepair.ts).
//
// Frames have no length field. A frame ends where its CRC-16 (which covers
// the whole frame, header to footer) comes out right and the next frame
// header follows, with the next sample number. The last frame has no next
// header, so each place its CRC-16 comes out right is a candidate end
// (lastFrameEnds); a repair keeps the first one whose decode proves right.

import fs from 'fs/promises'

export class NotFlacError extends Error {}

/** FLAC in an Ogg container (Ogg FLAC): not handled by the repairs. */
export class OggFlacError extends NotFlacError {}

export type TagBlockKind = 'id3v2' | 'id3v1' | 'apev2' | 'lyrics3'

/** A tag block of another format in a FLAC file. */
export interface TagSpan { kind: TagBlockKind; offset: number; length: number }

/** What follows a point in a file: its tag blocks, and the bytes no format claims (junk, right after that point). */
export interface TailContents { tags: TagSpan[]; junk: number; junkZeros: boolean }

export interface StreamInfo {
  minBlock: number
  maxBlock: number
  minFrame: number
  maxFrame: number
  sampleRate: number
  channels: number
  bps: number
  /** 0: unknown. */
  totalSamples: number
  md5: Buffer
  md5Set: boolean
}

export const BLOCK_NAMES: Record<number, string> = {
  0: 'STREAMINFO', 1: 'PADDING', 2: 'APPLICATION', 3: 'SEEKTABLE', 4: 'VORBIS_COMMENT', 5: 'CUESHEET', 6: 'PICTURE',
}

export interface MetaBlock {
  type: number
  name: string
  /** Offset of its 4-byte header. */
  offset: number
  /** Length of its body. */
  length: number
  /** What is wrong with it, or null. */
  problem: string | null
  /** Its length field was wrong; length is the length by its own fields, and the body is whole. */
  lengthFixed?: boolean
  /** VORBIS_COMMENT: the vendor and the comments that parse (all of them, or those before the damage). */
  vendor?: string
  comments?: string[]
  /** VORBIS_COMMENT: whether every comment was read (false: those after the damage are lost). */
  commentsComplete?: boolean
}

export interface DamagedSpan {
  /** The first sample of the damaged or missing stretch. */
  atSample: number
  samples: number
}

export interface WholeFrame { start: number; end: number; firstSample: number; samples: number }

export interface FlacLayout {
  /** Bytes from an ID3v2 tag at the start up to the stream marker ("fLaC"): kept by repairs, as they are. */
  id3v2Length: number
  /** That stretch, as one span (none when the file does not start with "ID3"). */
  frontTags: TagSpan[]
  /** Bytes before the stream marker that do not start with "ID3": a repair refuses them. */
  junkBefore: number
  /** Offset of "fLaC". */
  streamStart: number
  streamInfo: StreamInfo | null
  blocks: MetaBlock[]
  /** What is wrong with the metadata as a whole (lengths, order), or null. */
  metadataProblem: string | null
  /** Stretches of the metadata that no block accounts for: a repair can't say what they held. */
  metadataUnexplained: Array<{ offset: number; length: number }>
  /** STREAMINFO's total is reached, yet audio frames go on after it. */
  audioPastTotal: boolean
  /** Offset of the first frame; -1 when none was found. */
  audioStart: number
  /** End of the last whole frame (the first candidate end of the last frame). */
  audioEnd: number
  /** Candidate ends of the last frame, in order. */
  lastFrameEnds: number[]
  /** Samples in frames whose CRC-16 is right. */
  validSamples: number
  /** Those frames, in order; the last one ends at audioEnd. */
  frames: WholeFrame[]
  /** Stretches of audio in frames that are damaged or missing, before the last whole frame. */
  damaged: DamagedSpan[]
  /** Samples missing at the end (cut short), by STREAMINFO's total. */
  missingAtEnd: number
  /** Bytes after the audio, when all the audio is there: tag blocks, and junk. */
  trailing: ({ offset: number; length: number } & TailContents) | null
}

// --- CRCs (FLAC: CRC-8 poly 0x07, CRC-16 poly 0x8005, both MSB first, init 0) --

const CRC8 = new Uint8Array(256)
const CRC16 = new Uint16Array(256)
for (let i = 0; i < 256; i++) {
  let c8 = i
  for (let b = 0; b < 8; b++) c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff
  CRC8[i] = c8
  let c16 = i << 8
  for (let b = 0; b < 8; b++) c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff
  CRC16[i] = c16
}

function crc8(buf: Buffer, from: number, to: number): number {
  let c = 0
  for (let i = from; i < to; i++) c = CRC8[c ^ buf[i]]
  return c
}

// --- Metadata ------------------------------------------------------------------

function parseStreamInfo(body: Buffer): StreamInfo | null {
  if (body.length !== 34) return null
  const sampleRate = (body[10] << 12) | (body[11] << 4) | (body[12] >> 4)
  const channels = ((body[12] >> 1) & 0x07) + 1
  const bps = (((body[12] & 0x01) << 4) | (body[13] >> 4)) + 1
  const totalSamples = (body[13] & 0x0f) * 2 ** 32 + body.readUInt32BE(14)
  const md5 = Buffer.from(body.subarray(18, 34))
  const info = {
    minBlock: body.readUInt16BE(0), maxBlock: body.readUInt16BE(2),
    minFrame: body.readUIntBE(4, 3), maxFrame: body.readUIntBE(7, 3),
    sampleRate, channels, bps, totalSamples, md5, md5Set: md5.some(b => b !== 0),
  }
  if (info.maxBlock < 16 || info.minBlock > info.maxBlock || sampleRate === 0 || bps < 4) return null
  return info
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

interface CommentsParse { vendor: string; comments: string[]; problem: string | null; natural?: number; commentsComplete?: boolean }

/** The comments from `from` on (a count, then each comment), when they run exactly to the end of the body. */
function commentsToEnd(body: Buffer, from: number, useCount: boolean): string[] | null {
  if (from + 4 > body.length) return null
  const count = body.readUInt32LE(from)
  const comments: string[] = []
  let p = from + 4
  while (useCount ? comments.length < count : p < body.length) {
    if (p + 4 > body.length) return null
    const n = body.readUInt32LE(p)
    if (p + 4 + n > body.length) return null
    let c: string
    try { c = utf8.decode(body.subarray(p + 4, p + 4 + n)) } catch { return null }
    if (!c.includes('=')) return null
    comments.push(c)
    p += 4 + n
  }
  return p === body.length ? comments : null
}

/**
 * A damaged comment block's comments, when its only damage is the vendor
 * length or the count: the vendor length after which the comments run
 * exactly to the end of the block, or the comments read to the end.
 */
function recoverComments(body: Buffer): { vendor: string; comments: string[] } | null {
  for (let len = 0; len + 8 <= body.length && len <= 4096; len++) {
    const comments = commentsToEnd(body, 4 + len, true) ?? commentsToEnd(body, 4 + len, false)
    if (!comments) continue
    let vendor = ''
    try { vendor = utf8.decode(body.subarray(4, 4 + len)) } catch { /* the vendor is only a label */ }
    return { vendor, comments }
  }
  return null
}

/** The comments of a VORBIS_COMMENT body, and what is wrong with it. */
export function parseVorbisComment(body: Buffer): CommentsParse {
  const comments: string[] = []
  let vendor = ''
  let p = 0
  const damaged = (why: string): CommentsParse => {
    const recovered = recoverComments(body)
    return recovered && recovered.comments.length >= comments.length
      ? { ...recovered, problem: `damaged: ${why}`, commentsComplete: true }
      : { vendor, comments, problem: `damaged: ${why}`, commentsComplete: false }
  }
  const field = (): string | null => {
    if (p + 4 > body.length) return null
    const n = body.readUInt32LE(p)
    if (p + 4 + n > body.length) return null
    try {
      const s = utf8.decode(body.subarray(p + 4, p + 4 + n))
      p += 4 + n
      return s
    } catch { return null }
  }
  const v = field()
  if (v === null) return damaged('the vendor string runs past the block')
  vendor = v
  if (p + 4 > body.length) return damaged('no comment count')
  const count = body.readUInt32LE(p); p += 4
  for (let i = 0; i < count; i++) {
    const c = field()
    if (c === null) return damaged(`comment ${i + 1} of ${count} runs past the block or is not UTF-8`)
    if (!c.includes('=')) return damaged(`comment ${i + 1} has no "="`)
    comments.push(c)
  }
  if (p !== body.length) return { vendor, comments, problem: `damaged: ${body.length - p} bytes after the last comment`, natural: p, commentsComplete: true }
  return { vendor, comments, problem: null }
}

/** What is wrong with a PICTURE body, or null; a number: it is whole but ends there, before the body does. */
function pictureProblem(body: Buffer): string | number | null {
  let p = 0
  const skip = (n: number) => { p += n; return p <= body.length }
  const len = () => (p + 4 <= body.length ? body.readUInt32BE(p) : -1)
  if (!skip(4)) return 'damaged: cut short'
  const mime = len(); if (mime < 0 || !skip(4 + mime)) return 'damaged: the MIME type runs past the block'
  const desc = len(); if (desc < 0 || !skip(4 + desc)) return 'damaged: the description runs past the block'
  if (!skip(16)) return 'damaged: cut short'
  const data = len(); if (data < 0 || !skip(4 + data)) return 'damaged: the image runs past the block'
  return p === body.length ? null : p
}

interface BlockCheck { problem: string | null; vendor?: string; comments?: string[]; natural?: number; commentsComplete?: boolean }

function blockProblem(type: number, body: Buffer, seenStreamInfo: boolean, total = 0): BlockCheck {
  switch (type) {
    case 0: return { problem: seenStreamInfo ? 'a second STREAMINFO' : parseStreamInfo(body) ? null : 'damaged' }
    case 3: return { problem: seekTableProblem(body, total) }
    case 4: return parseVorbisComment(body)
    case 5: return { problem: body.length >= 396 ? null : 'damaged: too short' }
    // Bytes after the image, inside the block's length, are kept with it
    case 6: { const r = pictureProblem(body); return { problem: typeof r === 'string' ? r : null } }
    case 2: return { problem: body.length >= 4 ? null : 'damaged: too short' }
    case 1: return { problem: body.every(b => b === 0) ? null : 'it holds bytes that are not zeros' }
    // Reserved types: decoders skip them; kept as they are
    default: return { problem: type === 127 ? 'not a metadata block (type 127)' : null }
  }
}

// --- Frames ----------------------------------------------------------------------

interface FrameHeader { blocksize: number; firstSample: number; headerLength: number }

const SAMPLE_RATES = [0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000]
const SAMPLE_SIZES = [0, 8, 12, -1, 16, 20, 24, 32]

/** The frame header at p, consistent with STREAMINFO, or null. */
function frameHeader(buf: Buffer, p: number, si: StreamInfo): FrameHeader | null {
  if (p + 6 > buf.length || buf[p] !== 0xff || (buf[p + 1] & 0xfe) !== 0xf8) return null
  const variable = buf[p + 1] & 1
  const bsCode = buf[p + 2] >> 4
  const srCode = buf[p + 2] & 0x0f
  const chCode = buf[p + 3] >> 4
  const ssCode = (buf[p + 3] >> 1) & 0x07
  if (bsCode === 0 || srCode === 15 || chCode > 10 || ssCode === 3 || (buf[p + 3] & 1)) return null
  if ((chCode < 8 ? chCode + 1 : 2) !== si.channels) return null
  if (ssCode !== 0 && SAMPLE_SIZES[ssCode] !== si.bps) return null
  if (srCode >= 1 && srCode <= 11 && SAMPLE_RATES[srCode] !== si.sampleRate) return null
  // The frame or sample number, UTF-8 coded
  let q = p + 4
  const first = buf[q++]
  let extra: number
  let value: number
  if (first < 0x80) { extra = 0; value = first } else if ((first & 0xe0) === 0xc0) { extra = 1; value = first & 0x1f } else if ((first & 0xf0) === 0xe0) { extra = 2; value = first & 0x0f } else if ((first & 0xf8) === 0xf0) { extra = 3; value = first & 0x07 } else if ((first & 0xfc) === 0xf8) { extra = 4; value = first & 0x03 } else if ((first & 0xfe) === 0xfc) { extra = 5; value = first & 0x01 } else if (first === 0xfe) { extra = 6; value = 0 } else return null
  if (q + extra + 3 > buf.length) return null
  for (let i = 0; i < extra; i++) {
    const b = buf[q++]
    if ((b & 0xc0) !== 0x80) return null
    value = value * 64 + (b & 0x3f)
  }
  let blocksize: number
  if (bsCode === 1) blocksize = 192
  else if (bsCode <= 5) blocksize = 576 * 2 ** (bsCode - 2)
  else if (bsCode === 6) blocksize = buf[q++] + 1
  else if (bsCode === 7) { blocksize = buf.readUInt16BE(q) + 1; q += 2 } else blocksize = 256 * 2 ** (bsCode - 8)
  if (srCode === 12) q += 1
  else if (srCode === 13 || srCode === 14) q += 2
  if (q >= buf.length || crc8(buf, p, q) !== buf[q]) return null
  q++
  return { blocksize, firstSample: variable ? value : value * si.maxBlock, headerLength: q - p }
}

/** Whether a frame header consistent with STREAMINFO, its CRC-8 right, starts at p. */
export const isFrameHeader = (buf: Buffer, p: number, si: StreamInfo) => frameHeader(buf, p, si) !== null

/** The next frame header at or after p whose first sample is at least minSample, or -1. */
function nextFrame(buf: Buffer, p: number, si: StreamInfo, minSample: number): number {
  for (let i = buf.indexOf(0xff, p); i >= 0 && i + 1 < buf.length; i = buf.indexOf(0xff, i + 1)) {
    if ((buf[i + 1] & 0xfe) !== 0xf8) continue
    const h = frameHeader(buf, i, si)
    if (h && h.firstSample >= minSample) return i
  }
  return -1
}

/** The most bytes a frame of this block size can take. */
const frameLimit = (si: StreamInfo, blocksize: number) =>
  Math.max(si.maxFrame, Math.ceil(blocksize * si.channels * (si.bps + 1) / 8) + 1024)

/**
 * The end of the frame at p: { end } when its CRC-16 is right and the next
 * frame follows; else the candidate ends (CRC-16 right, nothing after it
 * that is a frame).
 */
function frameEnd(buf: Buffer, p: number, h: FrameHeader, si: StreamInfo): { end: number } | { candidates: number[] } {
  const limit = Math.min(buf.length, p + frameLimit(si, h.blocksize))
  const next = h.firstSample + h.blocksize
  const candidates: number[] = []
  let crc = 0
  for (let e = p; e < limit; e++) {
    crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ buf[e]]
    if (crc !== 0) continue
    const end = e + 1
    if (end < p + h.headerLength + 3) continue
    if (end < buf.length) {
      const after = frameHeader(buf, end, si)
      if (after && after.firstSample === next) return { end }
    }
    candidates.push(end)
  }
  return { candidates }
}

/** The size of a well-formed ID3v2 tag that starts at d[0], or 0. */
function id3v2Size(d: Buffer): number {
  if (d.length < 10 || d.toString('latin1', 0, 3) !== 'ID3' || d[3] < 2 || d[3] > 4 || d[4] === 0xff) return 0
  if ([6, 7, 8, 9].some(i => d[i] & 0x80)) return 0
  const size = (d[6] << 21) | (d[7] << 14) | (d[8] << 7) | d[9]
  return 10 + size + (d[3] === 4 && d[5] & 0x10 ? 10 : 0)
}

const text = (buf: Buffer, at: number, n: number) => (at >= 0 && at + n <= buf.length ? buf.toString('latin1', at, at + n) : '')

/**
 * The tag blocks in buf from `from` to its end: from the end backwards
 * ID3v1, APEv2 (by its footer), Lyrics3 v2 and an ID3v2.4 tag with a footer;
 * then an ID3v2 tag at `from` whose size field ends it exactly where those
 * start. A block is only taken when it lies wholly after `from`. What no
 * block claims is junk: the bytes from `from` up to the first block.
 */
export function tagsAtEnd(buf: Buffer, from: number): TailContents {
  const tags: TagSpan[] = []
  let p = buf.length
  for (let guard = 0; guard < 8 && p > from; guard++) {
    if (p - 128 >= from && text(buf, p - 128, 3) === 'TAG') {
      tags.unshift({ kind: 'id3v1', offset: p - 128, length: 128 }); p -= 128; continue
    }
    if (p - 32 >= from && text(buf, p - 32, 8) === 'APETAGEX') {
      const footer = p - 32
      const size = buf.readUInt32LE(footer + 12)
      const hasHeader = (buf.readUInt32LE(footer + 20) & 0x80000000) !== 0
      const start = p - size - (hasHeader ? 32 : 0)
      if (size >= 32 && start >= from && (!hasHeader || text(buf, start, 8) === 'APETAGEX')) {
        tags.unshift({ kind: 'apev2', offset: start, length: p - start }); p = start; continue
      }
    }
    if (p - 15 >= from && text(buf, p - 9, 9) === 'LYRICS200') {
      const digits = text(buf, p - 15, 6)
      const start = p - 15 - Number(digits)
      if (/^\d{6}$/.test(digits) && start >= from && text(buf, start, 11) === 'LYRICSBEGIN') {
        tags.unshift({ kind: 'lyrics3', offset: start, length: p - start }); p = start; continue
      }
    }
    if (p - 20 >= from && text(buf, p - 10, 3) === '3DI' && [4, 3, 2, 1].every(i => !(buf[p - i] & 0x80))) {
      // An ID3v2.4 tag with a footer: header, body, footer
      const start = p - 20 - ((buf[p - 4] << 21) | (buf[p - 3] << 14) | (buf[p - 2] << 7) | buf[p - 1])
      if (start >= from && id3v2Size(buf.subarray(start, p)) === p - start) {
        tags.unshift({ kind: 'id3v2', offset: start, length: p - start }); p = start; continue
      }
    }
    break
  }
  // An ID3v2 tag appended right after the audio, filling the space exactly
  if (from < p && id3v2Size(buf.subarray(from, p)) === p - from) {
    tags.unshift({ kind: 'id3v2', offset: from, length: p - from })
    p = from
  }
  const junk = buf.subarray(from, p)
  return { tags, junk: junk.length, junkZeros: junk.length > 0 && junk.every(b => b === 0) }
}

/** Whether what follows `end` is tag blocks or zeros only. */
const cleanTail = (buf: Buffer, end: number) => { const t = tagsAtEnd(buf, end); return t.junk === 0 || t.junkZeros }

/**
 * Candidate ends of the last frame, the likeliest first: those followed only
 * by tag blocks or zeros (or nothing), the earliest first (zeros after a
 * frame's CRC keep it right, and a tag block can by chance), then the rest
 * in order.
 */
function likelyFirst(buf: Buffer, candidates: number[]): number[] {
  const rank = (end: number) => end === buf.length || cleanTail(buf, end) ? 0 : 1
  return [...candidates].sort((a, b) => rank(a) - rank(b) || a - b)
}

interface BlockWalk { blocks: MetaBlock[]; end: number; problem: string | null; streamInfo: StreamInfo | null }

/** The metadata blocks from the stream marker on. natural: use a comment or picture block's own length where its field is wrong. */
function walkBlocks(buf: Buffer, streamStart: number, natural: boolean): BlockWalk {
  const blocks: MetaBlock[] = []
  let streamInfo: StreamInfo | null = null
  let problem: string | null = null
  let p = streamStart + 4
  for (let n = 0; n < 1024; n++) {
    if (p + 4 > buf.length) { problem = 'the metadata runs past the end of the file'; break }
    const head = buf[p]
    const type = head & 0x7f
    let length = buf.readUIntBE(p + 1, 3)
    if (n === 0 && (type !== 0 || length !== 34)) { problem = 'the first block is not STREAMINFO'; break }
    // Not a block: the chain went wrong before here
    if (type === 127 || (n > 0 && type === 0)) { problem = `block ${n + 1} is not a metadata block`; break }
    let check = blockProblem(type, buf.subarray(p + 4, Math.min(buf.length, p + 4 + length)), streamInfo !== null, streamInfo?.totalSamples ?? 0)
    let lengthFixed = false
    if (natural && check.natural !== undefined) {
      const declaredLength = length
      length = check.natural
      check = { ...blockProblem(type, buf.subarray(p + 4, p + 4 + length), true), problem: `its length field was wrong (${declaredLength} bytes, the block has ${length})` }
      lengthFixed = true
    }
    if (p + 4 + length > buf.length) { problem = `the length of block ${n + 1} runs past the end of the file`; break }
    if (type === 0 && !streamInfo) streamInfo = parseStreamInfo(buf.subarray(p + 4, p + 4 + length))
    const { natural: _n, ...rest } = check
    blocks.push({ type, name: BLOCK_NAMES[type] ?? `type ${type}`, offset: p, length, ...rest, ...(lengthFixed ? { lengthFixed } : {}) })
    p += 4 + length
    if (head & 0x80) break
  }
  // A chain that went wrong has no end
  return { blocks, end: problem ? -1 : p, problem, streamInfo }
}

/** Block types whose bodies are checked to the last byte. */
const STRICT_TYPES = new Set([1, 3, 4, 5, 6])

/** Block types a damaged stretch may be taken to end at: checked to the last byte, and never empty. */
const RESYNC_TYPES = new Set([3, 4, 5, 6])

/** Whether a body is exactly a CUESHEET by the spec, its reserved bytes zero. */
function strictCuesheet(body: Buffer): boolean {
  const zeros = (from: number, to: number) => to <= body.length && body.subarray(from, to).every(b => b === 0)
  // Catalog (128), lead-in (8), flags (1: CD bit, 7 reserved) and 258 reserved, track count (1)
  if (body.length < 396 || body[136] & 0x7f || !zeros(137, 395)) return false
  const tracks = body[395]
  if (tracks === 0) return false
  let p = 396
  for (let t = 0; t < tracks; t++) {
    // Offset (8), number (1), ISRC (12), flags (1: type, pre-emphasis, 6 reserved) and 13 reserved, index count (1)
    if (p + 36 > body.length || body[p + 21] & 0x3f || !zeros(p + 22, p + 35)) return false
    const indexes = body[p + 35]
    p += 36
    for (let i = 0; i < indexes; i++) {
      // Offset (8), number (1), 3 reserved
      if (p + 12 > body.length || !zeros(p + 9, p + 12)) return false
      p += 12
    }
  }
  return p === body.length
}

/**
 * What is wrong with a seek table, or null: whole seek points, their
 * samples rising and inside the stream (total: STREAMINFO's, 0 unknown),
 * their offsets not falling, placeholders only at the end.
 */
export function seekTableProblem(body: Buffer, total: number): string | null {
  if (body.length % 18 !== 0) return 'damaged: its length is not a whole number of seek points'
  let last = -1
  let lastOffset = -1
  let placeholders = false
  for (let i = 0; i < body.length; i += 18) {
    const hi = body.readUInt32BE(i)
    const lo = body.readUInt32BE(i + 4)
    if (hi === 0xffffffff && lo === 0xffffffff) { placeholders = true; continue }
    const sample = hi * 2 ** 32 + lo
    const offset = body.readUInt32BE(i + 8) * 2 ** 32 + body.readUInt32BE(i + 12)
    if (placeholders || sample <= last || (total > 0 && sample >= total) || offset < lastOffset) return 'damaged: its seek points are not in order or point past the audio'
    last = sample
    lastOffset = offset
  }
  return null
}

/** Whether a block body is exactly a block of this type: parses to its last byte, nothing left over. total: STREAMINFO's sample count. */
export function strictBody(type: number, body: Buffer, total = 0): boolean {
  switch (type) {
    case 1: return body.every(b => b === 0)
    case 2: return body.length >= 4 && body.subarray(0, 4).every(b => b >= 0x20 && b < 0x7f)
    case 3: return seekTableProblem(body, total) === null
    case 4: return parseVorbisComment(body).problem === null
    case 5: return strictCuesheet(body)
    case 6: return pictureProblem(body) === null && body.readUInt32BE(0) <= 20
    default: return false
  }
}

/** The block at p if it is a whole, valid block ending by `to`: its type and body length. */
function strictBlock(buf: Buffer, p: number, to: number, total = 0): { type: number; length: number } | null {
  if (p + 4 > to) return null
  const type = buf[p] & 0x7f
  const length = buf.readUIntBE(p + 1, 3)
  if (type < 1 || type > 6 || p + 4 + length > to) return null
  return strictBody(type, buf.subarray(p + 4, p + 4 + length), total) ? { type, length } : null
}

/**
 * Whether a block header between from and to starts a block that reads:
 * a seek table, comments or a cue sheet checked to their last byte;
 * comments or a picture that read whole up to some point (their length
 * field may be what is wrong); an application block (a printable ID) or a
 * block of a reserved type (7 to 126) whose length ends by `to`. Such a
 * block is not to be taken into, or dropped with, a block next to it.
 */
export function innerBlock(buf: Buffer, from: number, to: number, total = 0): boolean {
  for (let q = from; q + 4 < to; q++) {
    const type = buf[q] & 0x7f
    if (type < 2 || type > 126) continue
    const length = buf.readUIntBE(q + 1, 3)
    if (length === 0) continue
    if (type === 2 || type >= 7) {
      if (q + 4 + length <= to && (type >= 7 || strictBody(2, buf.subarray(q + 4, q + 4 + length)))) return true
      continue
    }
    if (strictBlock(buf, q, to, total)) return true
    const rest = buf.subarray(q + 4, to)
    if (type === 4) { const c = parseVorbisComment(rest); if (c.comments.length && (c.problem === null || c.natural !== undefined)) return true }
    if (type === 6 && rest.length >= 32 && rest.readUInt32BE(0) <= 20 && typeof pictureProblem(rest) !== 'string') return true
  }
  return false
}

interface MetadataScan { blocks: MetaBlock[]; problems: string[]; unexplained: Array<{ offset: number; length: number }> }

/**
 * The metadata blocks between STREAMINFO's end and the first frame, read
 * strictly: a block is taken as it is only when its body is exactly a block
 * of its type and the next block starts where it ends. Where that fails the
 * blocks are damaged up to the next block checked to its last byte from
 * which valid blocks run exactly to the first frame. The damaged stretch is
 * kept only when it is exactly one block of the type its header says (its
 * length field was wrong), or zeros. Anything else is unexplained, and the
 * repair refuses the file: nothing is recovered, guessed or dropped here.
 */
function scanMetadata(buf: Buffer, from: number, to: number, total: number): MetadataScan {
  const blocks: MetaBlock[] = []
  const problems: string[] = []
  const unexplainedSpans: MetadataScan['unexplained'] = []
  const tilesMemo = new Map<number, boolean>()
  // Whether valid blocks run from p exactly to the first frame
  const tiles = (start: number): boolean => {
    const seen: number[] = []
    let q = start
    let ok = false
    for (;;) {
      if (q === to) { ok = true; break }
      const known = tilesMemo.get(q)
      if (known !== undefined) { ok = known; break }
      seen.push(q)
      const b = strictBlock(buf, q, to, total)
      if (!b) break
      q += 4 + b.length
    }
    for (const x of seen) tilesMemo.set(x, ok)
    return ok
  }
  const name = (type: number) => BLOCK_NAMES[type] ?? `type ${type}`
  const resyncAt = (q: number) => { const b = strictBlock(buf, q, to, total); return b !== null && RESYNC_TYPES.has(b.type) && b.length > 0 }
  let p = from
  while (p < to) {
    const b = strictBlock(buf, p, to, total)
    const end = b ? p + 4 + b.length : -1
    // Padding, a seek table, comments and a picture are checked to their
    // last byte; an application block or a cue sheet only loosely, so the
    // next block must start where one of those ends
    if (b && (STRICT_TYPES.has(b.type) || end === to || strictBlock(buf, end, to, total))) {
      blocks.push({ type: b.type, name: name(b.type), offset: p, length: b.length, problem: null })
      p = end
      continue
    }
    // Damaged from p to where the blocks line up again: the next place
    // where a block checked to its last byte (never padding or an
    // application block, which any bytes can look like) starts a run of
    // valid blocks to the first frame
    let r = p + 1
    while (r < to && !(resyncAt(r) && tiles(r))) r++
    const type = buf[p] & 0x7f
    const declaredLength = p + 4 <= to ? buf.readUIntBE(p + 1, 3) : 0
    const unexplained = (why: string) => {
      unexplainedSpans.push({ offset: p, length: r - p })
      problems.push(`${r - p} bytes at offset ${p} ${why}`)
      p = r
    }
    // Zero bytes hold nothing: padding whose length field is short, or left between blocks
    if (buf.subarray(p, r).every(x => x === 0)) {
      const prev = blocks[blocks.length - 1]
      if (prev?.type === 1) {
        const declared = prev.length
        prev.length += r - p
        prev.lengthFixed = true
        prev.problem = `its length field was wrong (${declared} bytes, the block has ${prev.length})`
        problems.push('the PADDING block\'s length field is wrong')
      } else {
        problems.push(`${r - p} zero bytes between the blocks`)
      }
      p = r
      continue
    }
    // Padding is taken only when it is zeros to its last byte
    if (r - p < 4 || !(RESYNC_TYPES.has(type) || type === 1)) { unexplained('are not a metadata block that can be read'); continue }
    // Another block inside the stretch: it would be taken in, or lost
    if (innerBlock(buf, p + 4, r, total)) { unexplained(`hold more than one block (a ${name(type)} block and another)`); continue }
    const body = buf.subarray(p + 4, r)
    const length = body.length
    // Kept only when the stretch is exactly a block of its type: then only its length field was wrong
    if (!strictBody(type, body, total)) { unexplained(`are a ${name(type)} block that does not parse`); continue }
    blocks.push({ type, name: name(type), offset: p, length, problem: `its length field was wrong (${declaredLength} bytes, the block has ${length})`, lengthFixed: true })
    problems.push(`the ${name(type)} block's length field is wrong`)
    p = r
  }
  // The last-block flag: on the last block only
  const flagged = [buf[from - 38] & 0x80, ...blocks.map(b => buf[b.offset] & 0x80)]
  if (flagged.slice(0, -1).some(f => f) || !flagged[flagged.length - 1]) problems.push('the last-block flag is on the wrong block')
  return { blocks, problems, unexplained: unexplainedSpans }
}

/** The first frame (sample 0) after p that is whole: its CRC-16 ends it. -1: none (then any frame header). */
function firstWholeFrame(buf: Buffer, p: number, si: StreamInfo): number {
  for (let at = nextFrame(buf, p, si, 0); at >= 0; at = nextFrame(buf, at + 1, si, 0)) {
    const h = frameHeader(buf, at, si)!
    if (h.firstSample !== 0) continue
    const found = frameEnd(buf, at, h, si)
    if ('end' in found || found.candidates.length) return at
  }
  return nextFrame(buf, p, si, 0)
}

// --- The layout ------------------------------------------------------------------

const MARKERS = [Buffer.from('fLaC\x00\x00\x00\x22', 'latin1'), Buffer.from('fLaC\x80\x00\x00\x22', 'latin1')]

/** The layout of a FLAC file. Throws NotFlacError when there is no FLAC stream in it. */
export function readFlacLayout(buf: Buffer): FlacLayout {
  if (text(buf, 0, 4) === 'OggS') throw new OggFlacError('FLAC in an Ogg container')
  // Past the well-formed ID3v2 tags in front, by their size fields; the
  // marker is looked for from there, so one inside a tag is not taken
  let past = 0
  for (let i = 0; i < 8; i++) {
    const n = id3v2Size(buf.subarray(past))
    if (!n || past + n > buf.length) break
    past += n
  }
  const starts = MARKERS.map(m => buf.indexOf(m, past)).filter(i => i >= 0)
  if (!starts.length) throw new NotFlacError('No FLAC stream in the file')
  const streamStart = Math.min(...starts)
  if (buf.subarray(0, streamStart).includes('OggS')) throw new OggFlacError('FLAC in an Ogg container')
  // In front of the stream: an ID3v2 tag at the start, and everything from it
  // to "fLaC" with it, whatever its size fields say (some taggers write them
  // wrong); anything else there is junk, and a repair refuses it
  const frontTags: TagSpan[] = streamStart > 0 && text(buf, 0, 3) === 'ID3' ? [{ kind: 'id3v2', offset: 0, length: streamStart }] : []
  const id3v2Length = frontTags.length ? streamStart : 0
  const layout: FlacLayout = {
    id3v2Length, frontTags, junkBefore: streamStart - id3v2Length, streamStart, streamInfo: null, blocks: [], metadataProblem: null,
    metadataUnexplained: [], audioPastTotal: false,
    audioStart: -1, audioEnd: -1, lastFrameEnds: [], validSamples: 0, frames: [], damaged: [], missingAtEnd: 0, trailing: null,
  }
  // Metadata blocks, by their length fields. When they lead straight to the
  // first frame they are the metadata; otherwise the first frame is found
  // from the audio side and the bytes before it are read again, strictly
  // (scanMetadata): nothing in them goes unaccounted for.
  const declared = walkBlocks(buf, streamStart, false)
  const si = declared.streamInfo
  layout.streamInfo = si
  if (!si) { layout.blocks = declared.blocks; layout.metadataProblem = declared.problem ?? 'STREAMINFO is damaged'; return layout }
  const atFrame = (p: number) => p >= 0 && frameHeader(buf, p, si)?.firstSample === 0
  const syncAt = (p: number) => p >= 0 && buf[p] === 0xff && (buf[p + 1] & 0xfe) === 0xf8
  let audioStart: number
  if (!declared.problem && atFrame(declared.end)) {
    layout.blocks = declared.blocks
    audioStart = declared.end
  } else if (!declared.problem && syncAt(declared.end) && nextFrame(buf, declared.end + 1, si, 0) > declared.end) {
    // A frame header where the blocks end: the first frame is damaged, not the metadata
    layout.blocks = declared.blocks
    audioStart = declared.end
  } else {
    audioStart = firstWholeFrame(buf, streamStart + 8 + 34, si)
    if (audioStart < 0) {
      layout.blocks = declared.blocks
      layout.metadataProblem = declared.problem ?? 'the metadata block lengths do not line up with the first audio frame'
    } else {
      const scan = scanMetadata(buf, streamStart + 8 + 34, audioStart, si.totalSamples)
      layout.blocks = [declared.blocks[0], ...scan.blocks]
      layout.metadataUnexplained = scan.unexplained
      layout.metadataProblem = scan.problems.join('; ') || declared.problem || 'the metadata block lengths do not line up with the first audio frame'
    }
  }
  layout.audioStart = audioStart
  if (audioStart < 0) return layout
  // The frames
  let pos = audioStart
  let nextSample = 0
  let lastEnd = audioStart
  for (;;) {
    if (si.totalSamples && nextSample >= si.totalSamples) break
    const h = pos < buf.length ? frameHeader(buf, pos, si) : null
    if (!h || h.firstSample < nextSample) {
      // Not a frame here: damage, or the end of the audio
      const at = pos < buf.length ? nextFrame(buf, pos + 1, si, nextSample) : -1
      if (at < 0) break
      pos = at
      continue
    }
    if (h.firstSample > nextSample) layout.damaged.push({ atSample: nextSample, samples: h.firstSample - nextSample })
    const found = frameEnd(buf, pos, h, si)
    if ('end' in found) {
      layout.frames.push({ start: pos, end: found.end, firstSample: h.firstSample, samples: h.blocksize })
      layout.validSamples += h.blocksize
      nextSample = h.firstSample + h.blocksize
      lastEnd = pos = found.end
      continue
    }
    // No next frame after it: the last frame, unless frames follow further on (then it is damaged)
    const isLast = si.totalSamples > 0 && h.firstSample + h.blocksize >= si.totalSamples
    const later = isLast ? -1 : nextFrame(buf, pos + 2, si, h.firstSample + 1)
    if (later >= 0) {
      nextSample = h.firstSample
      pos = later
      continue
    }
    if (found.candidates.length) {
      layout.validSamples += h.blocksize
      layout.frames.push({ start: pos, end: -1, firstSample: h.firstSample, samples: h.blocksize })
      nextSample = h.firstSample + h.blocksize
      layout.lastFrameEnds = likelyFirst(buf, found.candidates)
    } else {
      nextSample = h.firstSample
    }
    break
  }
  if (!layout.lastFrameEnds.length) layout.lastFrameEnds = [lastEnd]
  layout.audioEnd = layout.lastFrameEnds[0]
  const last = layout.frames[layout.frames.length - 1]
  if (last && last.end < 0) last.end = layout.audioEnd
  if (si.totalSamples) layout.missingAtEnd = Math.max(0, si.totalSamples - nextSample)
  // Frames after STREAMINFO's total: the total is wrong, not the audio
  layout.audioPastTotal = si.totalSamples > 0 && nextSample >= si.totalSamples && layout.audioEnd < buf.length && frameHeader(buf, layout.audioEnd, si) !== null
  if (layout.missingAtEnd === 0 && layout.audioEnd < buf.length) {
    layout.trailing = { offset: layout.audioEnd, length: buf.length - layout.audioEnd, ...tagsAtEnd(buf, layout.audioEnd) }
  }
  return layout
}

/**
 * The kinds of tag block at the end of a FLAC file, read from its last
 * 64 KB; a block larger than that is not seen. For the advice only: repairs
 * read the whole file.
 */
export async function flacEndTags(filePath: string): Promise<TagBlockKind[]> {
  const fh = await fs.open(filePath, 'r')
  try {
    const { size } = await fh.stat()
    const n = Math.min(size, 64 * 1024)
    const buf = Buffer.alloc(n)
    await fh.read(buf, 0, n, size - n)
    // An ID3v2 tag at the start of what was read is no tag at the end
    return tagsAtEnd(buf, 0).tags.filter(t => t.offset > 0 || t.kind !== 'id3v2').map(t => t.kind)
  } finally {
    await fh.close()
  }
}

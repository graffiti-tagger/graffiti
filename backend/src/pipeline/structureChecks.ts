// Integrity checks that read a file's own structure, with no external tool:
// fast enough to run during a scan.
// - MP3: the CRCs of the LAME tag (written by LAME and by ffmpeg, "Lavc").
//   The music CRC covers every audio frame, so a bit flip or a cut-short
//   file shows, which a decode with ffmpeg misses.
// - FLAC: whether STREAMINFO holds an MD5 of the audio (without one, a full
//   decode can't prove the audio is what was encoded).
// - M4A: a walk of the boxes: each fits in the file, moov is there, and the
//   audio chunks it points to are inside the file.
import fs from 'fs/promises'
import { parseFrameHeader } from '../drivers/audioLength.js'
import { containerOf, readTagLayout, type Container } from '../drivers/tagBlocks.js'
import type { BlockFacts } from '../tagFormats.js'

// --- MP3 ---------------------------------------------------------------------

const CRC16_TABLE = (() => {
  const t = new Uint16Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xa001 : c >>> 1
    t[n] = c
  }
  return t
})()

/** CRC-16 (poly 0x8005, reflected), as the LAME tag uses. */
export function crc16(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0
  for (let i = start; i < end; i++) c = (c >>> 8) ^ CRC16_TABLE[(c ^ buf[i]) & 0xff]
  return c
}

export type Mp3CrcResult =
  /** No LAME tag to check against (another encoder, or no Xing/Info frame). */
  | { status: 'none' }
  | { status: 'ok'; encoder: string }
  | { status: 'mismatch' | 'truncated'; encoder: string; detail: string }

function id3v2Length(d: Buffer): number {
  if (d.length < 10 || d.toString('latin1', 0, 3) !== 'ID3') return 0
  const size = ((d[6] & 0x7f) << 21) | ((d[7] & 0x7f) << 14) | ((d[8] & 0x7f) << 7) | (d[9] & 0x7f)
  return 10 + size + (d[5] & 0x10 ? 10 : 0)
}

/** Checks an MP3 file's contents against the CRCs in its LAME tag. */
export function mp3LameCrc(d: Buffer): Mp3CrcResult {
  let i = id3v2Length(d)
  // The first frame: a valid header, followed by another (or the end)
  const limit = Math.min(d.length - 4, i + 256 * 1024)
  let frame = null
  for (; i < limit; i++) {
    frame = parseFrameHeader(d, i)
    if (frame && frame.layer === 3) break
    frame = null
  }
  if (!frame) return { status: 'none' }
  const sideInfo = frame.mpeg1 ? (frame.mono ? 17 : 32) : (frame.mono ? 9 : 17)
  const x = i + 4 + sideInfo
  if (x + 8 > d.length) return { status: 'none' }
  const tag = d.toString('latin1', x, x + 4)
  if (tag !== 'Xing' && tag !== 'Info') return { status: 'none' }
  const flags = d.readUInt32BE(x + 4)
  let p = x + 8
  if (flags & 1) p += 4
  if (flags & 2) p += 4
  if (flags & 4) p += 100
  if (flags & 8) p += 4
  const lame = p
  if (lame + 36 > d.length) return { status: 'none' }
  const encoder = d.toString('latin1', lame, lame + 9).replace(/[^\x20-\x7e]/g, '').trim()
  // The tag's own CRC: when it does not match, this is not a LAME tag we can trust
  if (crc16(d, i, lame + 34) !== d.readUInt16BE(lame + 34)) return { status: 'none' }
  const musicLength = d.readUInt32BE(lame + 28)
  const musicCrc = d.readUInt16BE(lame + 32)
  if (musicLength === 0) return { status: 'none' }
  const end = i + musicLength
  if (end > d.length) {
    return { status: 'truncated', encoder, detail: `Cut short: ${end - d.length} bytes of audio missing (the LAME tag gives the full length)` }
  }
  if (crc16(d, i + frame.length, end) !== musicCrc) {
    return { status: 'mismatch', encoder, detail: 'The audio does not match the CRC in the LAME tag: the file may be damaged, or a tool such as mp3gain changed it' }
  }
  return { status: 'ok', encoder }
}

// --- FLAC --------------------------------------------------------------------

/** Whether a FLAC file's STREAMINFO holds an MD5 of the audio; null when it is not a FLAC file. */
export function flacMd5State(head: Buffer): 'set' | 'unset' | null {
  const at = id3v2Length(head)
  if (head.length < at + 42 || head.toString('latin1', at, at + 4) !== 'fLaC') return null
  // Metadata block header (4 bytes), then STREAMINFO: the MD5 is its last 16 bytes
  if ((head[at + 4] & 0x7f) !== 0) return null
  const md5 = head.subarray(at + 26, at + 42)
  return md5.every(b => b === 0) ? 'unset' : 'set'
}

// --- M4A ---------------------------------------------------------------------

interface Box { type: string; start: number; headerSize: number; size: number }

/** The boxes in buf[start, end); stops at the first that does not fit. */
function boxesIn(buf: Buffer, start: number, end: number): Box[] {
  const out: Box[] = []
  let pos = start
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos)
    let headerSize = 8
    if (size === 1) {
      if (pos + 16 > end) break
      size = Number(buf.readBigUInt64BE(pos + 8))
      headerSize = 16
    } else if (size === 0) size = end - pos
    if (size < headerSize || pos + size > end) break
    out.push({ type: buf.toString('latin1', pos + 4, pos + 8), start: pos, headerSize, size })
    pos += size
  }
  return out
}

const child = (buf: Buffer, box: Box, type: string, skip = 0) =>
  boxesIn(buf, box.start + box.headerSize + skip, box.start + box.size).filter(b => b.type === type)

/** The largest audio chunk offset in a moov box (stco/co64 of every track). */
function maxChunkOffset(moov: Buffer): number {
  let max = 0
  const root: Box = { type: 'moov', start: 0, headerSize: 8, size: moov.length }
  for (const trak of child(moov, root, 'trak')) {
    for (const mdia of child(moov, trak, 'mdia')) {
      for (const minf of child(moov, mdia, 'minf')) {
        for (const stbl of child(moov, minf, 'stbl')) {
          for (const b of boxesIn(moov, stbl.start + stbl.headerSize, stbl.start + stbl.size)) {
            if (b.type !== 'stco' && b.type !== 'co64') continue
            const body = b.start + b.headerSize
            const count = moov.readUInt32BE(body + 4)
            const wide = b.type === 'co64'
            const last = body + 8 + (count - 1) * (wide ? 8 : 4)
            if (count === 0 || last + (wide ? 8 : 4) > b.start + b.size) continue
            for (let k = 0; k < count; k++) {
              const at = body + 8 + k * (wide ? 8 : 4)
              const off = wide ? Number(moov.readBigUInt64BE(at)) : moov.readUInt32BE(at)
              if (off > max) max = off
            }
          }
        }
      }
    }
  }
  return max
}

const MAX_MOOV = 64 * 1024 * 1024

/** What is wrong with an M4A file's box structure, or null when it looks whole. */
export async function m4aStructureProblem(filePath: string): Promise<string | null> {
  const handle = await fs.open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    let pos = 0
    let moov: { start: number; size: number } | null = null
    let mdat = false
    let fragments = false
    const hdr = Buffer.alloc(16)
    while (pos + 8 <= size) {
      const { bytesRead } = await handle.read(hdr, 0, 16, pos)
      if (bytesRead < 8) break
      let boxSize = hdr.readUInt32BE(0)
      let headerSize = 8
      const type = hdr.toString('latin1', 4, 8)
      if (boxSize === 1) {
        if (bytesRead < 16) return `The ${type} box header is cut short`
        boxSize = Number(hdr.readBigUInt64BE(8))
        headerSize = 16
      } else if (boxSize === 0) boxSize = size - pos
      if (boxSize < headerSize) return `Box at byte ${pos} has an impossible size (${boxSize})`
      if (pos + boxSize > size) return `The ${type} box runs ${pos + boxSize - size} bytes past the end of the file: the file is cut short`
      if (type === 'moov') moov = { start: pos, size: boxSize }
      if (type === 'mdat') mdat = true
      if (type === 'moof') fragments = true
      pos += boxSize
    }
    if (!moov) return 'No moov box (the index of the audio): the file is cut short or damaged'
    if (!mdat && !fragments) return 'No mdat box (the audio data)'
    if (moov.size <= MAX_MOOV) {
      const buf = Buffer.alloc(moov.size)
      await handle.read(buf, 0, moov.size, moov.start)
      const max = maxChunkOffset(buf)
      if (max >= size) return 'The index points to audio past the end of the file: the file is cut short'
    }
    return null
  } finally {
    await handle.close()
  }
}

// --- One read per file, at scan ----------------------------------------------

export interface StructureFacts {
  mp3?: Mp3CrcResult
  flacMd5?: 'set' | 'unset'
  /** M4A: what is wrong with the box structure; null when nothing is. */
  m4a?: string | null
  /** FLAC, MP3, Ogg: the tag blocks around the audio (drivers/tagBlocks.ts), for the tag format check. */
  tagLayout?: { container: Container; blocks: BlockFacts[]; problem?: string }
}

export interface StructureWanted { mp3: boolean; flacMd5: boolean; m4a: boolean; tagFormats?: boolean }

/** The tag blocks of a file, as the structure probe keeps them; undefined for other formats or a file that is not what its name says. */
export async function tagLayoutFacts(filePath: string): Promise<StructureFacts['tagLayout']> {
  if (!containerOf(filePath)) return undefined
  const layout = await readTagLayout(filePath)
  return layout ? {
    container: layout.container,
    blocks: layout.blocks.map(({ kind, at, version }) => ({ kind, at, ...(version ? { version } : {}) })),
    ...(layout.problem ? { problem: layout.problem } : {}),
  } : undefined
}

/** The structure checks for one file, those wanted for its format. Unreadable: the error. */
export async function structureFacts(filePath: string, wanted: StructureWanted): Promise<StructureFacts> {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
  const facts: StructureFacts = {}
  if (ext === 'mp3' && wanted.mp3) {
    facts.mp3 = mp3LameCrc(await fs.readFile(filePath))
  } else if (ext === 'flac' && wanted.flacMd5) {
    const handle = await fs.open(filePath, 'r')
    try {
      // Room for an ID3v2 tag in front, as some taggers write one
      const head = Buffer.alloc(64 * 1024)
      const { bytesRead } = await handle.read(head, 0, head.length, 0)
      let buf = head.subarray(0, bytesRead)
      const id3 = id3v2Length(buf)
      if (id3 + 42 > buf.length) {
        buf = Buffer.alloc(id3 + 42)
        await handle.read(buf, 0, buf.length, 0)
      }
      const state = flacMd5State(buf)
      if (state) facts.flacMd5 = state
    } finally {
      await handle.close()
    }
  } else if ((ext === 'm4a' || ext === 'mp4' || ext === 'aac') && wanted.m4a) {
    facts.m4a = await m4aStructureProblem(filePath)
  }
  if (wanted.tagFormats) {
    const layout = await tagLayoutFacts(filePath)
    if (layout) facts.tagLayout = layout
  }
  return facts
}

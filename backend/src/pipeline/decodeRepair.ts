// Repairs for FLAC files the full decode flags (decodeErrors.ts). Two kinds:
// - lossless: the audio frames are kept byte for byte; only what is around
//   them changes: zeros after the audio are removed, metadata length
//   fields and the last-block flag are corrected (every block but a seek
//   table or padding kept byte for byte; any other damaged block refuses),
//   an unset MD5 is filled from the decoded audio. Refused when any audio frame is damaged or missing.
// - salvage (opt-in, loses audio): the whole frames are kept byte for byte,
//   each damaged stretch becomes silence and a file cut short ends at its
//   last whole frame. The preview names how much audio is lost, and where.
// Every repair is proved before it replaces the file: the new stream passes
// flac -t with an MD5, and for lossless repairs its decoded audio (PCM hash)
// is the same as the original's; where ffmpeg can't decode the original, or
// misreads it because its metadata is damaged, the original's own MD5 must
// match instead.
//
// The repair does what its preview showed, or nothing. The preview gives a
// token: a hash of the file's bytes and of the plan. The repair reads the
// file again under its path lock, makes the plan again and goes ahead only
// when the token is the same; with the audio ending at another candidate
// end, only if the plan for it is the preview's too. Metadata bytes that no
// block accounts for, symbolic links, hard links, read-only files and Ogg
// FLAC are refused. Writes go to a work file in the same folder, are
// flushed and read back, then renamed over the original (workFile.ts). The
// original is copied to the holding folder first: always for a salvage or
// rebuilt metadata, otherwise unless the user chose not to.
//
// Tag data is never removed, and when in doubt the repair refuses. In front
// of the stream everything from an ID3v2 tag at the start up to "fLaC" is
// kept as it is; nothing before "fLaC" is ever removed. After the audio,
// tag blocks flush to the end are kept byte for byte and only zeros are
// removed: any other bytes there are refused, as they may be tags. Moving
// tag values into the FLAC's own tags is the tag format fix's job ("Move to
// standard tags"), not this one's. The new stream's metadata must hold every
// block of the original but a seek table or padding, byte for byte, and its
// blocks, comments and pictures must read back as intended (metaflac, and
// Graffiti's own readers); the original's bytes are hashed again just before the
// rename.
import fs from 'fs/promises'
import { createReadStream } from 'fs'
import { isDeepStrictEqual } from 'util'
import path from 'path'
import { createHash } from 'crypto'

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')
import { readFlacLayout, tagsAtEnd, isFrameHeader, parseVorbisComment, seekTableProblem, innerBlock, NotFlacError, OggFlacError, type FlacLayout, type MetaBlock, type TagSpan } from './flacStructure.js'
import { replaceViaWorkFile } from '../workFile.js'
import { addVorbisComment, parseFlacCommentList } from '../drivers/vorbisComments.js'
import type { TagMap } from '../drivers/ITagDriver.js'
import { extractAllFlacArt } from '../art.js'
import { spawnTool, runTool, timeoutForFiles, DECODE_BASE_MS, DECODE_MS_PER_MB, TAG_TOOL_TIMEOUT_MS } from '../runTool.js'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getTrackByPath, saveProbeResult } from '../db.js'
import { withPathLock } from '../pathLock.js'
import { log } from '../eventLog.js'
import { isCancelled, uncancellable } from '../cancel.js'
import { changedOnDisk, holdingFolder, isWithin } from './resolveDuplicates.js'
import { ensureSafeDirectory } from './organizeLibrary.js'
import { decodeFacts } from './decodeCheck.js'
import { healthPolicy } from './health.js'

export type RepairMode = 'lossless' | 'salvage'

export interface RepairBins { flac: string; ffmpeg: string; metaflac: string }

/** Refused: nothing was changed. */
export class RepairRefused extends Error {}

/**
 * The repaired file was proved, but could not be put in place of the
 * original (the rename failed). The original is unchanged; the copy of it
 * made in the holding folder is left there, at heldAt.
 */
export class RepairNotSwapped extends Error {
  constructor(cause: Error, readonly heldAt: string) {
    super(`The repaired file could not replace the original (${cause.message}). The file was not changed; a copy of the original was left in the holding folder: ${heldAt}`)
  }
}

/** Files above this are not read into memory for a repair. */
export const MAX_REPAIR_BYTES = 1024 * 1024 * 1024

export interface RepairPlan {
  path: string
  /** The file as previewed; the repair refuses it if it changed since. */
  size: number
  mtime: number
  mode: RepairMode
  /** Why it can't be done, or null. */
  refused: string | null
  /** What will change, one line each. */
  changes: string[]
  /** What will not be kept. */
  dropped: string[]
  /** Tag blocks of other formats, kept as they are. */
  kept: string[]
  /** Salvage: the audio lost. */
  loss?: { samples: number; seconds: number; text: string }
  /** Whether the original is always kept in the holding folder (salvage, or rebuilt metadata), whatever was chosen. */
  originalKept: boolean
  /**
   * The file's bytes and this plan, hashed: the repair runs only when both
   * are still the same. null when the plan was refused.
   */
  token: string | null
}

/** What a repair would do, without the file's stamp. */
type PlanCore = Pick<RepairPlan, 'refused' | 'changes' | 'dropped' | 'kept' | 'loss' | 'originalKept'>

/** The preview token: the file's bytes and the plan. */
const planToken = (buf: Buffer, plan: PlanCore) =>
  createHash('sha256').update(buf).update(JSON.stringify([plan.refused, plan.changes, plan.dropped, plan.kept, plan.loss ?? null, plan.originalKept])).digest('hex')

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`
const secs = (s: number) => (s < 10 ? s.toFixed(2) : s.toFixed(1))

const TAG_NAMES: Record<TagSpan['kind'], string> = { id3v2: 'ID3v2', id3v1: 'ID3v1', apev2: 'APEv2', lyrics3: 'Lyrics3' }

function id3v1Text(tail: Buffer): string {
  const field = (from: number, to: number) => tail.toString('latin1', from, to).replace(/\0.*$/s, '').trim()
  const parts = [['title', field(3, 33)], ['artist', field(33, 63)], ['album', field(63, 93)]].filter(([, v]) => v)
  return parts.length ? ` (${parts.map(([k, v]) => `${k} "${v}"`).join(', ')})` : ''
}

/** A block whose body is whole and valid: only its length field was wrong, if anything. */
const isKeptAsIs = (b: MetaBlock) => b.problem === null || b.lengthFixed === true

/** Block types a repair may drop or write anew: a seek table (players seek without it) and padding. */
const REGENERATED = new Set([1, 3])

/**
 * Whether a seek table can be dropped (or, by a salvage, written anew):
 * only when it is strictly a seek table. Its length a whole number of seek
 * points, STREAMINFO's total known, every point read: samples rising and
 * inside the stream (placeholders at the end), offsets never falling; and
 * no other block's header in it.
 */
function seekTableDroppable(buf: Buffer, b: MetaBlock, total: number): boolean {
  const body = buf.subarray(b.offset + 4, b.offset + 4 + b.length)
  return b.length % 18 === 0 && total > 0 && seekTableProblem(body, total) === null && !innerBlock(buf, b.offset + 4, b.offset + 4 + b.length, total)
}

/**
 * The metadata blocks a repair keeps, and the lines that say what happens
 * to the others. Every block but a seek table or padding is kept byte for
 * byte, only its length field and last-block flag corrected; one that is
 * damaged refuses the repair. A damaged seek table is dropped only when
 * nothing else can be in it; a salvage writes a new one, and drops a cue
 * sheet whose tracks may point past the new end.
 */
function metadataPlan(buf: Buffer, layout: FlacLayout, mode: RepairMode): { keep: MetaBlock[]; changes: string[]; dropped: string[]; refused: string | null } {
  let refused: string | null = null
  const keep: MetaBlock[] = []
  const changes: string[] = []
  const dropped: string[] = []
  const total = layout.streamInfo?.totalSamples ?? 0
  layout.blocks.forEach((b, i) => {
    if (i === 0 || refused) return
    if (b.type === 3 && (mode === 'salvage' || !isKeptAsIs(b))) {
      if (!seekTableDroppable(buf, b, total)) {
        refused = `The SEEKTABLE block ${b.problem ? `is damaged (${b.problem})` : 'can\'t be checked'}${total ? '' : ' (STREAMINFO gives no total)'}, so it may hold other data and can't be ${mode === 'salvage' ? 'replaced' : 'dropped'} safely. Not repaired; look at the file by hand.`
      } else if (mode === 'salvage') changes.push('Write a new seek table (the old one points at the old frames)')
      else dropped.push(`A damaged SEEKTABLE block (${b.problem}): players seek without it`)
      return
    }
    if (mode === 'salvage' && b.type === 5 && layout.missingAtEnd > 0) { dropped.push('The cue sheet: its tracks may point past the new end'); return }
    if (isKeptAsIs(b)) {
      keep.push(b)
      if (b.lengthFixed) changes.push(`Correct the length field of the ${b.name} block`)
      return
    }
    refused = `The ${b.name} block is damaged (${b.problem}). A repair keeps every block but the seek table and padding exactly as it is, so it can't drop or rebuild this one. Not repaired; replace the file, or repair it by hand.`
  })
  if (layout.metadataProblem) changes.unshift(`Rebuild the metadata blocks: ${layout.metadataProblem}`)
  return { keep, changes, dropped, refused }
}

/** Whether the metadata must be rebuilt rather than copied as it is. */
const metadataDamaged = (layout: FlacLayout) => layout.metadataProblem !== null || layout.blocks.some(b => b.problem !== null)

/** Markers of tag formats, and of FLAC itself, in bytes a repair would remove. */
const MARKERS = ['ID3', '3DI', 'APETAGEX', 'LYRICSBEGIN', 'LYRICS200', 'TAG', 'fLaC']

/** The markers in buf between from and to. */
const markersIn = (buf: Buffer, from: number, to: number) => {
  const part = buf.subarray(from, to)
  return MARKERS.filter(m => part.includes(m, 0, 'latin1'))
}

/** Whether a frame header whose CRC-8 is right starts between from and to. */
function frameHeaderIn(buf: Buffer, from: number, to: number, si: NonNullable<FlacLayout['streamInfo']>): boolean {
  for (let i = buf.indexOf(0xff, from); i >= 0 && i < to; i = buf.indexOf(0xff, i + 1)) {
    if (i + 1 < buf.length && (buf[i + 1] & 0xfe) === 0xf8 && isFrameHeader(buf, i, si)) return true
  }
  return false
}

/** Signatures of common files (PNG, JPEG, RIFF, Ogg, ID3, FLAC, ZIP, PDF): none of them is audio frame data. */
const FILE_SIGNATURES = [Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('RIFF'), Buffer.from('OggS'), Buffer.from('ID3'), Buffer.from('fLaC'), Buffer.from('PK\x03\x04', 'latin1'), Buffer.from('%PDF')]

/**
 * Whether from..to is one frame cut off: a frame header there, shorter than
 * the largest whole frame in the stream, with no other frame header, no
 * tag marker or file signature and no run of text in it. Anything else
 * after the audio may be data, and is not removed.
 */
function partialFrame(buf: Buffer, layout: FlacLayout, from: number, to: number): boolean {
  const si = layout.streamInfo!
  const largest = Math.max(0, ...layout.frames.filter(f => f.end > f.start).map(f => f.end - f.start))
  if (!isFrameHeader(buf, from, si) || to - from >= largest) return false
  const part = buf.subarray(from, to)
  if (markersIn(buf, from, to).length || FILE_SIGNATURES.some(sig => part.includes(sig)) || frameHeaderIn(buf, from + 1, to, si)) return false
  let run = 0
  for (let i = from; i < to; i++) {
    const c = buf[i]
    run = (c >= 0x20 && c < 0x7f) || c === 0x0a || c === 0x0d || c === 0x09 ? run + 1 : 0
    if (run >= 32) return false
  }
  return true
}

/** The stretches of the file a repair of the metadata leaves out: whole blocks dropped, and bytes between blocks. */
function droppedRanges(layout: FlacLayout, keep: MetaBlock[]): Array<[number, number]> {
  const kept = new Set(keep.map(b => b.offset))
  const ranges: Array<[number, number]> = []
  let p = layout.blocks[0].offset
  for (const b of layout.blocks) {
    if (b.offset > p) ranges.push([p, b.offset])
    if (b.offset !== layout.blocks[0].offset && !kept.has(b.offset)) ranges.push([b.offset, b.offset + 4 + b.length])
    p = Math.max(p, b.offset + 4 + b.length)
  }
  if (layout.audioStart > p) ranges.push([p, layout.audioStart])
  return ranges
}

/**
 * What a repair would do to a file with this layout (buf: its bytes), with
 * the audio ending at `end` (one of the last frame's candidate ends; the
 * likeliest by default). The repair describes the end it uses again and
 * goes ahead only when that is what the preview showed.
 */
export function describeRepair(buf: Buffer, layout: FlacLayout, mode: RepairMode, end = layout.audioEnd): PlanCore {
  const si = layout.streamInfo
  const none = { changes: [], dropped: [], kept: [], originalKept: false }
  if (!si) return { ...none, refused: 'The STREAMINFO block, which describes the audio, is damaged: it cannot be rebuilt. Replace or re-rip the file.' }
  if (layout.audioStart < 0) return { ...none, refused: 'No audio frames were found. Replace or re-rip the file.' }
  if (layout.metadataUnexplained.length) {
    const n = layout.metadataUnexplained.reduce((sum, u) => sum + u.length, 0)
    return { ...none, refused: `${plural(n, 'byte')} of the metadata cannot be accounted for as whole, valid blocks, so a repair could lose tags or pictures without knowing. Not repaired; replace or re-rip the file, or repair it by hand.` }
  }
  if (layout.junkBefore) {
    const found = markersIn(buf, 0, layout.streamStart)
    return { ...none, refused: `${plural(layout.junkBefore, 'byte')} before the stream are not an ID3v2 tag${found.length ? ` (they hold ${found.join(', ')})` : ''}: they may be tag data of a kind not known here, and a repair never removes anything before the stream. Not repaired; look at the file by hand.` }
  }
  const nonZeroPadding = layout.blocks.find(b => b.type === 1 && b.problem !== null && !b.lengthFixed)
  if (nonZeroPadding) {
    return { ...none, refused: `A PADDING block holds bytes that are not zeros: they may be another block (tags or a picture) whose header is damaged. Not repaired; replace the file, or repair it by hand.` }
  }
  if (layout.blocks.filter(b => b.type === 4).length > 1) {
    return { ...none, refused: 'There are two tag blocks (VORBIS_COMMENT); a FLAC file has one, and a repair would have to choose. Not repaired; look at the file by hand.' }
  }
  if (layout.audioPastTotal) {
    return { ...none, refused: 'The audio runs past the length STREAMINFO gives (the file is longer than STREAMINFO says): STREAMINFO is wrong, not the audio, and this repair does not rewrite it. Not repaired.' }
  }
  const damagedSamples = layout.damaged.reduce((n, d) => n + d.samples, 0)
  const audioLost = damagedSamples > 0 || layout.missingAtEnd > 0
  if (mode === 'lossless' && audioLost) {
    const what = [
      damagedSamples ? `${secs(damagedSamples / si.sampleRate)} s of audio is damaged` : '',
      layout.missingAtEnd ? `the last ${secs(layout.missingAtEnd / si.sampleRate)} s are missing` : '',
    ].filter(Boolean).join(' and ')
    return { ...none, refused: `${what[0].toUpperCase()}${what.slice(1)}: no lossless repair can bring it back. Replace or re-rip it; Salvage (optional) keeps the rest.` }
  }
  if (mode === 'salvage' && !audioLost) return { ...none, refused: 'No audio is damaged or missing, so nothing would be salvaged. Use Repair, which keeps all the audio.' }
  const rebuild = mode === 'salvage' || metadataDamaged(layout)
  const meta = rebuild ? metadataPlan(buf, layout, mode) : { keep: [], changes: [], dropped: [], refused: null }
  if (meta.refused) return { ...none, refused: meta.refused }
  // What a rebuild of the metadata leaves out must hold no stream and no frame
  if (rebuild && droppedRanges(layout, meta.keep).some(([a, b]) => buf.subarray(a, b).includes('fLaC') || frameHeaderIn(buf, a, b, si))) {
    return { ...none, refused: 'The metadata that a repair would leave out holds what looks like FLAC audio (a stream marker or a frame header). Not repaired; look at the file by hand.' }
  }
  const changes: string[] = []
  const dropped = [...meta.dropped]
  changes.push(...meta.changes)
  // After the audio: tag blocks are kept; zeros are removed; anything else is refused
  const after = tagsAtEnd(buf, end)
  const partial = mode === 'salvage' && layout.missingAtEnd > 0 && after.junk > 0 && !after.junkZeros && partialFrame(buf, layout, end, end + after.junk)
  if (after.junk && !after.junkZeros && !partial) {
    const found = markersIn(buf, end, end + after.junk)
    {
      return { ...none, refused: `Non-standard tags / unrecognised data after the audio: ${plural(after.junk, 'byte')} after the audio are not zeros and not a whole tag block at the end of the file${found.length ? ` (they hold ${found.join(', ')})` : ''}. They may hold tag data, so a repair leaves them alone. If they are tags, Move to standard tags copies them into the FLAC's own tags; otherwise look at the file by hand.` }
    }
  }
  if (partial) changes.push(`Remove ${plural(after.junk, 'byte')} after the last whole frame (a cut-off frame); the original is kept in the holding folder`)
  else if (after.junk) changes.push(`Remove ${plural(after.junk, 'zero byte')} after the audio`)
  if (mode === 'lossless' && !si.md5Set) changes.push('Store the MD5 of the audio, worked out from the decoded audio')
  // Tag blocks of other formats: kept as they are, never removed here
  const tags = [
    ...layout.frontTags.map(tag => ({ tag, where: 'before the stream' })),
    ...after.tags.map(tag => ({ tag, where: 'after the audio' })),
  ]
  const kept = tags.map(({ tag, where }) => {
    if (where === 'before the stream') return `Keep the ${plural(tag.length, 'byte')} before the stream (an ID3v2 tag) as they are: Move to standard tags copies its values into the FLAC's own tags`
    const v1 = tag.kind === 'id3v1' ? id3v1Text(buf.subarray(tag.offset, tag.offset + 128)) : ''
    return `Keep the ${TAG_NAMES[tag.kind]} tag ${where}${v1} as it is: Move to standard tags copies its values into the FLAC's own tags`
  })
  if (mode === 'lossless' && changes.length === 0) {
    if (tags.length) {
      const names = [...new Set(tags.map(({ tag, where }) => `${TAG_NAMES[tag.kind]} ${where}`))].join(' and ')
      return { ...none, refused: `Nothing to repair: besides the audio, which is intact, the file has only non-standard tags (${names}), and Repair never removes tag data. Use Move to standard tags (the tag format fix): it copies their values into the FLAC's own tags, then removes them.` }
    }
    return { ...none, refused: 'Nothing to repair: the stream around the audio is sound. If the decode still fails, the audio may not match its MD5: replace or re-rip the file.' }
  }
  let loss: RepairPlan['loss']
  if (mode === 'salvage') {
    const where = layout.damaged.map(d => clock(d.atSample / si.sampleRate))
    const parts: string[] = []
    if (damagedSamples) parts.push(`${secs(damagedSamples / si.sampleRate)} s of damaged audio becomes silence at ${where.slice(0, 5).join(', ')}${where.length > 5 ? ` and ${where.length - 5} more places` : ''}`)
    if (layout.missingAtEnd) {
      const kept = (si.totalSamples - layout.missingAtEnd) / si.sampleRate
      parts.push(`The last ${secs(layout.missingAtEnd / si.sampleRate)} s are missing: the salvaged file is ${clock(kept)} long instead of ${clock(si.totalSamples / si.sampleRate)}`)
    }
    const samples = damagedSamples + layout.missingAtEnd
    loss = { samples, seconds: samples / si.sampleRate, text: `${parts.join('. ')}.` }
    changes.push('Keep every whole audio frame byte for byte, and store a new MD5 of the salvaged audio')
  } else {
    changes.push(`Keep the audio frames byte for byte (${plural(end - layout.audioStart, 'byte')})`)
  }
  return { refused: null, changes, dropped, kept, ...(loss ? { loss } : {}), originalKept: mode === 'salvage' || metadataDamaged(layout) }
}

async function statStamp(filePath: string) {
  const st = await fs.stat(filePath)
  return { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }
}

/** Why this path must not be rewritten in place, or null. */
async function fileProblem(filePath: string): Promise<string | null> {
  const st = await fs.lstat(filePath)
  if (st.isSymbolicLink()) return 'It is a symbolic link: repair the file it points to, by its own path.'
  if (!st.isFile()) return 'It is not a regular file.'
  if (st.nlink > 1) return `It is a hard link (${st.nlink} names for one file): a repair writes a new file, so the other names would keep the old one. Not repaired.`
  if (!(st.mode & 0o200)) return 'It is read-only: a repair would replace a file that was set not to change. Make it writable first if it should be repaired.'
  if (st.size > MAX_REPAIR_BYTES) return `Too large to repair here (over ${MAX_REPAIR_BYTES >> 20} MB).`
  return null
}

async function readLayout(filePath: string): Promise<{ buf: Buffer; layout: FlacLayout } | { refused: string }> {
  if (path.extname(filePath).toLowerCase() !== '.flac') return { refused: 'Only FLAC files can be repaired here.' }
  const problem = await fileProblem(filePath)
  if (problem) return { refused: problem }
  const buf = await fs.readFile(filePath)
  try {
    return { buf, layout: readFlacLayout(buf) }
  } catch (err) {
    if (err instanceof OggFlacError) return { refused: 'This is FLAC in an Ogg container (Ogg FLAC), not a native FLAC file: it is not repaired here.' }
    if (err instanceof NotFlacError) return { refused: 'No FLAC stream was found in the file. Replace or re-rip it.' }
    throw err
  }
}

/** What a repair of this file would do. Reads the file; changes nothing. */
export async function planRepair(filePath: string, mode: RepairMode): Promise<RepairPlan> {
  const stamp = await statStamp(filePath)
  const base = { path: filePath, ...stamp, mode }
  const read = await readLayout(filePath)
  if ('refused' in read) return { ...base, refused: read.refused, changes: [], dropped: [], kept: [], originalKept: false, token: null }
  const plan = describeRepair(read.buf, read.layout, mode)
  return { ...base, ...plan, token: plan.refused ? null : planToken(read.buf, plan) }
}

// --- Building the new file -------------------------------------------------------

function blockHeader(type: number, length: number, last: boolean): Buffer {
  const h = Buffer.alloc(4)
  h[0] = (last ? 0x80 : 0) | type
  h.writeUIntBE(length, 1, 3)
  return h
}

/** fLaC, STREAMINFO (with these changes) and the kept blocks. */
function metadataBytes(buf: Buffer, layout: FlacLayout, keep: MetaBlock[], streamInfo: Buffer): Buffer {
  const bodies = keep.map(b => ({ type: b.type, body: buf.subarray(b.offset + 4, b.offset + 4 + b.length) }))
  const parts: Buffer[] = [Buffer.from('fLaC', 'latin1'), blockHeader(0, 34, bodies.length === 0), streamInfo]
  bodies.forEach((b, i) => parts.push(blockHeader(b.type, b.body.length, i === bodies.length - 1), b.body))
  return Buffer.concat(parts)
}

const streamInfoBody = (buf: Buffer, layout: FlacLayout) => Buffer.from(buf.subarray(layout.blocks[0].offset + 4, layout.blocks[0].offset + 4 + 34))

/**
 * A new file in three parts: the ID3v2 tags in front and the tag blocks
 * after the audio, both as they were, and the FLAC stream between, which
 * is what gets proved. md5At: where STREAMINFO's MD5 is in the stream.
 */
interface NewFile { head: Buffer; stream: Buffer; tail: Buffer; md5At: number; blocks: MetaBlock[] }

const MD5_AT = 4 + 4 + 18

function tagBytes(buf: Buffer, layout: FlacLayout, end: number): { head: Buffer; tail: Buffer } {
  const tail = tagsAtEnd(buf, end).tags
  return {
    head: Buffer.concat(layout.frontTags.map(t => buf.subarray(t.offset, t.offset + t.length))),
    tail: Buffer.concat(tail.map(t => buf.subarray(t.offset, t.offset + t.length))),
  }
}

/** The new file of a lossless repair, ending the audio at `end`. */
function losslessBytes(buf: Buffer, layout: FlacLayout, end: number): NewFile {
  const keep = metadataDamaged(layout) ? metadataPlan(buf, layout, 'lossless').keep : null
  const meta = keep
    ? metadataBytes(buf, layout, keep, streamInfoBody(buf, layout))
    : buf.subarray(layout.streamStart, layout.audioStart)
  const blocks = keep ? [layout.blocks[0], ...keep] : layout.blocks
  return { ...tagBytes(buf, layout, end), stream: Buffer.concat([meta, buf.subarray(layout.audioStart, end)]), md5At: MD5_AT, blocks }
}

// CRCs as in flacStructure.ts, for the frames a salvage makes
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

function utf8Number(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  const bytes: number[] = []
  let len = 2
  while (n >= 2 ** (len * 5 + 1) && len < 7) len++
  for (let i = len - 1; i > 0; i--) { bytes.unshift(0x80 | (n % 64)); n = Math.floor(n / 64) }
  const lead = len === 7 ? 0xfe : (0xff << (8 - len)) & 0xff
  return Buffer.from([lead | n, ...bytes])
}

/**
 * A frame of digital silence: every channel a CONSTANT subframe of 0. In a
 * fixed-blocksize stream `number` is the frame number, else the first sample.
 */
export function silentFrame(number: number, blocksize: number, channels: number, bps: number, variable: boolean): Buffer {
  const header = Buffer.concat([
    Buffer.from([0xff, variable ? 0xf9 : 0xf8, 0x70, (channels - 1) << 4]),
    utf8Number(number),
    Buffer.from([(blocksize - 1) >> 8, (blocksize - 1) & 0xff]),
  ])
  let c8 = 0
  for (const b of header) c8 = CRC8[c8 ^ b]
  // Each subframe: an 8-bit header of 0 (CONSTANT) and a 0 sample of bps bits
  const body = Buffer.alloc(Math.ceil(channels * (8 + bps) / 8))
  const frame = Buffer.concat([header, Buffer.from([c8]), body, Buffer.alloc(2)])
  let c16 = 0
  for (let i = 0; i < frame.length - 2; i++) c16 = ((c16 << 8) & 0xffff) ^ CRC16[(c16 >> 8) ^ frame[i]]
  frame.writeUInt16BE(c16, frame.length - 2)
  return frame
}

/**
 * The new file of a salvage: whole frames kept, damaged stretches as
 * silence, ending at the last whole frame. STREAMINFO gets the new total,
 * frame sizes unknown (0) and no MD5 yet.
 */
function salvageBytes(buf: Buffer, layout: FlacLayout, end: number): NewFile {
  const si = layout.streamInfo!
  const fixed = buf[layout.audioStart + 1] === 0xf8
  const parts: Buffer[] = []
  const damaged = new Map(layout.damaged.map(d => [d.atSample, d.samples]))
  let sample = 0
  layout.frames.forEach((f, i) => {
    const gap = damaged.get(sample)
    if (gap) {
      for (let s = sample; s < sample + gap; s += si.maxBlock) {
        const n = Math.min(si.maxBlock, sample + gap - s)
        if (fixed && (n !== si.maxBlock || s % si.maxBlock)) throw new RepairRefused('The damaged stretch does not line up with the frames, so it cannot be filled with silence.')
        parts.push(silentFrame(fixed ? s / si.maxBlock : s, n, si.channels, si.bps, !fixed))
      }
      sample += gap
    }
    if (f.firstSample !== sample) throw new RepairRefused('The frames could not be put back in order.')
    parts.push(buf.subarray(f.start, i === layout.frames.length - 1 ? end : f.end))
    sample += f.samples
  })
  const info = streamInfoBody(buf, layout)
  info.writeUIntBE(0, 4, 3); info.writeUIntBE(0, 7, 3)
  info[13] = (info[13] & 0xf0) | Math.floor(sample / 2 ** 32)
  info.writeUInt32BE(sample % 2 ** 32, 14)
  info.fill(0, 18, 34)
  const keep = metadataPlan(buf, layout, 'salvage').keep
  const meta = metadataBytes(buf, layout, keep, info)
  return { ...tagBytes(buf, layout, end), stream: Buffer.concat([meta, ...parts]), md5At: MD5_AT, blocks: [layout.blocks[0], ...keep] }
}

// --- Tools -------------------------------------------------------------------------

/** SHA-256 of the decoded audio (ffmpeg, as 32-bit PCM), or null when ffmpeg decodes nothing. */
export async function pcmHash(filePath: string, ffmpeg: string): Promise<string | null> {
  const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
  const { stdout } = await spawnTool(ffmpeg, ['-nostdin', '-v', 'quiet', '-i', filePath, '-map', '0:a:0', '-c:a', 'pcm_s32le', '-f', 'hash', '-hash', 'sha256', '-'],
    { timeoutMs, file: filePath, allowFailure: true })
  return stdout.match(/SHA256=([0-9a-f]{64})/)?.[1] ?? null
}

/** The MD5 FLAC stores (of the raw samples, little-endian, signed), from flac's decode. */
async function decodedMd5(filePath: string, flac: string): Promise<Buffer> {
  const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
  const md5 = createHash('md5')
  const { code, stderr } = await spawnTool(flac, ['-d', '-c', '-s', '--force-raw-format', '--endian=little', '--sign=signed', filePath],
    { timeoutMs, file: filePath, allowFailure: true, onStdout: chunk => { md5.update(chunk) } })
  if (code !== 0) throw new RepairRefused(`The repaired audio did not decode: ${stderr.trim().split('\n')[0]}`)
  return md5.digest()
}

/** flac -t: null when it passes with an MD5 that matches, else what it said. */
async function flacTestProblem(filePath: string, flac: string): Promise<string | null> {
  const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
  const { code, stderr } = await spawnTool(flac, ['-t', '-s', filePath], { timeoutMs, file: filePath, allowFailure: true })
  const said = stderr.split('\n').map(l => l.replace(`${filePath}: `, '').trim()).filter(Boolean)
  if (code !== 0 || said.length) return said[0] ?? `flac exited with code ${code}`
  return null
}

/**
 * Whether the new stream's metadata reads back as intended, by metaflac and
 * by Graffiti's own FLAC tag and picture readers: the blocks in order
 * (padding and seek tables aside), every comment, every picture. null when
 * it does, else what differs.
 */
async function metadataReadBack(bare: string, buf: Buffer, blocks: MetaBlock[], original: MetaBlock[], metaflac: string): Promise<string | null> {
  // Every block of the original but a seek table or padding, byte for byte, in order
  const body = (b: Buffer, at: number, n: number) => b.subarray(at + 4, at + 4 + n)
  const out = await fs.readFile(bare)
  const written: Array<{ type: number; body: Buffer }> = []
  for (let p = 4 + 4 + 34, last = (out[4] & 0x80) !== 0; !last && p + 4 <= out.length;) {
    const type = out[p] & 0x7f
    const n = out.readUIntBE(p + 1, 3)
    last = (out[p] & 0x80) !== 0
    if (!REGENERATED.has(type)) written.push({ type, body: body(out, p, n) })
    p += 4 + n
  }
  const wanted = original.filter(b => !REGENERATED.has(b.type)).map(b => ({ type: b.type, body: body(buf, b.offset, b.length) }))
  if (written.length !== wanted.length || wanted.some((w, i) => w.type !== written[i].type || !w.body.equals(written[i].body))) {
    return 'a metadata block of the original is not in the repaired file byte for byte'
  }
  const listed = await spawnTool(metaflac, ['--list', bare], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: bare, allowFailure: true })
  if (listed.code !== 0) return `metaflac --list failed: ${listed.stderr.trim().split('\n')[0]}`
  const types = (list: number[]) => list.filter(t => t !== 1 && t !== 3).join(',')
  const read = [...listed.stdout.matchAll(/^\s*type: (\d+)/gm)].map(m => Number(m[1]))
  if (types(read) !== types(blocks.map(b => b.type))) return `metaflac lists blocks ${types(read)}, not ${types(blocks.map(b => b.type))}`
  // Comments, as the FLAC driver reads them
  const want: TagMap = {}
  for (const b of blocks.filter(x => x.type === 4)) {
    const comments = parseVorbisComment(buf.subarray(b.offset + 4, b.offset + 4 + b.length)).comments
    for (const c of comments) addVorbisComment(want, c)
  }
  const vc = await spawnTool(metaflac, ['--no-utf8-convert', '--with-filename', '--list', '--block-type=VORBIS_COMMENT', bare], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: bare, allowFailure: true })
  const got = vc.code === 0 ? parseFlacCommentList(vc.stdout, [bare])?.[0] : null
  if (!got || !isDeepStrictEqual(got, want)) return 'the tags do not read back as they were'
  // Pictures, as the art reader reads them
  const pictures = blocks.filter(b => b.type === 6).length
  if ((await extractAllFlacArt(bare)).length !== pictures) return 'the pictures do not read back as they were'
  return null
}

/** SHA-256 of a file, read as a stream. */
async function hashFile(p: string): Promise<string> {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(p)) h.update(chunk as Buffer)
  return h.digest('hex')
}

async function flush(p: string, folder = false): Promise<void> {
  let fh: fs.FileHandle
  try { fh = await fs.open(p, 'r') } catch (err) { if (folder) return; throw err }
  try { await fh.sync() } catch (err) { if (!folder) throw err } finally { await fh.close() }
}

/**
 * Writes the original's bytes (data, as read for the repair) into the
 * holding folder under the file's path in the library; a name taken gets
 * " (2)"... Never replaces. The copy is flushed and read back, and every
 * folder on the way flushed, so it is on disk before the original is.
 */
export async function copyToHolding(data: Buffer, file: string, root: string, holding: string): Promise<string> {
  if (!isWithin(root, path.resolve(file))) throw new RepairRefused('Only files in the library can be repaired.')
  if (!isWithin(root, holding)) throw new RepairRefused('The holding folder must be inside the library.')
  const wanted = path.join(holding, path.relative(root, file))
  await ensureSafeDirectory(root, path.dirname(wanted))
  const ext = path.extname(wanted)
  for (let n = 1; n <= 1000; n++) {
    const dest = n === 1 ? wanted : path.join(path.dirname(wanted), `${path.basename(wanted, ext)} (${n})${ext}`)
    let fh: fs.FileHandle
    try {
      fh = await fs.open(dest, 'wx')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    try {
      try {
        await fh.writeFile(data)
        await fh.sync()
      } finally {
        await fh.close()
      }
      if (await hashFile(dest) !== sha256(data)) throw new Error('The copy in the holding folder did not read back as written')
      // Each folder's entry, up to the library's root
      for (let dir = path.dirname(dest); ; dir = path.dirname(dir)) {
        await flush(dir, true)
        if (dir === path.resolve(root) || dir === path.dirname(dir)) break
      }
    } catch (err) {
      // No half-written copy is left behind
      await fs.rm(dest, { force: true })
      throw err
    }
    return dest
  }
  throw new Error('No free name in the holding folder')
}

// --- The repair ----------------------------------------------------------------------

export interface RepairResult {
  path: string
  mode: RepairMode
  changes: string[]
  dropped: string[]
  kept: string[]
  loss?: RepairPlan['loss']
  /** Where the original was kept, or null. */
  heldAt: string | null
  /**
   * What proved the repair: flac -t passed with the MD5, and for lossless the
   * PCM hashes. pcmMatch false: ffmpeg read the damaged original differently
   * (its metadata misled it); the original's own MD5 is the proof then.
   */
  proof: { pcmBefore: string | null; pcmAfter: string | null; md5: 'original' | 'new'; pcmMatch?: boolean }
}

export interface RepairOptions {
  bins: RepairBins
  /** The file as previewed: its stamp and the preview's token. */
  expect: { size: number; mtime: number; token: string }
  /**
   * The holding folder. The original is copied there first, unless
   * onlyWhenNeeded and the plan doesn't need it (salvage and rebuilt
   * metadata always do). null: never; then those are refused.
   */
  keep: { root: string; holding: string; onlyWhenNeeded?: boolean } | null
}

const sameStamp = (a: { size: number; mtime: number }, b: { size: number; mtime: number }) => a.size === b.size && a.mtime === b.mtime
const changedSince = (file: string) => new RepairRefused(`${path.basename(file)} changed since the preview: look at it again first.`)

/**
 * Repairs one file as its preview showed. The caller holds the file's path
 * lock. Throws RepairRefused (nothing changed) when the file changed since
 * the preview, the repair is not possible, or its result can't be proved.
 */
export async function repairFile(filePath: string, mode: RepairMode, opts: RepairOptions): Promise<RepairResult> {
  // The path itself: not a link, not read-only, one name
  const problem = await fileProblem(filePath)
  if (problem) throw new RepairRefused(problem)
  if (!sameStamp(await statStamp(filePath), opts.expect)) throw changedSince(filePath)
  const read = await readLayout(filePath)
  if ('refused' in read) throw new RepairRefused(read.refused)
  const { buf, layout } = read
  if (buf.length !== opts.expect.size) throw changedSince(filePath)
  const original = sha256(buf)
  // The plan must be the preview's, for the same bytes
  const plan = describeRepair(buf, layout, mode)
  if (planToken(buf, plan) !== opts.expect.token) throw changedSince(filePath)
  if (plan.refused) throw new RepairRefused(plan.refused)
  if (plan.originalKept && !opts.keep) {
    throw new RepairRefused(mode === 'salvage'
      ? 'A salvage always keeps the original in the holding folder.'
      : 'A repair that rebuilds the metadata always keeps the original in the holding folder, and none was given.')
  }
  const keepCopy = opts.keep && (!opts.keep.onlyWhenNeeded || plan.originalKept) ? opts.keep : null
  const si = layout.streamInfo!
  const pcmBefore = mode === 'lossless' ? await pcmHash(filePath, opts.bins.ffmpeg) : null
  if (mode === 'lossless' && !pcmBefore && !si.md5Set) {
    throw new RepairRefused('The original neither decodes with ffmpeg nor has an MD5, so a repair could not be proved to keep the audio.')
  }
  const same = JSON.stringify(plan)
  // The first proof that failed is the reason; another end that would differ from the preview is not
  let proofProblem: string | null = null
  let differs = false
  // One try per candidate end of the last frame, the likeliest first; only
  // those for which the repair is exactly what the preview showed
  for (const end of layout.lastFrameEnds.slice(0, 8)) {
    if (JSON.stringify(describeRepair(buf, layout, mode, end)) !== same) {
      differs = true
      continue
    }
    // The original's blocks every repair must keep: all of them, but for a salvage's dropped cue sheet
    const originalBlocks = layout.blocks.slice(1).filter(b => !(mode === 'salvage' && b.type === 5 && layout.missingAtEnd > 0))
    const { head, stream, tail, md5At, blocks } = mode === 'lossless' ? losslessBytes(buf, layout, end) : salvageBytes(buf, layout, end)
    // Only zeros are removed after the audio (describeRepair refuses anything else)
    const after = tagsAtEnd(buf, end)
    const onlyZerosRemoved = after.junk === 0 || after.junkZeros
    let result: RepairResult | null = null
    let heldAt: string | null = null
    try {
      await replaceViaWorkFile(filePath, async work => {
        // The stream is proved on its own (tag blocks around it would read as
        // lost sync), then put between the tags as they were
        const bare = `${work}.stream`
        let proved: Buffer
        try {
          await fs.writeFile(bare, stream, { flag: 'wx' })
          // No MD5 (or a salvage): store the MD5 of what the new file decodes to
          const md5 = mode === 'salvage' || !si.md5Set ? 'new' : 'original'
          if (md5 === 'new') {
            const sum = await decodedMd5(bare, opts.bins.flac)
            const fh = await fs.open(bare, 'r+')
            try { await fh.write(sum, 0, 16, md5At) } finally { await fh.close() }
          }
          if (mode === 'salvage') {
            await runTool(opts.bins.metaflac, ['--add-seekpoint=10s', bare], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: filePath })
          }
          // The proof: a clean flac -t (frames and MD5), and for lossless the same decoded audio
          const testProblem = await flacTestProblem(bare, opts.bins.flac)
          if (testProblem) throw new RepairRefused(`The repaired file does not pass flac -t: ${testProblem}`)
          // Every block, comment and picture reads back
          const readBack = await metadataReadBack(bare, buf, blocks, originalBlocks, opts.bins.metaflac)
          if (readBack) throw new RepairRefused(`The repaired file's metadata does not read back as intended: ${readBack}`)
          const pcmAfter = mode === 'lossless' ? await pcmHash(bare, opts.bins.ffmpeg) : null
          const pcmMatch = pcmAfter === pcmBefore
          // ffmpeg may misread an original whose metadata is damaged; the MD5 the encoder stored is the proof then
          if (mode === 'lossless' && pcmBefore && !pcmMatch && !(md5 === 'original' && plan.originalKept && onlyZerosRemoved)) {
            throw new RepairRefused('The repaired file decodes to different audio')
          }
          proved = await fs.readFile(bare)
          result = {
            path: filePath, mode, changes: plan.changes, dropped: plan.dropped, kept: plan.kept, ...(plan.loss ? { loss: plan.loss } : {}),
            heldAt: null, proof: { pcmBefore, pcmAfter, md5, ...(mode === 'lossless' ? { pcmMatch } : {}) },
          }
        } finally {
          await fs.rm(bare, { force: true })
        }
        // Written in its three parts, without joining them in memory
        const fh = await fs.open(work, 'wx')
        const wrote = createHash('sha256')
        try {
          for (const part of [head, proved, tail]) { await fh.write(part); wrote.update(part) }
          await fh.sync()
        } finally {
          await fh.close()
        }
        // What is on disk is what was proved, with the tags around it
        if (await hashFile(work) !== wrote.digest('hex')) throw new RepairRefused('The repaired file did not read back as written')
        // Not changed meanwhile by anything else
        if (!sameStamp(await statStamp(filePath), opts.expect)) throw changedSince(filePath)
        // The copy is of the bytes the repair read, not of what is on disk now
        const copy = keepCopy ? await copyToHolding(buf, filePath, keepCopy.root, keepCopy.holding) : null
        // Last, before the rename: the original's bytes are still the ones read
        if (await hashFile(filePath) !== original) {
          if (copy) await fs.rm(copy, { force: true })
          throw changedSince(filePath)
        }
        heldAt = copy
        result!.heldAt = heldAt
      })
    } catch (err) {
      // Past the holding copy only the rename is left: the original is as it was
      if (heldAt) throw new RepairNotSwapped(err as Error, heldAt)
      if (!(err instanceof RepairRefused) || /changed since/.test(err.message)) throw err
      proofProblem ??= err.message
      continue
    }
    await flush(path.dirname(filePath), true)
    return result!
  }
  const why = proofProblem ?? (differs ? 'with the audio ending anywhere else, the repair would differ from the preview' : 'the repair could not be proved')
  throw new RepairRefused(`Not repaired: ${why}. The file was not changed.`)
}

// --- As a job, on library files ------------------------------------------------------

export interface RepairRequest {
  /** Each file with its size, mtime and token as the preview gave them. */
  files: Array<{ path: string; size: number; mtime: number; token: string }>
  mode: RepairMode
  /** Lossless only: keep the original in the holding folder (default true). Salvage always does. */
  keepOriginal?: boolean
}

export interface RepairJobResult {
  repaired: RepairResult[]
  /** heldAt: where a copy of the original was left, when the repair failed after making it. */
  refused: Array<{ path: string; error: string; heldAt?: string }>
}

/** What the repair job needs besides the request. */
export interface RepairJobDeps {
  db: Database.Database
  config: Config
  /** Reads a file again into the index (scanner.ts). */
  rescanFile: (filePath: string) => Promise<void>
}

/** Why a file can't be repaired now as indexed, or null. */
async function indexProblem(db: Database.Database, filePath: string): Promise<string | null> {
  const row = getTrackByPath(db, filePath)
  if (!row) return `${path.basename(filePath)} is not in the library index`
  return changedOnDisk(row)
}

/** Previews of a repair of these library files. */
export async function previewRepairs(db: Database.Database, paths: string[], mode: RepairMode): Promise<RepairPlan[]> {
  const plans: RepairPlan[] = []
  for (const p of [...new Set(paths)]) {
    const problem = await indexProblem(db, p)
    if (problem) {
      plans.push({ path: p, size: 0, mtime: 0, mode, refused: problem, changes: [], dropped: [], kept: [], originalKept: false, token: null })
      continue
    }
    plans.push(await planRepair(p, mode).catch(err => ({ path: p, size: 0, mtime: 0, mode, refused: (err as Error).message, changes: [], dropped: [], kept: [], originalKept: false, token: null })))
  }
  return plans
}

/**
 * Repairs files as previewed, one at a time, each under its path lock. A
 * file refused is left as it was; the others go on. Each repaired file is
 * read into the index again and decoded again, so Health shows the result.
 */
export async function runRepairs(request: RepairRequest, deps: RepairJobDeps, progress: (done: number) => void, signal?: AbortSignal): Promise<RepairJobResult> {
  const { config, db } = deps
  const bins = { flac: config.bins.flac, ffmpeg: config.bins.ffmpeg, metaflac: config.bins.metaflac }
  const root = path.resolve(config.libraryPath)
  // The original is kept unless the user chose not to; salvage and rebuilt metadata keep it regardless
  const keep = { root, holding: holdingFolder(config), onlyWhenNeeded: request.mode === 'lossless' && request.keepOriginal === false }
  const policy = healthPolicy(config)
  const result: RepairJobResult = { repaired: [], refused: [] }
  let done = 0
  for (const file of request.files) {
    if (signal?.aborted) break
    try {
      if (!isWithin(root, path.resolve(file.path))) throw new RepairRefused('Only files in the library can be repaired')
      const repaired = await withPathLock(file.path, async () => {
        const problem = await indexProblem(db, file.path)
        if (problem) throw new RepairRefused(problem)
        return repairFile(file.path, request.mode, { bins, expect: { size: file.size, mtime: file.mtime, token: file.token }, keep })
      })
      result.repaired.push(repaired)
      log.info('integrity', `${request.mode === 'salvage' ? 'Salvaged' : 'Repaired'}: ${repaired.changes.join('; ')}`, {
        path: file.path, details: { mode: request.mode, heldAt: repaired.heldAt, dropped: repaired.dropped, kept: repaired.kept, loss: repaired.loss ?? null, proof: repaired.proof },
      })
      // The index and the decode result follow the new file
      await uncancellable(async () => {
        await deps.rescanFile(file.path)
        const facts = await decodeFacts(file.path, { ffmpeg: config.bins.ffmpeg, flac: config.bins.flac })
        const st = await fs.stat(file.path)
        saveProbeResult(db, file.path, 'decode', { size: st.size, mtime: Math.floor(st.mtimeMs / 1000), at: Date.now(), ...facts }, policy)
      }).catch(err => log.warn('integrity', `Repaired, but not checked again: ${(err as Error).message}`, { path: file.path }))
    } catch (err) {
      if (isCancelled(err)) throw err
      const heldAt = err instanceof RepairNotSwapped ? err.heldAt : undefined
      result.refused.push({ path: file.path, error: (err as Error).message, ...(heldAt ? { heldAt } : {}) })
      log.warn('integrity', `Not ${request.mode === 'salvage' ? 'salvaged' : 'repaired'}: ${(err as Error).message}`, { path: file.path, details: { mode: request.mode, ...(heldAt ? { heldAt } : {}) } })
    }
    progress(++done)
  }
  return result
}

// Repairs for FLAC files the full decode flags (decodeErrors.ts). Two kinds:
// - lossless: the audio frames are kept byte for byte; only what is around
//   them changes: junk before or after the stream is removed, damaged
//   metadata blocks are rebuilt from what can be read, an unset MD5 is
//   filled from the decoded audio. Refused when any audio frame is damaged
//   or missing.
// - salvage (opt-in, loses audio): the whole frames are kept byte for byte,
//   each damaged stretch becomes silence and a file cut short ends at its
//   last whole frame. The preview names how much audio is lost, and where.
//   The original always goes to the holding folder.
// Every repair is proved before it replaces the file: the new file passes
// flac -t with an MD5, and for lossless repairs its decoded audio (PCM hash)
// is the same as the original's; where ffmpeg can't decode the original,
// the original's own MD5 must match instead. Writes go to a work file in the
// same folder, are flushed, then renamed over the original (workFile.ts),
// under the file's path lock; a file that changed since the preview is
// refused. The original is copied to the holding folder first, unless the
// user chose not to (lossless only).
//
// Tag data is never removed. Tag blocks of other formats around the stream
// (ID3v2 in front; APEv2, ID3v1, Lyrics3 after the audio) are not junk: both
// kinds of repair keep them byte for byte, and only bytes no format claims
// are removed. Moving their values into the FLAC's own tags is the tag
// format fix's job ("Move to standard tags"), not this one's.
import fs from 'fs/promises'
import { constants as fsConstants } from 'fs'
import path from 'path'
import { createHash } from 'crypto'

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')
import { readFlacLayout, tagsAtEnd, NotFlacError, type FlacLayout, type MetaBlock, type TagSpan } from './flacStructure.js'
import { replaceViaWorkFile } from '../workFile.js'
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
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`
const secs = (s: number) => (s < 10 ? s.toFixed(2) : s.toFixed(1))

const TAG_NAMES: Record<TagSpan['kind'], string> = { id3v2: 'ID3v2', id3v1: 'ID3v1', apev2: 'APEv2', lyrics3: 'Lyrics3' }

function id3v1Text(tail: Buffer): string {
  const field = (from: number, to: number) => tail.toString('latin1', from, to).replace(/\0.*$/s, '').trim()
  const parts = [['title', field(3, 33)], ['artist', field(33, 63)], ['album', field(63, 93)]].filter(([, v]) => v)
  return parts.length ? ` (${parts.map(([k, v]) => `${k} "${v}"`).join(', ')})` : ''
}

const isRebuilt = (b: MetaBlock) => b.problem !== null && b.type === 4 && b.vendor !== undefined
const isKeptAsIs = (b: MetaBlock) => b.problem === null || (b.lengthFixed === true && b.type !== 4)

/** The metadata blocks a repair keeps, and the lines that say what happens to the others. */
function metadataPlan(layout: FlacLayout, mode: RepairMode): { keep: MetaBlock[]; changes: string[]; dropped: string[] } {
  const keep: MetaBlock[] = []
  const changes: string[] = []
  const dropped: string[] = []
  layout.blocks.forEach((b, i) => {
    if (i === 0) return
    if (mode === 'salvage' && b.type === 3) { if (b.problem === null) changes.push('Write a new seek table (the old one points at the old frames)'); return }
    if (mode === 'salvage' && b.type === 5 && layout.missingAtEnd > 0) { dropped.push('The cue sheet: its tracks may point past the new end'); return }
    if (isKeptAsIs(b)) {
      keep.push(b)
      if (b.lengthFixed) changes.push(`Correct the length field of the ${b.name} block`)
    } else if (isRebuilt(b)) {
      keep.push(b)
      changes.push(`Rebuild the tag block (${b.problem}): ${plural(b.comments!.length, 'comment')} kept`)
      if (b.commentsComplete === false) dropped.push('Any comments after the damage in the tag block: re-tag the file afterwards to fill them')
    } else {
      dropped.push(`A damaged ${b.name} block (${b.problem})${b.type === 6 ? ': add the picture again afterwards' : b.type === 3 ? ': players seek without it' : ''}`)
    }
  })
  if (layout.metadataProblem) changes.unshift(`Rebuild the metadata blocks: ${layout.metadataProblem}`)
  return { keep, changes, dropped }
}

/** Whether the metadata must be rebuilt rather than copied as it is. */
const metadataDamaged = (layout: FlacLayout) => layout.metadataProblem !== null || layout.blocks.some(b => b.problem !== null)

/** What a repair would do to a file with this layout (buf: its bytes). */
export function describeRepair(buf: Buffer, layout: FlacLayout, mode: RepairMode): Pick<RepairPlan, 'refused' | 'changes' | 'dropped' | 'kept' | 'loss'> {
  const si = layout.streamInfo
  const none = { changes: [], dropped: [], kept: [] }
  if (!si) return { ...none, refused: 'The STREAMINFO block, which describes the audio, is damaged: it cannot be rebuilt. Replace or re-rip the file.' }
  if (layout.audioStart < 0) return { ...none, refused: 'No audio frames were found. Replace or re-rip the file.' }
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
  const meta = mode === 'salvage' || metadataDamaged(layout) ? metadataPlan(layout, mode) : { keep: [], changes: [], dropped: [] }
  const changes: string[] = []
  const dropped = [...meta.dropped]
  if (layout.junkBefore) changes.push(`Remove ${plural(layout.junkBefore, 'byte')} of junk before the stream`)
  changes.push(...meta.changes)
  const t = layout.trailing
  if (t?.junk) changes.push(`Remove ${plural(t.junk, 'byte')} of unrecognised data after the audio${t.junkZeros ? ' (zeros)' : ''}`)
  if (mode === 'lossless' && !si.md5Set) changes.push('Store the MD5 of the audio, worked out from the decoded audio')
  // Tag blocks of other formats: kept as they are, never removed here
  const tags = [
    ...layout.frontTags.map(tag => ({ tag, where: 'before the stream' })),
    ...endTags(buf, layout).map(tag => ({ tag, where: 'after the audio' })),
  ]
  const kept = tags.map(({ tag, where }) => {
    const v1 = tag.kind === 'id3v1' ? id3v1Text(buf.subarray(tag.offset, tag.offset + 128)) : ''
    return `Keep the ${TAG_NAMES[tag.kind]} tag ${where}${v1} as it is: Move to standard tags copies its values into the FLAC's own tags`
  })
  if (mode === 'lossless' && changes.length === 0) {
    if (tags.length) {
      const names = [...new Set(tags.map(({ tag }) => TAG_NAMES[tag.kind]))].join(' and ')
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
    changes.push(`Keep the audio frames byte for byte (${plural(layout.audioEnd - layout.audioStart, 'byte')})`)
  }
  return { refused: null, changes, dropped, kept, ...(loss ? { loss } : {}) }
}

async function statStamp(filePath: string) {
  const st = await fs.stat(filePath)
  return { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }
}

async function readLayout(filePath: string): Promise<{ buf: Buffer; layout: FlacLayout } | { refused: string }> {
  if (path.extname(filePath).toLowerCase() !== '.flac') return { refused: 'Only FLAC files can be repaired here.' }
  const st = await fs.stat(filePath)
  if (st.size > MAX_REPAIR_BYTES) return { refused: `Too large to repair here (over ${MAX_REPAIR_BYTES >> 20} MB).` }
  const buf = await fs.readFile(filePath)
  try {
    return { buf, layout: readFlacLayout(buf) }
  } catch (err) {
    if (err instanceof NotFlacError) return { refused: 'No FLAC stream was found in the file. Replace or re-rip it.' }
    throw err
  }
}

/** What a repair of this file would do. Reads the file; changes nothing. */
export async function planRepair(filePath: string, mode: RepairMode): Promise<RepairPlan> {
  const stamp = await statStamp(filePath)
  const base = { path: filePath, ...stamp, mode }
  const read = await readLayout(filePath)
  if ('refused' in read) return { ...base, refused: read.refused, changes: [], dropped: [], kept: [] }
  return { ...base, ...describeRepair(read.buf, read.layout, mode) }
}

// --- Building the new file -------------------------------------------------------

function blockHeader(type: number, length: number, last: boolean): Buffer {
  const h = Buffer.alloc(4)
  h[0] = (last ? 0x80 : 0) | type
  h.writeUIntBE(length, 1, 3)
  return h
}

function vorbisBody(vendor: string, comments: string[]): Buffer {
  const parts: Buffer[] = []
  const field = (s: string) => { const b = Buffer.from(s, 'utf8'); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); parts.push(n, b) }
  field(vendor)
  const count = Buffer.alloc(4); count.writeUInt32LE(comments.length); parts.push(count)
  for (const c of comments) field(c)
  return Buffer.concat(parts)
}

/** fLaC, STREAMINFO (with these changes) and the kept blocks. */
function metadataBytes(buf: Buffer, layout: FlacLayout, keep: MetaBlock[], streamInfo: Buffer): Buffer {
  const bodies = keep.map(b => ({ type: b.type, body: isRebuilt(b) ? vorbisBody(b.vendor!, b.comments!) : buf.subarray(b.offset + 4, b.offset + 4 + b.length) }))
  const parts: Buffer[] = [Buffer.from('fLaC', 'latin1'), blockHeader(0, 34, bodies.length === 0), streamInfo]
  bodies.forEach((b, i) => parts.push(blockHeader(b.type, b.body.length, i === bodies.length - 1), b.body))
  return Buffer.concat(parts)
}

const streamInfoBody = (buf: Buffer, layout: FlacLayout) => Buffer.from(buf.subarray(layout.blocks[0].offset + 4, layout.blocks[0].offset + 4 + 34))

/** The tag blocks after the audio, wherever its last frame ends. */
function endTags(buf: Buffer, layout: FlacLayout): TagSpan[] {
  if (layout.audioStart < 0) return []
  // From the audio's end, so one appended right after it is found too
  const after = tagsAtEnd(buf, layout.audioEnd)
  return after.tags.length ? after.tags : tagsAtEnd(buf, layout.audioStart).tags
}

/** Where the first tag block after the audio starts: no last frame may end past it. */
const audioLimit = (buf: Buffer, layout: FlacLayout) => Math.min(buf.length, ...endTags(buf, layout).map(t => t.offset))

/**
 * A new file in three parts: the ID3v2 tags in front and the tag blocks
 * after the audio, both as they were, and the FLAC stream between, which
 * is what gets proved. md5At: where STREAMINFO's MD5 is in the stream.
 */
interface NewFile { head: Buffer; stream: Buffer; tail: Buffer; md5At: number }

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
  const meta = metadataDamaged(layout)
    ? metadataBytes(buf, layout, metadataPlan(layout, 'lossless').keep, streamInfoBody(buf, layout))
    : buf.subarray(layout.streamStart, layout.audioStart)
  return { ...tagBytes(buf, layout, end), stream: Buffer.concat([meta, buf.subarray(layout.audioStart, end)]), md5At: MD5_AT }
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
  const meta = metadataBytes(buf, layout, metadataPlan(layout, 'salvage').keep, info)
  return { ...tagBytes(buf, layout, end), stream: Buffer.concat([meta, ...parts]), md5At: MD5_AT }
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

async function flush(p: string, folder = false): Promise<void> {
  let fh: fs.FileHandle
  try { fh = await fs.open(p, 'r') } catch (err) { if (folder) return; throw err }
  try { await fh.sync() } catch (err) { if (!folder) throw err } finally { await fh.close() }
}

/** Copies a file into the holding folder under its path in the library; a name taken gets " (2)"... Never replaces. */
export async function copyToHolding(file: string, root: string, holding: string): Promise<string> {
  if (!isWithin(root, path.resolve(file))) throw new RepairRefused('Only files in the library can be repaired.')
  if (!isWithin(root, holding)) throw new RepairRefused('The holding folder must be inside the library.')
  const wanted = path.join(holding, path.relative(root, file))
  await ensureSafeDirectory(root, path.dirname(wanted))
  const ext = path.extname(wanted)
  for (let n = 1; n <= 1000; n++) {
    const dest = n === 1 ? wanted : path.join(path.dirname(wanted), `${path.basename(wanted, ext)} (${n})${ext}`)
    try {
      await fs.copyFile(file, dest, fsConstants.COPYFILE_EXCL)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    const [a, b] = await Promise.all([fs.stat(file), fs.stat(dest)])
    if (a.size !== b.size) { await fs.rm(dest, { force: true }); throw new Error('The copy in the holding folder is incomplete') }
    await flush(dest)
    await flush(path.dirname(dest), true)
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
  /** What proved the repair: the PCM hashes (lossless), and that flac -t passed with the MD5. */
  proof: { pcmBefore: string | null; pcmAfter: string | null; md5: 'original' | 'new' }
}

export interface RepairOptions {
  bins: RepairBins
  /** The file as previewed. */
  expect: { size: number; mtime: number }
  /** Keep the original in the holding folder (always done for salvage); null: don't (lossless only). */
  keep: { root: string; holding: string } | null
}

const sameStamp = (a: { size: number; mtime: number }, b: { size: number; mtime: number }) => a.size === b.size && a.mtime === b.mtime
const changedSince = (file: string) => new RepairRefused(`${path.basename(file)} changed since the preview: look at it again first.`)

/**
 * Repairs one file as its preview showed. The caller holds the file's path
 * lock. Throws RepairRefused (nothing changed) when the file changed since
 * the preview, the repair is not possible, or its result can't be proved.
 */
export async function repairFile(filePath: string, mode: RepairMode, opts: RepairOptions): Promise<RepairResult> {
  if (!sameStamp(await statStamp(filePath), opts.expect)) throw changedSince(filePath)
  if (mode === 'salvage' && !opts.keep) throw new RepairRefused('A salvage always keeps the original in the holding folder.')
  const read = await readLayout(filePath)
  if ('refused' in read) throw new RepairRefused(read.refused)
  const { buf, layout } = read
  if (buf.length !== opts.expect.size) throw changedSince(filePath)
  const plan = describeRepair(buf, layout, mode)
  if (plan.refused) throw new RepairRefused(plan.refused)
  const si = layout.streamInfo!
  const pcmBefore = mode === 'lossless' ? await pcmHash(filePath, opts.bins.ffmpeg) : null
  if (mode === 'lossless' && !pcmBefore && !si.md5Set) {
    throw new RepairRefused('The original neither decodes with ffmpeg nor has an MD5, so a repair could not be proved to keep the audio.')
  }
  // One try per candidate end of the last frame, the likeliest first; none
  // may end inside a tag block after the audio
  const limit = audioLimit(buf, layout)
  const builds = layout.lastFrameEnds.filter(end => end <= limit).slice(0, 8)
    .map(end => () => mode === 'lossless' ? losslessBytes(buf, layout, end) : salvageBytes(buf, layout, end))
  let lastProblem = 'the repair could not be proved'
  for (const build of builds) {
    let result: RepairResult | null = null
    let heldAt: string | null = null
    try {
      await replaceViaWorkFile(filePath, async work => {
        const { head, stream, tail, md5At } = build()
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
          const problem = await flacTestProblem(bare, opts.bins.flac)
          if (problem) throw new RepairRefused(`The repaired file does not pass flac -t: ${problem}`)
          const pcmAfter = mode === 'lossless' ? await pcmHash(bare, opts.bins.ffmpeg) : null
          if (mode === 'lossless' && pcmBefore && pcmAfter !== pcmBefore) throw new RepairRefused('The repaired file decodes to different audio')
          proved = await fs.readFile(bare)
          result = { path: filePath, mode, changes: plan.changes, dropped: plan.dropped, kept: plan.kept, ...(plan.loss ? { loss: plan.loss } : {}), heldAt: null, proof: { pcmBefore, pcmAfter, md5 } }
        } finally {
          await fs.rm(bare, { force: true })
        }
        const data = Buffer.concat([head, proved, tail])
        await fs.writeFile(work, data, { flag: 'wx' })
        await flush(work)
        // What is on disk is what was proved, with the tags around it
        if (sha256(await fs.readFile(work)) !== sha256(data)) throw new RepairRefused('The repaired file did not read back as written')
        // Not changed meanwhile by anything else
        if (!sameStamp(await statStamp(filePath), opts.expect)) throw changedSince(filePath)
        heldAt = opts.keep ? await copyToHolding(filePath, opts.keep.root, opts.keep.holding) : null
        result!.heldAt = heldAt
      })
    } catch (err) {
      // Past the holding copy only the rename is left: the original is as it was
      if (heldAt) throw new RepairNotSwapped(err as Error, heldAt)
      if (!(err instanceof RepairRefused) || /changed since/.test(err.message)) throw err
      lastProblem = err.message
      continue
    }
    await flush(path.dirname(filePath), true)
    return result!
  }
  throw new RepairRefused(`Not repaired: ${lastProblem}. The file was not changed.`)
}

// --- As a job, on library files ------------------------------------------------------

export interface RepairRequest {
  /** Each file with its size and mtime as the preview showed them. */
  files: Array<{ path: string; size: number; mtime: number }>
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
      plans.push({ path: p, size: 0, mtime: 0, mode, refused: problem, changes: [], dropped: [], kept: [] })
      continue
    }
    plans.push(await planRepair(p, mode).catch(err => ({ path: p, size: 0, mtime: 0, mode, refused: (err as Error).message, changes: [], dropped: [], kept: [] })))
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
  const keep = request.mode === 'salvage' || request.keepOriginal !== false ? { root, holding: holdingFolder(config) } : null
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
        return repairFile(file.path, request.mode, { bins, expect: { size: file.size, mtime: file.mtime }, keep })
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

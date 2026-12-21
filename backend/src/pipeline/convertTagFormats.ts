// Converts a file's tags to the formats the user prefers (tagFormats.ts):
// the values of each tag block to remove (ID3 or APEv2 on a FLAC or Ogg file,
// APEv2 or ID3v1 on an MP3) are moved to the file's main format (Vorbis
// comments, or the MP3's ID3v2 tag) with the field mapping used everywhere
// else, then the block is removed. An MP3's ID3v2 tag is written in the
// preferred version, and an ID3v1 tag added or brought up to date when wanted.
//
// A field with a value in both keeps the main format's, unless the
// preference says otherwise; the preview lists those conflicts. Custom
// frames (TXXX...) become custom fields. Pictures keep their type. Ratings
// and play counts (POPM, PCNT) become RATING and PLAYCOUNT comments. Frames
// no format here can hold (PRIV, GEOB on a FLAC file) are listed as not
// moved, and the file is skipped unless the user accepts losing them.
//
// The audio must come through untouched. The new file is built as a work
// file in the same folder; before it replaces the original:
// - the audio bytes are compared with the original's (FLAC frames and
//   STREAMINFO, MP3 frames); Ogg, whose header pages vorbiscomment rewrites,
//   by its audio packets and where the audio ends (the last granule);
// - FLAC is decoded in full with flac -t, which checks STREAMINFO's MD5;
// - the work file is read again: its tag blocks must match the preference
//   and every value moved must be there;
// - the work file is flushed to disk, and the original must not have
//   changed since the work started.
// Then a rename replaces the original, and the folder is flushed. Any
// failure removes the work file and leaves the original as it was. The work
// runs under the file's path lock, and refuses a file that changed since it
// was scanned.
import fs from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import path from 'path'
import { uncancellable } from '../cancel.js'
import { withPathLock } from '../pathLock.js'
import { spawnTool, timeoutForFiles, DECODE_BASE_MS, DECODE_MS_PER_MB } from '../runTool.js'
import { addEmbeddedArt, parseApicFrame } from '../art.js'
import { sameValues, tagValues, type PictureImage, type TagMap, type TagValue } from '../drivers/ITagDriver.js'
import type { ITagDriver } from '../drivers/ITagDriver.js'
import type { KeyTables } from '../drivers/keyTables.js'
import { buildId3File, parseId3, assertWritable, type Id3Tag } from '../drivers/id3Tag.js'
import { applyId3Tags, readId3Tags } from '../drivers/id3Tags.js'
import { convertId3, id3ConvertProblem } from '../drivers/id3Convert.js'
import { isId3TextId, isId3UrlId } from '../drivers/standardTags.js'
import { parseFlacPicture } from '../drivers/flacPicture.js'
import { fromVorbis, vorbisName } from '../drivers/vorbisComments.js'
import {
  apeToTags, blockName, buildId3v1, parseApe, readBlock, readId3v1, readTagLayout,
  type Id3v1Loss, type TagBlock, type TagLayout,
} from '../drivers/tagBlocks.js'
import { formatChanges, type FormatChanges, type TagFormatPrefs } from '../tagFormats.js'

export interface FieldChange {
  key: string
  /** The value from the block being removed. */
  value: string[]
  /** The block it comes from ("ID3v2.3"). */
  from: string
  /** The main format's value, when it has one. */
  current?: string[]
  /** add: the main format has none. replace: a conflict, the moved value wins. keep: a conflict, the main format's value stays. */
  action: 'add' | 'replace' | 'keep'
}

export interface PictureChange {
  pictureType: number
  mimeType: string
  bytes: number
  from: string
  action: 'add' | 'replace' | 'keep'
}

export interface FilePlan {
  path: string
  container: TagLayout['container']
  /** What does not match the preference, one line each. */
  reasons: string[]
  /** The blocks removed ("ID3v2.3", "ID3v1"). */
  remove: string[]
  /** MP3: the ID3v2 version written. */
  id3v2Version?: 3 | 4
  /** MP3: an ID3v1 tag is written (added or brought up to date). */
  id3v1?: 'add' | 'update'
  fields: FieldChange[]
  pictures: PictureChange[]
  /** What an ID3v1 tag being written can't hold in full. */
  id3v1Losses: Id3v1Loss[]
  /** Items no format here can hold, which would go with their block ("PRIV (ID3v2.3)"). */
  notMoved: string[]
  /** Why the file can't be converted. */
  problem?: string
  /** Set when the file is left alone because converting it would lose notMoved. */
  skipped?: string
}

export const SKIPPED = "Skipped: has data that can't be moved"

export interface ConvertContext {
  prefs: TagFormatPrefs
  keys: KeyTables
  /** The tag driver for the file's format. */
  driver: ITagDriver
  bins: { metaflac: string; flac: string; ffmpeg: string; vorbiscomment?: string; AtomicParsley?: string }
  /** Convert files even when data with no place in the main format (notMoved) would be lost. Off: such files are skipped. */
  allowLoss?: boolean
}

interface Built {
  plan: FilePlan
  layout: TagLayout | null
  changes: FormatChanges
  /** Tags to write to the main format. */
  write: TagMap
  pictures: PictureImage[]
}

interface Source { name: string; rank: number; tags: TagMap; pictures: PictureImage[]; notMoved: string[] }

// The fuller format wins over the others when blocks being removed disagree
const RANK = { id3v2: 0, apev2: 1, id3v1: 2 }

const asList = (v: TagValue | undefined) => tagValues(v)

// Ratings and play counts. ID3 keeps them in POPM (an email naming whose
// they are, a rating 0-255, a play counter) and PCNT. Vorbis comments keep
// them as Quod Libet's spec says, which Picard follows: RATING:<email> (or
// RATING with no email) holding a number from 0 to 1, and PLAYCOUNT:<email>.
// Picard reads a RATING of any precision (it rounds to its star steps), so
// the rating is written in full (rating / 255) rather than rounded to stars:
// nothing of it is lost.

/** A play counter: big-endian, 4 bytes or more. null when unreadable. */
function counter(b: Buffer): string | null {
  if (b.length === 0) return null
  let n = 0n
  for (const byte of b) n = (n << 8n) | BigInt(byte)
  return n.toString()
}

/** Python's str() of a float: "1.0", "0.8", "0.7686274509803922". */
const pyFloat = (n: number) => Number.isInteger(n) ? `${n}.0` : String(n)

/** A POPM frame as Vorbis comments; null when it can't be read. */
export function popmTags(body: Buffer): TagMap | null {
  const end = body.indexOf(0)
  if (end < 0 || end + 1 >= body.length) return null
  const email = body.toString('latin1', 0, end)
  // Vorbis comment names: 0x20-0x7D, no "="
  if (/[^\x20-\x7d]|=/.test(email)) return null
  const suffix = email ? `:${email}` : ''
  const tags: TagMap = {}
  const rating = body[end + 1]
  if (rating > 0) tags[`rating${suffix}`] = pyFloat(rating / 255)
  if (body.length > end + 2) {
    const count = counter(body.subarray(end + 2))
    if (count === null) return null
    if (count !== '0') tags[`playcount${suffix}`] = count
  }
  return tags
}

/** A PCNT frame (a play counter with no owner) as PLAYCOUNT. */
export function pcntTags(body: Buffer): TagMap | null {
  const count = counter(body)
  return count === null ? null : { playcount: count }
}

/** The values and pictures of a block to remove. */
async function readSource(filePath: string, block: TagBlock, keys: KeyTables): Promise<Source> {
  const bytes = await readBlock(filePath, block)
  const name = blockName(block)
  if (block.kind === 'id3v1') return { name, rank: RANK.id3v1, tags: readId3v1(bytes), pictures: [], notMoved: [] }
  if (block.kind === 'apev2') {
    const { tags, pictures, unread } = apeToTags(parseApe(bytes), keys.vorbis)
    return { name, rank: RANK.apev2, tags, pictures, notMoved: unread }
  }
  const tag = parseId3(bytes)
  const tags = readId3Tags(tag.frames, tag.version, keys.id3)
  const pictures: PictureImage[] = []
  const notMoved: string[] = []
  for (const f of tag.frames) {
    if (f.id === 'APIC' && f.body) {
      const img = parseApicFrame(f.body, false)
      if (img) { pictures.push(img); continue }
    }
    if ((f.id === 'POPM' || f.id === 'PCNT') && f.body) {
      const moved = f.id === 'POPM' ? popmTags(f.body) : pcntTags(f.body)
      if (moved) {
        for (const [k, v] of Object.entries(moved)) if (tags[k] === undefined) tags[k] = v
        continue
      }
    }
    const asTag = isId3TextId(f.id) || isId3UrlId(f.id) || ['TXXX', 'WXXX', 'COMM', 'USLT'].includes(f.id)
      || (f.id === 'UFID' && f.body !== null && f.body.toString('latin1', 0, 22) === 'http://musicbrainz.org')
    if (!asTag || f.body === null) notMoved.push(f.id)
  }
  if (tag.problem) notMoved.push(`part of the tag (${tag.problem})`)
  return { name, rank: RANK.id3v2, tags, pictures, notMoved }
}

/** A FLAC file's STREAMINFO body, where its audio frames start, and its pictures. */
async function flacMeta(filePath: string, dataStart: number): Promise<{ streaminfo: Buffer; audioStart: number; pictures: PictureImage[] }> {
  const handle = await fs.open(filePath, 'r')
  try {
    const hdr = Buffer.alloc(4)
    let pos = dataStart + 4
    let streaminfo = Buffer.alloc(0)
    const pictures: PictureImage[] = []
    for (let n = 0; n < 1000; n++) {
      if ((await handle.read(hdr, 0, 4, pos)).bytesRead < 4) throw new Error('The FLAC metadata is cut short')
      const last = (hdr[0] & 0x80) !== 0
      const type = hdr[0] & 0x7f
      const len = hdr.readUIntBE(1, 3)
      if (type === 0 || type === 6) {
        const body = Buffer.alloc(len)
        await handle.read(body, 0, len, pos + 4)
        if (type === 0) streaminfo = body
        else { const p = parseFlacPicture(body); if (p) pictures.push(p) }
      }
      pos += 4 + len
      if (last) return { streaminfo, audioStart: pos, pictures }
    }
    throw new Error('The FLAC metadata has no last block')
  } finally {
    await handle.close()
  }
}

/** Where the audio of a layout ends: the first block at the end, or the end of the file. */
const dataEnd = (layout: TagLayout) => Math.min(layout.size, ...layout.blocks.filter(b => b.at === 'end').map(b => b.start))
const dataStart = (layout: TagLayout) => Math.max(0, ...layout.blocks.filter(b => b.at === 'start').map(b => b.end))

/** The main format's tags and pictures, as the file is now. */
async function mainTags(filePath: string, layout: TagLayout, ctx: ConvertContext): Promise<{ tags: TagMap; pictures: PictureImage[]; id3?: Id3Tag; file?: Buffer }> {
  if (layout.container === 'mp3') {
    const v2 = layout.blocks.find(b => b.kind === 'id3v2')
    const head = v2 ? await readBlock(filePath, v2) : Buffer.alloc(0)
    const tag = parseId3(head)
    const pictures = tag.frames.flatMap(f => f.id === 'APIC' && f.body ? [parseApicFrame(f.body, false)].filter(Boolean) as PictureImage[] : [])
    return { tags: readId3Tags(tag.frames, tag.version, ctx.keys.id3), pictures, id3: tag }
  }
  const tags = await ctx.driver.readTags(filePath)
  if (layout.container === 'flac') return { tags, pictures: (await flacMeta(filePath, dataStart(layout))).pictures }
  return { tags, pictures: ctx.driver.readPictures ? await ctx.driver.readPictures(filePath) : [] }
}

const samePicture = (a: PictureImage, b: PictureImage) => a.data.equals(b.data)

/** Works out what converting the file would do. Reads only. */
async function build(filePath: string, ctx: ConvertContext): Promise<Built> {
  const layout = await readTagLayout(filePath)
  const empty = (container: FilePlan['container'], problem?: string): Built => ({
    plan: { path: filePath, container, reasons: [], remove: [], fields: [], pictures: [], id3v1Losses: [], notMoved: [], ...(problem ? { problem } : {}) },
    layout, changes: { remove: [], reasons: [] }, write: {}, pictures: [],
  })
  if (!layout) return empty('flac', `${path.basename(filePath)} does not start as its format should, so its tags were left alone`)
  const changes = formatChanges(layout.container, layout.blocks, ctx.prefs)
  if (!changes.reasons.length) return empty(layout.container)
  const { plan } = empty(layout.container)
  plan.reasons = changes.reasons
  plan.remove = changes.remove.map(i => blockName(layout.blocks[i]))
  if (changes.id3v2Version) plan.id3v2Version = changes.id3v2Version

  const sources = (await Promise.all(changes.remove.map(i => readSource(filePath, layout.blocks[i], ctx.keys))))
    .sort((a, b) => a.rank - b.rank)
  // Keyed as the main format reads them back: a frame with no field of its
  // own ("name:tenc") is a plain Vorbis comment (TENC) in FLAC and Ogg
  if (layout.container !== 'mp3') {
    for (const src of sources) src.tags = fromVorbis(Object.fromEntries(Object.entries(src.tags).map(([k, v]) => [vorbisName(k, ctx.keys.vorbis).toLowerCase(), v])), ctx.keys.vorbis)
  }
  const main = await mainTags(filePath, layout, ctx)
  if (main.id3) {
    const problem = main.id3.problem ?? (changes.id3v2Version ? id3ConvertProblem(main.id3) : null)
    if (problem) plan.problem = `The ID3v2 tag can't be rewritten: ${problem}`
  }
  const write: TagMap = {}
  const seen = new Set<string>()
  for (const src of sources) {
    plan.notMoved.push(...src.notMoved.map(n => `${n} (${src.name})`))
    for (const [key, value] of Object.entries(src.tags)) {
      const vals = asList(value)
      if (!vals.length || seen.has(key)) continue
      seen.add(key)
      const current = asList(main.tags[key])
      if (!current.length) { plan.fields.push({ key, value: vals, from: src.name, action: 'add' }); write[key] = value; continue }
      if (sameValues(vals, current)) continue
      // ID3v1 holds 30 characters: a cut-short copy of the same value is no conflict
      if (src.rank === RANK.id3v1 && current[0].toLowerCase().startsWith(vals[0].toLowerCase())) continue
      const action = ctx.prefs.conflict === 'other' ? 'replace' : 'keep'
      plan.fields.push({ key, value: vals, from: src.name, current, action })
      if (action === 'replace') write[key] = value
    }
  }
  const pictures: PictureImage[] = []
  const seenTypes = new Set<number>()
  for (const src of sources) {
    for (const pic of src.pictures) {
      if (seenTypes.has(pic.pictureType)) continue
      seenTypes.add(pic.pictureType)
      const current = main.pictures.find(p => p.pictureType === pic.pictureType)
      if (current && samePicture(current, pic)) continue
      const action = !current ? 'add' : ctx.prefs.conflict === 'other' ? 'replace' : 'keep'
      plan.pictures.push({ pictureType: pic.pictureType, mimeType: pic.mimeType, bytes: pic.data.length, from: src.name, action })
      if (action !== 'keep') pictures.push(pic)
    }
  }
  if (layout.container === 'mp3') {
    const hasV1 = layout.blocks.some(b => b.kind === 'id3v1')
    const wantV1 = ctx.prefs.mp3.id3v1 !== 'remove'
    if (changes.addId3v1) plan.id3v1 = 'add'
    else if (hasV1 && wantV1) plan.id3v1 = 'update'
    if (plan.id3v1) plan.id3v1Losses = buildId3v1({ ...main.tags, ...write }).losses
  }
  // Data with no place in the main format would go with its block: such a
  // file is left alone unless the user accepted that loss for this run
  if (plan.notMoved.length && !ctx.allowLoss) plan.skipped = SKIPPED
  return { plan, layout, changes, write, pictures }
}

/** What converting the file to the preference would do: the preview. */
export async function planTagFormats(filePath: string, ctx: ConvertContext): Promise<FilePlan> {
  return (await build(filePath, ctx)).plan
}

// --- Writing -----------------------------------------------------------------

/** Copies the file without the given byte ranges. */
async function copyWithout(from: string, to: string, ranges: Array<[number, number]>, size: number): Promise<void> {
  const keep: Array<[number, number]> = []
  let at = 0
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (s > at) keep.push([at, s])
    at = Math.max(at, e)
  }
  if (at < size) keep.push([at, size])
  const src = await fs.open(from, 'r')
  const dst = await fs.open(to, 'wx')
  try {
    const buf = Buffer.alloc(1 << 20)
    let out = 0
    for (const [s, e] of keep) {
      for (let p = s; p < e;) {
        const { bytesRead } = await src.read(buf, 0, Math.min(buf.length, e - p), p)
        if (bytesRead === 0) throw new Error('The file ended early while it was copied')
        await dst.write(buf, 0, bytesRead, out)
        out += bytesRead
        p += bytesRead
      }
    }
  } finally {
    await Promise.all([src.close(), dst.close()])
  }
}

/** The SHA-256 of a byte range of a file. */
async function rangeHash(filePath: string, start: number, end: number): Promise<string> {
  const hash = createHash('sha256')
  const handle = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(1 << 20)
    for (let p = start; p < end;) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, end - p), p)
      if (bytesRead === 0) break
      hash.update(buf.subarray(0, bytesRead))
      p += bytesRead
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/**
 * An Ogg stream's audio: the SHA-256 of its packets after the codec headers
 * (3 for Vorbis, 2 for Opus), and the last page's granule position (where
 * the audio ends). vorbiscomment rewrites the header pages, so the pages
 * differ; the audio packets must not.
 */
async function oggAudio(filePath: string, start: number, end: number): Promise<{ hash: string; granule: bigint }> {
  const handle = await fs.open(filePath, 'r')
  let d: Buffer
  try {
    d = Buffer.alloc(end - start)
    await handle.read(d, 0, d.length, start)
  } finally {
    await handle.close()
  }
  const hash = createHash('sha256')
  let i = 0
  let packet: Buffer[] = []
  let n = 0
  let headers = 3
  let serial: number | null = null
  let granule = -1n
  while (i < d.length) {
    if (d.toString('latin1', i, i + 4) !== 'OggS' || i + 27 > d.length) throw new Error('The Ogg pages can\'t be read')
    if (serial === null) serial = d.readUInt32LE(i + 14)
    else if (d.readUInt32LE(i + 14) !== serial) throw new Error('The file holds more than one Ogg stream, which can\'t be checked')
    granule = d.readBigInt64LE(i + 6)
    const segs = d[i + 26]
    let j = i + 27 + segs
    for (let k = 0; k < segs; k++) {
      const len = d[i + 27 + k]
      packet.push(d.subarray(j, j + len))
      j += len
      if (len < 255) {
        const whole = Buffer.concat(packet)
        if (n === 0 && whole.toString('latin1', 0, 8) === 'OpusHead') headers = 2
        if (n >= headers) hash.update(whole)
        n++
        packet = []
      }
    }
    i = j
  }
  return { hash: hash.digest('hex'), granule }
}

/** Throws unless the work file holds the original's audio, unchanged. */
async function verifyAudio(original: string, before: TagLayout, work: string, ctx: ConvertContext): Promise<void> {
  const after = await readTagLayout(work)
  if (!after) throw new Error('The new file does not start as its format should')
  if (before.container === 'flac') {
    const [a, b] = await Promise.all([flacMeta(original, dataStart(before)), flacMeta(work, dataStart(after))])
    if (!a.streaminfo.equals(b.streaminfo)) throw new Error('STREAMINFO differs in the new file')
    const [ha, hb] = await Promise.all([rangeHash(original, a.audioStart, dataEnd(before)), rangeHash(work, b.audioStart, dataEnd(after))])
    if (ha !== hb) throw new Error('The audio frames differ in the new file')
    const timeoutMs = await timeoutForFiles([work], DECODE_BASE_MS, DECODE_MS_PER_MB)
    const { code, stderr } = await spawnTool(ctx.bins.flac, ['-t', '-s', work], { timeoutMs, file: original, allowFailure: true })
    if (code !== 0) throw new Error(`flac -t failed on the new file: ${stderr.trim().split('\n').find(l => !/WARNING/.test(l)) ?? `exit code ${code}`}`)
  } else if (before.container === 'mp3') {
    const [ha, hb] = await Promise.all([rangeHash(original, dataStart(before), dataEnd(before)), rangeHash(work, dataStart(after), dataEnd(after))])
    if (ha !== hb) throw new Error('The audio frames differ in the new file')
  } else {
    const [a, b] = await Promise.all([oggAudio(original, dataStart(before), dataEnd(before)), oggAudio(work, dataStart(after), dataEnd(after))])
    if (a.hash !== b.hash || a.granule !== b.granule) throw new Error('The audio packets differ in the new file')
  }
}

/** Throws unless the work file's tags match the preference and hold every value written. */
async function verifyTags(work: string, ctx: ConvertContext, written: TagMap): Promise<void> {
  const layout = await readTagLayout(work)
  if (!layout) throw new Error('The new file does not start as its format should')
  const left = formatChanges(layout.container, layout.blocks, ctx.prefs).reasons
  if (left.length) throw new Error(`The new file still does not match the preference: ${left.join('; ')}`)
  const tags = (await mainTags(work, layout, ctx)).tags
  for (const [key, value] of Object.entries(written)) {
    if (!sameValues(tags[key], value)) throw new Error(`${key} did not read back from the new file as written`)
  }
}

async function flush(p: string, folder = false): Promise<void> {
  let fh: fs.FileHandle
  try { fh = await fs.open(p, 'r') } catch (err) { if (folder) return; throw err }
  try { await fh.sync() } catch (err) { if (!folder) throw err } finally { await fh.close() }
}

/** Writes the MP3's new tags to the work file: ID3v2 in the version wanted, pictures, ID3v1. */
async function writeMp3(work: string, built: Built, ctx: ConvertContext): Promise<TagMap> {
  const file = await fs.readFile(work)
  let tag = parseId3(file)
  assertWritable(tag, work)
  const target = built.changes.id3v2Version ?? (tag.size ? tag.version : ctx.prefs.mp3.id3v2)
  if (tag.size === 0) tag = { version: target, frames: [], size: 0 }
  else if (target !== tag.version || built.layout!.blocks.find(b => b.kind === 'id3v2')?.version !== target) tag = convertId3(tag, target, ctx.keys.id3)
  applyId3Tags(tag, built.write, ctx.keys.id3)
  for (const pic of built.pictures) {
    const body = Buffer.concat([Buffer.from([0]), Buffer.from(`${pic.mimeType}\0`, 'latin1'), Buffer.from([pic.pictureType, 0]), pic.data])
    tag.frames = [
      ...tag.frames.filter(f => !(f.id === 'APIC' && f.body && parseApicFrame(f.body, false)?.pictureType === pic.pictureType)),
      { id: 'APIC', flags: Buffer.alloc(2), stored: body, body },
    ]
  }
  let out = buildId3File(file, tag)
  const final = readId3Tags(tag.frames, tag.version, ctx.keys.id3)
  if (built.plan.id3v1) {
    const v1 = buildId3v1(final).bytes
    const hasV1 = out.length >= 128 && out.toString('latin1', out.length - 128, out.length - 125) === 'TAG' && built.plan.id3v1 === 'update'
    out = Buffer.concat([hasV1 ? out.subarray(0, out.length - 128) : out, v1])
  }
  await fs.writeFile(work, out)
  return built.write
}

export interface ConvertHooks {
  /** Runs after the work file is checked and flushed, just before it replaces the original (tests). */
  beforeReplace?: (work: string) => Promise<void> | void
}

/** The name of a work file beside the file: hidden, marked as Graffiti's, with the file's extension so tools know its format. */
const workName = (filePath: string) =>
  path.join(path.dirname(filePath), `.${path.basename(filePath)}.gt-work-${randomUUID()}${path.extname(filePath)}`)

/**
 * Converts one file to the preference. expected: the size and mtime the file
 * had when it was scanned; a file that differs is refused. Returns the plan
 * carried out (no reasons: nothing to do).
 */
export function convertTagFormats(filePath: string, expected: { size: number; mtime: number }, ctx: ConvertContext, hooks: ConvertHooks = {}): Promise<FilePlan> {
  return uncancellable(() => withPathLock(filePath, async () => {
    const st = await fs.stat(filePath)
    if (st.size !== expected.size || Math.floor(st.mtimeMs / 1000) !== expected.mtime) {
      throw new Error(`${path.basename(filePath)} changed since it was scanned: rescan the library first`)
    }
    const built = await build(filePath, ctx)
    const { plan, layout, changes } = built
    if (plan.problem) throw new Error(plan.problem)
    if (!plan.reasons.length || !layout || plan.skipped) return plan
    const work = workName(filePath)
    try {
      const ranges = changes.remove.map(i => [layout.blocks[i].start, layout.blocks[i].end] as [number, number])
      await copyWithout(filePath, work, ranges, layout.size)
      let written: TagMap = built.write
      if (layout.container === 'mp3') {
        written = await writeMp3(work, built, ctx)
      } else {
        if (Object.keys(built.write).length) await ctx.driver.writeTags(work, built.write)
        for (const pic of built.pictures) {
          await addEmbeddedArt(work, pic.data, pic.mimeType, pic.pictureType, { ...ctx.bins, metaflac: ctx.bins.metaflac })
        }
      }
      await verifyAudio(filePath, layout, work, ctx)
      await verifyTags(work, ctx, written)
      await flush(work)
      await fs.chmod(work, st.mode)
      const now = await fs.stat(filePath)
      if (now.size !== st.size || now.mtimeMs !== st.mtimeMs || now.ino !== st.ino) {
        throw new Error(`${path.basename(filePath)} changed while it was converted; it was left as it was`)
      }
      await hooks.beforeReplace?.(work)
      await fs.rename(work, filePath)
    } catch (err) {
      await fs.rm(work, { force: true })
      throw err
    }
    await flush(path.dirname(filePath), true)
    return plan
  }))
}

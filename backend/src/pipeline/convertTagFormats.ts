// Converts a file's tags to the formats the user prefers (tagFormats.ts):
// the values of each tag block to remove (ID3 or APEv2 on a FLAC or Ogg file,
// APEv2 or ID3v1 on an MP3) are moved to the file's main format (Vorbis
// comments, or the MP3's ID3v2 tag) with the field mapping used everywhere
// else, and Picard's names for frames it has no key for (picardNames.ts);
// then the block is removed. An MP3's ID3v2 tag is converted frame by frame
// to the preferred version (id3Convert.ts), and an ID3v1 tag added or
// brought up to date when wanted.
//
// Nothing is lost without the user saying so:
// - A field with a value in both keeps the main format's, unless the
//   preference says otherwise; the preview lists those conflicts. ID3v1
//   never wins one: its values are cut-down copies at best.
// - Values only a kept ID3v1 tag holds are moved into ID3v2 first, as
//   rebuilding ID3v1 from ID3v2 would drop them.
// - Every picture moves, with its type and description; none is replaced.
// - Ratings and play counts (POPM, PCNT) become RATING and PLAYCOUNT
//   comments; RVA2's ReplayGain becomes REPLAYGAIN_* (as Quod Libet maps it).
// - Data no format here can hold (PRIV, GEOB, MCDI, a frame the other ID3
//   version lacks, a tag that can't be read in full) is listed, and the
//   file is skipped unless the user accepted the loss for this run.
// - Read-only files and files with more than one hard link are skipped.
// - What the other ID3 version can't hold as it is (several values in one
//   frame, a full original date) is listed.
//
// The audio must come through untouched. The new file is built as a work
// file in the same folder; before it replaces the original:
// - the audio bytes are compared with the original's (FLAC frames and
//   STREAMINFO, MP3 frames); Ogg, whose header pages vorbiscomment rewrites,
//   by every packet but the comment header and where the audio ends (the
//   last granule);
// - FLAC is decoded in full with flac -t, which checks STREAMINFO's MD5, and
//   Ogg with ffmpeg;
// - the work file is read again: its tag blocks must match the preference,
//   its whole tag map must be the one expected, and its pictures too;
// - the work file is flushed to disk, gets the original's owner and mode,
//   and the original must not have changed since the work started.
// Then a rename replaces the original, and the folder is flushed. Any
// failure removes the work file and leaves the original as it was. The work
// runs under the file's path lock (of the file a symlink points to), refuses
// a file that changed since it was scanned, and, given the preview's
// fingerprint, a file or plan that changed since the preview.
import fs from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import path from 'path'
import { uncancellable } from '../cancel.js'
import { withPathLock } from '../pathLock.js'
import { spawnTool, timeoutForFiles, DECODE_BASE_MS, DECODE_MS_PER_MB } from '../runTool.js'
import { sameValues, tagValues, type PictureImage, type TagMap, type TagValue } from '../drivers/ITagDriver.js'
import type { ITagDriver } from '../drivers/ITagDriver.js'
import type { KeyTables } from '../drivers/keyTables.js'
import { buildId3File, parseId3, decode, splitAtNul, encode, type Id3Frame, type Id3Tag, type Id3Version } from '../drivers/id3Tag.js'
import { applyId3Tags, readId3Tags } from '../drivers/id3Tags.js'
import { convertId3, id3ConvertProblem } from '../drivers/id3Convert.js'
import { isId3TextId, isId3UrlId, otherName, otherNameKey } from '../drivers/standardTags.js'
import { normaliseMime, parseFlacPictureFull, buildFlacPicture } from '../drivers/flacPicture.js'
import { fromVorbis, vorbisName } from '../drivers/vorbisComments.js'
import { NOT_MOVED_TO_VORBIS, picardFrame, picardName } from '../drivers/picardNames.js'
import {
  apeToTags, blockName, buildId3v1, parseApe, patchId3v1, readBlock, readId3v1, readTagLayout,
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
  description: string
  from: string
  /** Pictures are added; none is replaced. */
  action: 'add'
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
  /** What changes in a way the target can't avoid (values joined, a frame kept that the version lacks), one line each. */
  lossy: string[]
  /** Items no format here can hold, which would go with their block ("PRIV (ID3v2.3)"). */
  notMoved: string[]
  /** Why the file can't be converted. */
  problem?: string
  /** Why the file is left alone: data that can't be moved (SKIPPED), a read-only file, hard links. */
  skipped?: string
  /** A hash of the file's identity and this plan, with the settings used: a conversion confirmed from the preview must match it. */
  fingerprint: string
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
  /** The preview's fingerprint of the file: the conversion refuses when its own plan differs. */
  fingerprint?: string
}

interface Built {
  plan: FilePlan
  layout: TagLayout | null
  changes: FormatChanges
  /** Tags to write to the main format. */
  write: TagMap
  /** Pictures to add. */
  pictures: PictureImage[]
  /** The main format's tags and pictures before. */
  main: Main
  /** MP3: the ID3v2 tag in the version wanted. */
  id3?: Id3Tag
  /** MP3: the ID3v1 tag written, when one is. */
  v1Bytes?: Buffer
}

interface Main { tags: TagMap; pictures: PictureImage[]; id3?: Id3Tag }

interface Source { name: string; rank: number; tags: TagMap; pictures: PictureImage[]; notMoved: string[]; lossy?: string[]; addOnly?: boolean }

// The fuller format wins over the others when blocks being removed disagree
const RANK = { id3v2: 0, apev2: 1, id3v1: 2 }

const asList = (v: TagValue | undefined) => tagValues(v)
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

// --- Frames with a known place ---------------------------------------------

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

/**
 * An RVA2 frame as ReplayGain tags, as Quod Libet maps it: identification
 * "track" or "album", the master volume channel only. null for any other
 * RVA2 (other channels, other identifications), which has no such place.
 */
export function rva2Tags(body: Buffer): TagMap | null {
  const end = body.indexOf(0)
  if (end < 0) return null
  const id = body.toString('latin1', 0, end).toLowerCase()
  if (id !== 'track' && id !== 'album') return null
  let i = end + 1
  const tags: TagMap = {}
  while (i < body.length) {
    if (i + 4 > body.length) return null
    const channel = body[i]
    const gain = body.readInt16BE(i + 1) / 512
    const bits = body[i + 3]
    const bytes = Math.ceil(bits / 8)
    if (i + 4 + bytes > body.length || channel !== 1) return null
    tags[`replaygain_${id}_gain`] = `${gain.toFixed(2)} dB`
    if (bits > 0) {
      let peak = 0
      for (let k = 0; k < bytes; k++) peak = peak * 256 + body[i + 4 + k]
      peak = peak / 2 ** (bytes * 8 - 1)
      tags[`replaygain_${id}_peak`] = peak.toFixed(6)
    }
    i += 4 + bytes
  }
  return Object.keys(tags).length ? tags : null
}

/** An APIC frame's picture, with its description; null when it can't be read. */
function apicImage(body: Buffer): PictureImage | null {
  const enc = body[0]
  const mimeEnd = body.indexOf(0, 1)
  if (mimeEnd < 0 || mimeEnd + 2 > body.length) return null
  const [d, data] = splitAtNul(enc, body.subarray(mimeEnd + 2))
  if (!data.length) return null
  return { data: Buffer.from(data), mimeType: normaliseMime(body.toString('latin1', 1, mimeEnd)), pictureType: body[mimeEnd + 1], description: decode(enc, d) }
}

/** An APIC frame for a picture, in this version. */
function apicFrame(pic: PictureImage, version: Id3Version): Id3Frame {
  const desc = pic.description ?? ''
  const latin = /^[\x00-\xff]*$/.test(desc)
  const d = latin ? { enc: 0, bytes: Buffer.from(desc, 'latin1') } : encode(version, desc)
  const body = Buffer.concat([Buffer.from([d.enc]), Buffer.from(`${pic.mimeType}\0`, 'latin1'), Buffer.from([pic.pictureType]),
    d.bytes, Buffer.alloc(d.enc === 1 || d.enc === 2 ? 2 : 1), pic.data])
  return { id: 'APIC', flags: Buffer.alloc(2), stored: body, body }
}

// --- Reading -----------------------------------------------------------------

/** The values and pictures of a block to remove (or, addOnly, of a kept ID3v1 tag). */
async function readSource(filePath: string, block: TagBlock, keys: KeyTables): Promise<Source> {
  const bytes = await readBlock(filePath, block)
  const name = blockName(block)
  if (block.kind === 'id3v1') {
    const tags = readId3v1(bytes)
    const lossy: string[] = []
    // Genre byte 0 (Blues) or 12 (Other): what taggers leave when there is no genre
    if (bytes[127] === 0 || bytes[127] === 12) {
      lossy.push(`ID3v1 genre "${tags.genre}" not moved: genre byte ${bytes[127]} is what taggers leave when there is no genre`)
      delete tags.genre
    }
    return { name, rank: RANK.id3v1, tags, pictures: [], notMoved: [], lossy }
  }
  if (block.kind === 'apev2') {
    const { items, problem } = parseApe(bytes)
    const { tags, pictures, unread } = apeToTags(items, keys.vorbis)
    return { name, rank: RANK.apev2, tags, pictures, notMoved: [...unread, ...(problem ? [`part of the tag (${problem})`] : [])] }
  }
  let tag = parseId3(bytes)
  const notMoved: string[] = []
  if (tag.problem) {
    // Nothing of a tag that can't be read in full is moved: it all goes with it
    const ids = [...new Set(tag.frames.map(f => f.id))]
    return { name, rank: RANK.id3v2, tags: {}, pictures: [], notMoved: [`the whole ${name} tag${ids.length ? ` (${ids.join(', ')})` : ''}: part of it can't be read (${tag.problem})`] }
  }
  const unreadable = tag.frames.filter(f => f.body === null)
  notMoved.push(...unreadable.map(f => f.id))
  tag = { ...tag, frames: tag.frames.filter(f => f.body !== null) }
  // ID3v2.3's date, original date and people frames read as their 2.4 frames
  if (tag.version === 3) {
    const v4 = convertId3(tag, 4)
    notMoved.push(...v4.notMoved)
    tag = v4.tag
  }
  const tags = readId3Tags(tag.frames, tag.version, keys.id3)
  const pictures: PictureImage[] = []
  for (const f of tag.frames) {
    const body = f.body!
    if (f.id === 'APIC') {
      const img = apicImage(body)
      if (img) { pictures.push(img); continue }
    }
    const mapped = f.id === 'POPM' ? popmTags(body) : f.id === 'PCNT' ? pcntTags(body) : f.id === 'RVA2' ? rva2Tags(body) : undefined
    if (mapped !== undefined) {
      if (mapped) {
        for (const [k, v] of Object.entries(mapped)) {
          if (tags[k] === undefined) tags[k] = v
          // The same field held twice (a TXXX and this frame) with values that disagree: one would be lost
          else if (!sameValues(tags[k], v)) notMoved.push(`${f.id} (${k.toUpperCase()} "${asList(v).join('; ')}" disagrees with "${asList(tags[k]).join('; ')}")`)
        }
        continue
      }
      notMoved.push(f.id)
      continue
    }
    const asTag = isId3TextId(f.id) || isId3UrlId(f.id) || ['TXXX', 'WXXX', 'COMM', 'USLT'].includes(f.id)
      || (f.id === 'UFID' && body.toString('latin1', 0, 22) === 'http://musicbrainz.org')
    if (!asTag) notMoved.push(f.id)
  }
  // Frames with no key of their own, under Picard's Vorbis names (TSOP:
  // artistsort). Any other such frame (a COMM or WXXX with a description, a
  // frame Picard does not move to Vorbis comments) has no place there.
  const add = (key: string, value: TagValue, frame: string) => {
    if (tags[key] === undefined) tags[key] = value
    else if (!sameValues(tags[key], value)) notMoved.push(`${frame} (${key.toUpperCase()} "${asList(value).join('; ')}" disagrees with "${asList(tags[key]).join('; ')}")`)
  }
  for (const key of Object.keys(tags)) {
    const frameName = otherName(key)
    const id = frameName?.slice(0, 4).toUpperCase() ?? ''
    if (!frameName || !/^[a-z0-9]{4}(:|$)/.test(frameName)
      || !(isId3TextId(id) || isId3UrlId(id) || ['COMM', 'USLT', 'WXXX', 'GRP1', 'MVNM', 'MVIN'].includes(id))) continue
    const frame = frameName.toUpperCase()
    const value = tags[key]
    delete tags[key]
    const picard = frame.length === 4 && !NOT_MOVED_TO_VORBIS.has(frame) ? picardName(frame) : undefined
    if (picard) { add(picard, value, frame); continue }
    // MVIN: Picard's movement number and total ("2/4")
    const mvin = frame === 'MVIN' ? asList(value)[0]?.match(/^(\d+)(?:\/(\d+))?$/) : null
    if (mvin && asList(value).length === 1) {
      add('movement', mvin[1], frame)
      if (mvin[2]) add('movementtotal', mvin[2], frame)
      continue
    }
    notMoved.push(frame)
  }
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
    for (let n = 0; n < 10000; n++) {
      if ((await handle.read(hdr, 0, 4, pos)).bytesRead < 4) throw new Error('The FLAC metadata is cut short')
      const last = (hdr[0] & 0x80) !== 0
      const type = hdr[0] & 0x7f
      const len = hdr.readUIntBE(1, 3)
      if (type === 0 || type === 6) {
        const body = Buffer.alloc(len)
        await handle.read(body, 0, len, pos + 4)
        if (type === 0) streaminfo = body
        else {
          const p = parseFlacPictureFull(body)
          if (!p) throw new Error('A FLAC picture can\'t be read')
          pictures.push(p)
        }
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

interface PictureBlocks { readPictureBlocks(filePath: string): Promise<Buffer[]>; addPictures(filePath: string, images: PictureImage[]): Promise<void> }
const oggPictures = (driver: ITagDriver): PictureBlocks => {
  const d = driver as unknown as Partial<PictureBlocks>
  if (!d.readPictureBlocks || !d.addPictures) throw new Error('The Ogg driver can\'t read pictures')
  return d as PictureBlocks
}

/** The main format's tags and pictures, as the file is now. */
async function mainTags(filePath: string, layout: TagLayout, ctx: ConvertContext): Promise<Main> {
  if (layout.container === 'mp3') {
    const v2 = layout.blocks.find(b => b.kind === 'id3v2')
    const tag = parseId3(v2 ? await readBlock(filePath, v2) : Buffer.alloc(0))
    const pictures = tag.frames.flatMap(f => f.id === 'APIC' && f.body ? [apicImage(f.body)].filter(Boolean) as PictureImage[] : [])
    return { tags: readId3Tags(tag.frames, tag.version, ctx.keys.id3), pictures, id3: tag }
  }
  const tags = await ctx.driver.readTags(filePath)
  if (layout.container === 'flac') return { tags, pictures: (await flacMeta(filePath, dataStart(layout))).pictures }
  const blocks = await oggPictures(ctx.driver).readPictureBlocks(filePath)
  const pictures = blocks.map(b => parseFlacPictureFull(b))
  if (pictures.some(p => !p)) throw new Error('A picture in the file can\'t be read')
  return { tags, pictures: pictures as PictureImage[] }
}

/** The codec of an Ogg stream's first packet: 'vorbis', 'opus', or what else it is. */
async function oggCodec(filePath: string, start: number): Promise<string> {
  const handle = await fs.open(filePath, 'r')
  try {
    const page = Buffer.alloc(27 + 255 + 64)
    await handle.read(page, 0, page.length, start)
    const segs = page[26]
    const p = page.subarray(27 + segs)
    if (p.toString('latin1', 0, 7) === '\x01vorbis') return 'vorbis'
    if (p.toString('latin1', 0, 8) === 'OpusHead') return 'opus'
    if (p.toString('latin1', 0, 5) === '\x7fFLAC') return 'FLAC'
    if (p.toString('latin1', 0, 8) === 'Speex   ') return 'Speex'
    return 'an unknown codec'
  } finally {
    await handle.close()
  }
}

// --- Planning ----------------------------------------------------------------

const pictureId = (p: PictureImage) => `${p.pictureType}|${p.description ?? ''}|${sha(p.data)}`

/** A file's identity: any write to it changes one of these. */
const identity = (st: import('fs').Stats) => ({ size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, dev: st.dev })

/**
 * The file's identity, the plan and the settings it was made with. Not
 * allowLoss, nor the skip it decides: the preview's checkbox changes them
 * without a new preview, and the run checks them itself.
 */
function fingerprintOf(plan: FilePlan, st: import('fs').Stats, ctx: ConvertContext): string {
  const { fingerprint: _, skipped, ...rest } = plan
  const kept = skipped === SKIPPED ? {} : { skipped }
  return sha(Buffer.from(JSON.stringify({ file: identity(st), plan: { ...rest, ...kept }, prefs: ctx.prefs })))
}

/** Works out what converting the file would do. Reads only. real: the file a symlink points to. */
async function build(real: string, shown: string, ctx: ConvertContext): Promise<Built> {
  const st = await fs.stat(real)
  const layout = await readTagLayout(real)
  const plan: FilePlan = {
    path: shown, container: layout?.container ?? 'flac', reasons: [], remove: [], fields: [], pictures: [], id3v1Losses: [], lossy: [], notMoved: [], fingerprint: '',
  }
  const done = (b: Omit<Built, 'plan'> = { layout, changes: { remove: [], reasons: [] }, write: {}, pictures: [], main: { tags: {}, pictures: [] } }): Built => {
    plan.fingerprint = fingerprintOf(plan, st, ctx)
    return { plan, ...b }
  }
  if (!layout) { plan.problem = `${path.basename(shown)} does not start as its format should, so its tags were left alone`; return done() }
  if (layout.problem) {
    // The end shows a tag block that doesn't check out: nothing is touched
    plan.reasons = ['The tags at the end of the file can\'t be told apart from the audio']
    plan.skipped = `Skipped: ${layout.problem}`
    return done()
  }
  const changes = formatChanges(layout.container, layout.blocks, ctx.prefs)
  if (!changes.reasons.length) return done()
  plan.reasons = changes.reasons
  plan.remove = changes.remove.map(i => blockName(layout.blocks[i]))
  if (changes.id3v2Version) plan.id3v2Version = changes.id3v2Version
  if (layout.container === 'ogg') {
    const codec = await oggCodec(real, dataStart(layout))
    if (codec !== 'vorbis' && codec !== 'opus') { plan.problem = `Only Vorbis or Opus Ogg files can be converted; this one holds ${codec}`; return done() }
  }

  const main = await mainTags(real, layout, ctx)
  // MP3: the ID3v2 tag in the version wanted
  let id3: Id3Tag | undefined
  if (layout.container === 'mp3') {
    const tag = main.id3!
    const problem = tag.size ? id3ConvertProblem(tag) : null
    if (problem) { plan.problem = `The ID3v2 tag can't be rewritten: ${problem}`; return done() }
    const target = changes.id3v2Version ?? (tag.size ? tag.version : ctx.prefs.mp3.id3v2)
    if (!tag.size) id3 = { version: target, frames: [], size: 0 }
    else if (target !== tag.version || layout.blocks.find(b => b.kind === 'id3v2')?.version !== target) {
      const conv = convertId3(tag, target)
      id3 = conv.tag
      plan.lossy.push(...conv.lossy)
      plan.notMoved.push(...conv.notMoved.map(n => `${n} (${blockName({ kind: 'id3v2', version: tag.version })})`))
    } else id3 = { ...tag, frames: [...tag.frames] }
  }
  const version: Id3Version = id3?.version ?? 4

  const sources = (await Promise.all(changes.remove.map(i => readSource(real, layout.blocks[i], ctx.keys))))
  // MP3 with an ID3v1 tag kept: rebuilt from ID3v2, so what only it holds goes into ID3v2 first
  const v1Index = layout.blocks.findIndex(b => b.kind === 'id3v1')
  const keepsV1 = layout.container === 'mp3' && v1Index >= 0 && !changes.remove.includes(v1Index) && ctx.prefs.mp3.id3v1 !== 'remove'
  if (keepsV1) sources.push({ ...(await readSource(real, layout.blocks[v1Index], ctx.keys)), addOnly: true })
  sources.sort((a, b) => a.rank - b.rank)
  for (const src of sources) {
    if (layout.container !== 'mp3') {
      // Keyed as the main format reads them back
      src.tags = fromVorbis(Object.fromEntries(Object.entries(src.tags).map(([k, v]) => [vorbisName(k, ctx.keys.vorbis).toLowerCase(), v])), ctx.keys.vorbis)
    } else {
      // Picard's movement number and total: one MVIN frame ("2/4")
      const t = src.tags
      if ((t.movement !== undefined || t.movementtotal !== undefined) && !ctx.keys.id3.spec('movement')) {
        const n = asList(t.movement)
        const total = asList(t.movementtotal)
        if (n.length === 1 && /^\d+$/.test(n[0]) && total.length <= 1 && total.every(x => /^\d+$/.test(x))) {
          t[otherNameKey('MVIN')] = total.length ? `${n[0]}/${total[0]}` : n[0]
        } else {
          src.notMoved.push(`MOVEMENT "${n.join('; ')}"${total.length ? ` / MOVEMENTTOTAL "${total.join('; ')}"` : ''} (no movement number ID3 can hold)`)
        }
        delete t.movement
        delete t.movementtotal
      }
      // Picard's names with a frame of their own (ARTISTSORT: TSOP)
      src.tags = Object.fromEntries(Object.entries(src.tags).map(([k, v]) => {
        if (ctx.keys.id3.spec(k)) return [k, v]
        let frameId = picardFrame(k, version)
        if (frameId === 'TORY' && !asList(v).every(x => /^\d{4}$/.test(x))) {
          frameId = 'TDOR'
          plan.lossy.push(`${k} "${asList(v).join('; ')}" written to TDOR: ID3v2.3's TORY holds a year only`)
        }
        return [frameId ? otherNameKey(frameId) : k, v]
      }))
    }
  }

  const write: TagMap = {}
  // The value each key takes from the blocks: the fullest format's
  const taken = new Map<string, string[]>()
  // ID3v1's copy of a value is that value cut down to fit, at best
  const cutDown = (key: string, vals: string[], full: string[]) => {
    const asV1 = readId3v1(buildId3v1({ [key]: full }).bytes)[key]
    return asV1 !== undefined && asV1 === vals[0]
  }
  for (const src of sources) {
    plan.notMoved.push(...src.notMoved.map(n => `${n} (${src.name})`))
    plan.lossy.push(...src.lossy ?? [])
    for (const [key, value] of Object.entries(src.tags)) {
      const vals = asList(value)
      if (!vals.length) continue
      const prev = taken.get(key)
      if (prev) {
        // Two blocks disagree: the fuller one's value is taken. The other is
        // listed and, as no tag keeps it (a kept ID3v1 tag is rebuilt with
        // the value taken), counts as data that can't be moved
        if (sameValues(vals, prev) || (src.rank === RANK.id3v1 && cutDown(key, vals, prev))) continue
        plan.fields.push({ key, value: vals, from: src.name, current: prev, action: 'keep' })
        plan.notMoved.push(`${key} "${vals.join('; ')}" (${src.name}: ${src.addOnly ? 'the tag it goes to' : 'another tag being removed'} holds "${prev.join('; ')}")`)
        continue
      }
      taken.set(key, vals)
      const current = asList(main.tags[key])
      if (!current.length) { plan.fields.push({ key, value: vals, from: src.name, action: 'add' }); write[key] = value; continue }
      if (sameValues(vals, current)) continue
      if (src.rank === RANK.id3v1) {
        // ID3v1 never wins. A value of its own (not a cut-down copy) goes
        // with it, whether the tag is removed or rebuilt from ID3v2: it
        // counts as data that can't be moved
        if (cutDown(key, vals, current)) continue
        plan.fields.push({ key, value: vals, from: src.name, current, action: 'keep' })
        plan.notMoved.push(`${key} "${vals.join('; ')}" (${src.name}: the main tag holds "${current.join('; ')}")`)
        continue
      }
      const action = ctx.prefs.conflict === 'other' ? 'replace' : 'keep'
      plan.fields.push({ key, value: vals, from: src.name, current, action })
      if (action === 'replace') write[key] = value
    }
  }

  // Pictures: every one moves, with its description; one already there is not added twice
  const pictures: PictureImage[] = []
  const have = new Map(main.pictures.map(p => [`${p.pictureType}|${sha(p.data)}`, p.description ?? '']))
  const descs = new Set(main.pictures.map(p => p.description ?? ''))
  const types = new Set(main.pictures.map(p => p.pictureType))
  for (const src of sources) {
    for (const pic of src.pictures) {
      const id = `${pic.pictureType}|${sha(pic.data)}`
      if (have.has(id)) {
        const there = have.get(id)!
        if (there !== (pic.description ?? '')) plan.lossy.push(`A picture described "${pic.description ?? ''}" (${src.name}) is not added: the same image of the same type is already there, described "${there}"`)
        continue
      }
      have.set(id, pic.description ?? '')
      // One file icon (types 1 and 2) per file, in every format
      if ((pic.pictureType === 1 || pic.pictureType === 2) && types.has(pic.pictureType)) {
        plan.notMoved.push(`a second file icon picture (${src.name})`)
        continue
      }
      let description = pic.description ?? ''
      if (layout.container === 'mp3' && descs.has(description)) {
        // ID3 holds one picture per description
        let n = 2
        while (descs.has(`${description} (${n})`)) n++
        plan.lossy.push(`A picture's description "${description}" becomes "${description} (${n})": ID3 holds one picture per description`)
        description = `${description} (${n})`
      }
      descs.add(description)
      types.add(pic.pictureType)
      pictures.push({ ...pic, description })
      plan.pictures.push({ pictureType: pic.pictureType, mimeType: pic.mimeType, bytes: pic.data.length, description, from: src.name, action: 'add' })
    }
  }

  let v1Bytes: Buffer | undefined
  if (layout.container === 'mp3') {
    if (changes.addId3v1) plan.id3v1 = 'add'
    else if (keepsV1) plan.id3v1 = 'update'
    if (plan.id3v1) {
      // ID3v1 from the ID3v2 tag as it will be
      const final: Id3Tag = { ...id3!, frames: [...id3!.frames] }
      applyId3Tags(final, write, ctx.keys.id3)
      const target = readId3Tags(final.frames, final.version, ctx.keys.id3)
      if (plan.id3v1 === 'add') {
        const built = buildId3v1(target)
        v1Bytes = built.bytes
        plan.id3v1Losses = built.losses
      } else {
        // Only the fields that differ are rewritten, each listed; the other bytes stay
        const old = await readBlock(real, layout.blocks[v1Index])
        const before = readId3v1(old)
        const after = readId3v1(buildId3v1(target).bytes)
        const differ = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => before[k] !== after[k])
        const patched = patchId3v1(old, target, differ)
        v1Bytes = patched.bytes
        plan.id3v1Losses = patched.losses
        for (const k of differ) plan.lossy.push(`ID3v1 ${k} "${before[k] ?? ''}" becomes "${after[k] ?? ''}"`)
      }
    }
  }

  if (st.nlink > 1) plan.skipped = `Skipped: the file has ${st.nlink} hard links, which replacing it would split`
  else if ((st.mode & 0o200) === 0) plan.skipped = 'Skipped: the file is read-only'
  // Data with no place in the main format would go with its block: such a
  // file is left alone unless the user accepted that loss for this run
  else if (plan.notMoved.length && !ctx.allowLoss) plan.skipped = SKIPPED
  return done({ layout, changes, write, pictures, main, id3, v1Bytes })
}

/** What converting the file to the preference would do: the preview. */
export async function planTagFormats(filePath: string, ctx: ConvertContext): Promise<FilePlan> {
  return (await build(await fs.realpath(filePath), filePath, ctx)).plan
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
 * An Ogg stream's audio: the SHA-256 of every packet but the comment header
 * (the second packet, in Vorbis and Opus), so the identification and setup
 * headers are covered too, and the last page's granule position (where the
 * audio ends). vorbiscomment rewrites the header pages, so the pages differ;
 * the packets must not.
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
        if (n === 0 && whole.toString('latin1', 0, 7) !== '\x01vorbis' && whole.toString('latin1', 0, 8) !== 'OpusHead') {
          throw new Error('Only Vorbis or Opus Ogg streams can be checked')
        }
        if (n !== 1) hash.update(whole)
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
  if (!after || after.problem) throw new Error('The new file does not start or end as its format should')
  const timeoutMs = await timeoutForFiles([work], DECODE_BASE_MS, DECODE_MS_PER_MB)
  if (before.container === 'flac') {
    const [a, b] = await Promise.all([flacMeta(original, dataStart(before)), flacMeta(work, dataStart(after))])
    if (!a.streaminfo.equals(b.streaminfo)) throw new Error('STREAMINFO differs in the new file')
    const [ha, hb] = await Promise.all([rangeHash(original, a.audioStart, dataEnd(before)), rangeHash(work, b.audioStart, dataEnd(after))])
    if (ha !== hb) throw new Error('The audio frames differ in the new file')
    const { code, stderr } = await spawnTool(ctx.bins.flac, ['-t', '-s', work], { timeoutMs, file: original, allowFailure: true })
    if (code !== 0) throw new Error(`flac -t failed on the new file: ${stderr.trim().split('\n').find(l => !/WARNING/.test(l)) ?? `exit code ${code}`}`)
  } else if (before.container === 'mp3') {
    const [ha, hb] = await Promise.all([rangeHash(original, dataStart(before), dataEnd(before)), rangeHash(work, dataStart(after), dataEnd(after))])
    if (ha !== hb) throw new Error('The audio frames differ in the new file')
  } else {
    const [a, b] = await Promise.all([oggAudio(original, dataStart(before), dataEnd(before)), oggAudio(work, dataStart(after), dataEnd(after))])
    if (a.hash !== b.hash || a.granule !== b.granule) throw new Error('The audio packets differ in the new file')
    const { code, stderr } = await spawnTool(ctx.bins.ffmpeg, ['-nostdin', '-hide_banner', '-v', 'error', '-i', work, '-map', '0:a', '-f', 'null', '-'], { timeoutMs, file: original, allowFailure: true })
    if (code !== 0 || stderr.trim()) throw new Error(`The new file does not decode cleanly: ${stderr.trim().split('\n')[0] || `exit code ${code}`}`)
  }
}

const norm = (tags: TagMap) => new Map(Object.entries(tags)
  .filter(([k]) => k.toLowerCase() !== 'metadata_block_picture')
  .map(([k, v]) => [k.toLowerCase(), asList(v).join('\0')] as const)
  .filter(([, v]) => v !== ''))

/** Throws unless both tag maps hold the same keys with the same values. */
function sameMaps(expected: TagMap, got: TagMap, what: string): void {
  const a = norm(expected)
  const b = norm(got)
  for (const [k, v] of a) if (b.get(k) !== v) throw new Error(`${k} did not read back from the new ${what} as expected`)
  for (const k of b.keys()) if (!a.has(k)) throw new Error(`The new ${what} holds ${k}, which it should not`)
}

/** Throws unless both sets of pictures are the same: type, description and data. */
function samePictures(expected: PictureImage[], got: PictureImage[]): void {
  const a = expected.map(pictureId).sort()
  const b = got.map(pictureId).sort()
  if (a.length !== b.length) throw new Error(`The new file holds ${b.length} pictures; ${a.length} were expected`)
  if (a.some((x, i) => x !== b[i])) throw new Error('A picture did not read back from the new file as expected')
}

/** Throws unless the work file's tags and pictures are exactly those expected, and match the preference. */
async function verifyTags(work: string, ctx: ConvertContext, built: Built, expectedId3?: Id3Tag): Promise<void> {
  const layout = await readTagLayout(work)
  if (!layout) throw new Error('The new file does not start as its format should')
  const left = formatChanges(layout.container, layout.blocks, ctx.prefs).reasons
  if (left.length) throw new Error(`The new file still does not match the preference: ${left.join('; ')}`)
  const now = await mainTags(work, layout, ctx)
  samePictures([...built.main.pictures, ...built.pictures], now.pictures)
  if (layout.container !== 'mp3') {
    sameMaps({ ...built.main.tags, ...built.write }, now.tags, 'tags')
    return
  }
  // MP3: the frames are those built, byte for byte, and Graffiti reads the
  // same values as before, but for those moved in
  const frames = (t: Id3Tag) => t.frames.map(f => `${f.id}:${f.body!.toString('base64')}`).join('\n')
  if (!now.id3 || now.id3.version !== expectedId3!.version || frames(now.id3) !== frames(expectedId3!)) {
    throw new Error('The ID3v2 tag did not read back from the new file as it was built')
  }
  const before = norm(built.main.tags)
  const after = norm(now.tags)
  const rename: Record<string, string> = { 'name:tdor': 'name:tory', 'name:tory': 'name:tdor' }
  for (const [k, v] of before) {
    if (built.write[k] !== undefined) continue
    const got = after.get(k) ?? after.get(rename[k] ?? '')
    if (got === undefined || got.split('\0').join('/') !== v.split('\0').join('/')) throw new Error(`${k} did not read back from the new tag as it was`)
  }
  for (const [k, v] of Object.entries(built.write)) {
    if (after.get(k.toLowerCase()) !== asList(v).join('\0') && after.get(k.toLowerCase())?.split('\0').join('/') !== asList(v).join('/')) {
      throw new Error(`${k} did not read back from the new tag as written`)
    }
  }
  if (built.plan.id3v1) {
    const d = await fs.readFile(work)
    const v1 = layout.blocks.find(b => b.kind === 'id3v1')
    if (!v1) throw new Error('The new file has no ID3v1 tag')
    if (!built.v1Bytes || !built.v1Bytes.equals(d.subarray(v1.start, v1.end))) {
      throw new Error('The ID3v1 tag did not read back as built')
    }
  }
}

async function flush(p: string, folder = false): Promise<void> {
  let fh: fs.FileHandle
  try { fh = await fs.open(p, 'r') } catch (err) { if (folder) return; throw err }
  try { await fh.sync() } catch (err) { if (!folder) throw err } finally { await fh.close() }
}

/** Writes the MP3's new tags to the work file: ID3v2 in the version wanted, pictures, ID3v1. Returns the tag written. */
async function writeMp3(work: string, built: Built, ctx: ConvertContext): Promise<Id3Tag> {
  const file = await fs.readFile(work)
  const tag: Id3Tag = { ...built.id3!, frames: [...built.id3!.frames] }
  applyId3Tags(tag, built.write, ctx.keys.id3)
  for (const pic of built.pictures) tag.frames.push(apicFrame(pic, tag.version))
  let out = buildId3File(file, tag)
  if (built.v1Bytes) out = Buffer.concat([built.plan.id3v1 === 'update' ? out.subarray(0, out.length - 128) : out, built.v1Bytes])
  await fs.writeFile(work, out)
  return tag
}

/** Adds PICTURE blocks after a FLAC file's last metadata block. */
async function addFlacPictures(work: string, pictures: PictureImage[]): Promise<void> {
  if (!pictures.length) return
  const d = await fs.readFile(work)
  const layout = await readTagLayout(work)
  if (!layout || layout.problem) throw new Error('The new file does not start as its format should')
  let pos = dataStart(layout) + 4
  for (;;) {
    if (pos + 4 > d.length) throw new Error('The FLAC metadata is cut short')
    const last = (d[pos] & 0x80) !== 0
    const next = pos + 4 + d.readUIntBE(pos + 1, 3)
    if (last) {
      const head = Buffer.from(d.subarray(0, next))
      head[pos] &= 0x7f
      const blocks = pictures.map((p, i) => {
        const body = buildFlacPicture(p)
        if (body.length >= 1 << 24) throw new Error('A picture is too large for a FLAC metadata block')
        const h = Buffer.alloc(4)
        h[0] = 6 | (i === pictures.length - 1 ? 0x80 : 0)
        h.writeUIntBE(body.length, 1, 3)
        return Buffer.concat([h, body])
      })
      await fs.writeFile(work, Buffer.concat([head, ...blocks, d.subarray(next)]))
      return
    }
    pos = next
  }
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
 * had when it was scanned; a file that differs is refused, as is one whose
 * plan differs from the preview's (ctx.fingerprint). A symlink is followed:
 * the file it points to is converted, and the link stays. Returns the plan
 * carried out (no reasons: nothing to do; skipped: left alone).
 */
export async function convertTagFormats(filePath: string, expected: { size: number; mtime: number }, ctx: ConvertContext, hooks: ConvertHooks = {}): Promise<FilePlan> {
  const real = await fs.realpath(filePath)
  const locked = <T>(fn: () => Promise<T>) => withPathLock(real, () => real === path.resolve(filePath) ? fn() : withPathLock(filePath, fn))
  return uncancellable(() => locked(async () => {
    const st = await fs.stat(real)
    if (st.size !== expected.size || Math.floor(st.mtimeMs / 1000) !== expected.mtime) {
      throw new Error(`${path.basename(filePath)} changed since it was scanned: rescan the library first`)
    }
    const built = await build(real, filePath, ctx)
    const { plan, layout, changes } = built
    if (ctx.fingerprint && ctx.fingerprint !== plan.fingerprint) {
      throw new Error(`${path.basename(filePath)} or what converting it does changed since the preview: preview it again`)
    }
    if (plan.problem) throw new Error(plan.problem)
    if (!plan.reasons.length || !layout || plan.skipped) return plan
    const work = workName(real)
    try {
      const ranges = changes.remove.map(i => [layout.blocks[i].start, layout.blocks[i].end] as [number, number])
      await copyWithout(real, work, ranges, layout.size)
      let id3: Id3Tag | undefined
      if (layout.container === 'mp3') {
        id3 = await writeMp3(work, built, ctx)
      } else {
        if (Object.keys(built.write).length) await ctx.driver.writeTags(work, built.write)
        if (layout.container === 'flac') await addFlacPictures(work, built.pictures)
        else await oggPictures(ctx.driver).addPictures(work, built.pictures)
      }
      await verifyAudio(real, layout, work, ctx)
      await verifyTags(work, ctx, built, id3)
      await flush(work)
      // Owner first: chown clears the set-ID bits chmod then puts back
      const ws = await fs.stat(work)
      if (ws.uid !== st.uid || ws.gid !== st.gid) {
        await fs.chown(work, st.uid, st.gid).catch(err => {
          throw new Error(`${path.basename(filePath)} was not converted: its owner (${st.uid}:${st.gid}) can't be kept (${(err as Error).message})`)
        })
      }
      await fs.chmod(work, st.mode & 0o7777)
      const now = await fs.stat(real)
      if (now.size !== st.size || now.mtimeMs !== st.mtimeMs || now.ino !== st.ino || now.ctimeMs !== st.ctimeMs) {
        throw new Error(`${path.basename(filePath)} changed while it was converted; it was left as it was`)
      }
      await hooks.beforeReplace?.(work)
      await fs.rename(work, real)
    } catch (err) {
      await fs.rm(work, { force: true })
      throw err
    }
    await flush(path.dirname(real), true)
    return plan
  }))
}

// The tag blocks around a file's audio, found from its first and last bytes:
// ID3v2 at the start, APEv2 and ID3v1 at the end. Some are the container's
// own (an MP3's ID3v2 and ID3v1); others are not part of the format at all
// (ID3 or APE on a FLAC or Ogg file) and are only there because a tagger put
// them there. tagFormats.ts says which ones the user wants.
//
// Also here: reading and writing ID3v1 (fixed 128 bytes) and reading APEv2,
// the two formats Graffiti does not otherwise handle.
import fs from 'fs/promises'
import path from 'path'
import type { PictureImage, TagMap } from './ITagDriver.js'
import type { VorbisKeyTable } from './standardTags.js'
import { fromVorbis } from './vorbisComments.js'
import { normaliseMime } from './flacPicture.js'
import { parseFrameHeader } from './audioLength.js'

export type BlockKind = 'id3v2' | 'id3v1' | 'apev2'
export type Container = 'flac' | 'mp3' | 'ogg'

export interface TagBlock {
  kind: BlockKind
  at: 'start' | 'end'
  /** Byte range in the file. */
  start: number
  end: number
  /** ID3v2: the major version (2, 3 or 4). */
  version?: number
}

export interface TagLayout {
  container: Container
  size: number
  /** In file order. */
  blocks: TagBlock[]
  /** Why the bytes at the end can't be told apart from the audio; no block is given there then. */
  problem?: string
}

const CONTAINER_BY_EXT: Record<string, Container> = { '.flac': 'flac', '.mp3': 'mp3', '.ogg': 'ogg' }

/** The container of a file, by its extension; undefined for formats with no choice of tag format (M4A). */
export const containerOf = (filePath: string): Container | undefined => CONTAINER_BY_EXT[path.extname(filePath).toLowerCase()]

const MAGIC: Partial<Record<Container, string>> = { flac: 'fLaC', ogg: 'OggS' }

/** The size of an ID3v2 tag that starts at d[0], or 0. */
export function id3v2Size(d: Buffer): number {
  if (d.length < 10 || d.toString('latin1', 0, 3) !== 'ID3' || d[3] < 2 || d[3] > 4 || d[4] === 0xff) return 0
  if (d.subarray(6, 10).some(b => b & 0x80)) return 0
  const size = ((d[6] & 0x7f) << 21) | ((d[7] & 0x7f) << 14) | ((d[8] & 0x7f) << 7) | (d[9] & 0x7f)
  return 10 + size + (d[3] === 4 && d[5] & 0x10 ? 10 : 0)
}

/** Reads byte ranges of a file, or of a file already in memory. */
export interface ByteSource { size: number; read(at: number, n: number): Promise<Buffer> }

/** A file in memory as a ByteSource. */
export const bufferSource = (b: Buffer): ByteSource => ({
  size: b.length,
  read: async (at, n) => b.subarray(Math.max(0, at), Math.max(0, Math.min(b.length, at + n))),
})

/**
 * The tag blocks of a file, or null when it is not a file of its container
 * as far as these bytes show (a FLAC file whose data does not start with
 * fLaC after its ID3 tags).
 */
export async function readTagLayout(filePath: string): Promise<TagLayout | null> {
  const container = containerOf(filePath)
  if (!container) return null
  const handle = await fs.open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    return await tagLayoutOf(container, {
      size,
      read: async (at, n) => {
        const b = Buffer.alloc(Math.max(0, Math.min(n, size - at)))
        if (b.length) await handle.read(b, 0, b.length, at)
        return b
      },
    })
  } finally {
    await handle.close()
  }
}

/**
 * The tag blocks of a file of this container (see readTagLayout).
 *
 * The blocks at the end are only taken as tags when they are sure to be:
 * an APEv2 tag must parse exactly (header and footer agree, every item fits
 * and the count is right), and the audio must end exactly where the first
 * block starts (the MPEG frames or the Ogg pages walked from the start land
 * there, or the last FLAC frame's CRC ends there). "TAG" 128 bytes from the
 * end can be audio; a damaged APEv2 size would cut audio. When the end shows
 * a block ("TAG", an APEv2 footer) that doesn't check out, no block is given
 * there and `problem` says why: nothing at the end is ever removed, added or
 * rewritten then.
 */
export async function tagLayoutOf(container: Container, src: ByteSource): Promise<TagLayout | null> {
  const { size } = src
  const blocks: TagBlock[] = []
  let pos = 0
  // Some taggers stack more than one ID3v2 tag
  for (let i = 0; i < 4; i++) {
    const head = await src.read(pos, 10)
    const n = id3v2Size(head)
    if (!n || pos + n > size) break
    blocks.push({ kind: 'id3v2', at: 'start', start: pos, end: pos + n, version: head[3] })
    pos += n
    // An MP3 has one tag of its own; what follows is audio
    if (container === 'mp3') break
  }
  const magic = MAGIC[container]
  if (magic && (await src.read(pos, 4)).toString('latin1') !== magic) return null
  const dataStart = pos

  // The end: "TAG" 128 bytes from it means an ID3v1 tag, or audio that
  // happens to hold those bytes; an APEv2 footer before it (or at the end)
  // means an APEv2 tag. Either must check out (the APEv2 tag parses, the
  // audio ends exactly where the blocks start): a file whose end shows a
  // block that doesn't is never given a clean layout, only a problem.
  const hasTag = size - 128 >= dataStart && (await src.read(size - 128, 3)).toString('latin1') === 'TAG'
  const end = hasTag ? size - 128 : size
  const tail: TagBlock[] = hasTag ? [{ kind: 'id3v1', at: 'end', start: end, end: size }] : []
  const ape = await apeAt(src, end, dataStart)
  if (ape && 'problem' in ape) return { container, size, blocks, problem: ape.problem }
  let audioEnd = end
  if (ape) { tail.unshift({ kind: 'apev2', at: 'end', start: ape.start, end }); audioEnd = ape.start }
  if (!tail.length) return { container, size, blocks }
  const why = await audioEndProblem(container, src, dataStart, audioEnd)
  if (!why) return { container, size, blocks: [...blocks, ...tail] }
  return { container, size, blocks, problem: why }
}

/** An APEv2 tag ending at `end`: its start, or what is wrong with it; null when there is none. */
async function apeAt(src: ByteSource, end: number, dataStart: number): Promise<{ start: number } | { problem: string } | null> {
  if (end - 32 < dataStart) return null
  const footer = await src.read(end - 32, 32)
  if (footer.toString('latin1', 0, 8) !== 'APETAGEX') return null
  const tagSize = footer.readUInt32LE(12)
  const hasHeader = (footer.readUInt32LE(20) & 0x80000000) !== 0
  const start = end - tagSize - (hasHeader ? 32 : 0)
  if (tagSize < 32 || start < dataStart) return { problem: 'its APEv2 tag gives a size larger than the file: the tag is damaged' }
  const { problem } = parseApe(await src.read(start, end - start), hasHeader)
  return problem ? { problem: `its APEv2 tag is damaged (${problem})` } : { start }
}

/** Why the audio does not end exactly at `audioEnd`, or null when it does. */
async function audioEndProblem(container: Container, src: ByteSource, dataStart: number, audioEnd: number): Promise<string | null> {
  if (container === 'mp3') return mp3EndProblem(await src.read(dataStart, audioEnd - dataStart))
  if (container === 'ogg') return oggEndProblem(await src.read(dataStart, audioEnd - dataStart))
  return flacEndProblem(src, dataStart, audioEnd)
}

const END_PROBLEM = 'the audio does not end where the tags at its end would start, so they can\'t be told apart from it'

/** The MPEG frames, walked from the first: they must end exactly at the end of `d`. */
function mp3EndProblem(d: Buffer): string | null {
  // The first frame: a valid header followed by another
  let i = 0
  const limit = Math.min(d.length - 4, 64 * 1024)
  for (; i < limit; i++) {
    const f = parseFrameHeader(d, i)
    if (f && (i + f.length === d.length || parseFrameHeader(d, i + f.length))) break
  }
  if (i >= limit) return END_PROBLEM
  while (i < d.length) {
    const f = parseFrameHeader(d, i)
    if (!f) return END_PROBLEM
    i += f.length
  }
  return i === d.length ? null : END_PROBLEM
}

/** The Ogg pages, walked from the first: they must end exactly at the end of `d`. */
function oggEndProblem(d: Buffer): string | null {
  let i = 0
  while (i < d.length) {
    if (i + 27 > d.length || d.toString('latin1', i, i + 4) !== 'OggS') return END_PROBLEM
    const segs = d[i + 26]
    if (i + 27 + segs > d.length) return END_PROBLEM
    let len = 27 + segs
    for (let k = 0; k < segs; k++) len += d[i + 27 + k]
    i += len
  }
  return i === d.length ? null : END_PROBLEM
}

/**
 * FLAC: the last frame must end exactly at `audioEnd`: a frame header (with
 * a good CRC-8) whose frame's CRC-16 is the two bytes before `audioEnd`.
 */
async function flacEndProblem(src: ByteSource, dataStart: number, audioEnd: number): Promise<string | null> {
  // Where the audio frames start: after the last metadata block
  let pos = dataStart + 4
  for (let n = 0; ; n++) {
    const hdr = await src.read(pos, 4)
    if (hdr.length < 4 || n > 10000) return 'its FLAC metadata can\'t be read'
    pos += 4 + hdr.readUIntBE(1, 3)
    if (hdr[0] & 0x80) break
  }
  if (pos === audioEnd) return null
  if (pos > audioEnd) return END_PROBLEM
  const from = Math.max(pos, audioEnd - 4 * 1024 * 1024)
  const d = await src.read(from, audioEnd - from)
  let tried = 0
  for (let p = d.length - 8; p >= 0 && tried < 256; p--) {
    if (d[p] !== 0xff || (d[p + 1] & 0xfe) !== 0xf8 || !flacFrameHeaderOk(d, p)) continue
    tried++
    if (crc16Flac(d, p, d.length - 2) === d.readUInt16BE(d.length - 2)) return null
  }
  return END_PROBLEM
}

const CRC8 = (() => {
  const t = new Uint8Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; t[n] = c }
  return t
})()
const CRC16 = (() => {
  const t = new Uint16Array(256)
  for (let n = 0; n < 256; n++) { let c = n << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff; t[n] = c }
  return t
})()
function crc16Flac(d: Buffer, start: number, end: number): number {
  let c = 0
  for (let i = start; i < end; i++) c = ((c << 8) & 0xffff) ^ CRC16[((c >> 8) ^ d[i]) & 0xff]
  return c
}

/** Whether a FLAC frame header starts at p: its fields are valid and its CRC-8 matches. */
function flacFrameHeaderOk(d: Buffer, p: number): boolean {
  const bs = d[p + 2] >> 4
  const sr = d[p + 2] & 0xf
  const ch = d[p + 3] >> 4
  if (bs === 0 || sr === 0xf || ch > 10 || (d[p + 3] & 1)) return false
  let i = p + 4
  const first = d[i]
  const extra = first < 0x80 ? 0 : (first & 0xe0) === 0xc0 ? 1 : (first & 0xf0) === 0xe0 ? 2 : (first & 0xf8) === 0xf0 ? 3
    : (first & 0xfc) === 0xf8 ? 4 : (first & 0xfe) === 0xfc ? 5 : first === 0xfe ? 6 : -1
  if (extra < 0) return false
  i++
  for (let k = 0; k < extra; k++, i++) if (i >= d.length || (d[i] & 0xc0) !== 0x80) return false
  if (bs === 6) i += 1
  else if (bs === 7) i += 2
  if (sr === 12) i += 1
  else if (sr === 13 || sr === 14) i += 2
  if (i >= d.length) return false
  let c = 0
  for (let k = p; k < i; k++) c = CRC8[c ^ d[k]]
  return c === d[i]
}

/** Reads a block's bytes. */
export async function readBlock(filePath: string, block: TagBlock): Promise<Buffer> {
  const handle = await fs.open(filePath, 'r')
  try {
    const b = Buffer.alloc(block.end - block.start)
    await handle.read(b, 0, b.length, block.start)
    return b
  } finally {
    await handle.close()
  }
}

/** A block's name, as the UI shows it ("ID3v2.3", "APEv2"). */
export const blockName = (b: Pick<TagBlock, 'kind' | 'version'>): string =>
  b.kind === 'id3v2' ? `ID3v2${b.version ? `.${b.version}` : ''}` : b.kind === 'id3v1' ? 'ID3v1' : 'APEv2'

// --- ID3v1 -------------------------------------------------------------------

/** The ID3v1 genres (Winamp's list), by number. */
export const ID3V1_GENRES: readonly string[] = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal',
  'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial',
  'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk',
  'Fusion', 'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'AlternRock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic',
  'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta',
  'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave', 'Psychadelic', 'Rave', 'Showtunes',
  'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock',
  'Folk', 'Folk-Rock', 'National Folk', 'Swing', 'Fast Fusion', 'Bebob', 'Latin', 'Revival', 'Celtic', 'Bluegrass',
  'Avantgarde', 'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock', 'Slow Rock', 'Big Band', 'Chorus', 'Easy Listening', 'Acoustic',
  'Humour', 'Speech', 'Chanson', 'Opera', 'Chamber Music', 'Sonata', 'Symphony', 'Booty Bass', 'Primus', 'Porn Groove',
  'Satire', 'Slow Jam', 'Club', 'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul', 'Freestyle',
  'Duet', 'Punk Rock', 'Drum Solo', 'A capella', 'Euro-House', 'Dance Hall', 'Goa', 'Drum & Bass', 'Club-House', 'Hardcore',
  'Terror', 'Indie', 'BritPop', 'Afro-Punk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap', 'Heavy Metal', 'Black Metal', 'Crossover',
  'Contemporary Christian', 'Christian Rock', 'Merengue', 'Salsa', 'Thrash Metal', 'Anime', 'JPop', 'Synthpop', 'Abstract', 'Art Rock',
  'Baroque', 'Bhangra', 'Big Beat', 'Breakbeat', 'Chillout', 'Downtempo', 'Dub', 'EBM', 'Eclectic', 'Electro',
  'Electroclash', 'Emo', 'Experimental', 'Garage', 'Global', 'IDM', 'Illbient', 'Industro-Goth', 'Jam Band', 'Krautrock',
  'Leftfield', 'Lounge', 'Math Rock', 'New Romantic', 'Nu-Breakz', 'Post-Punk', 'Post-Rock', 'Psytrance', 'Shoegaze', 'Space Rock',
  'Trop Rock', 'World Music', 'Neoclassical', 'Audiobook', 'Audio Theatre', 'Neue Deutsche Welle', 'Podcast', 'Indie Rock', 'G-Funk', 'Dubstep',
  'Garage Rock', 'Psybient',
]

const v1Text = (b: Buffer, from: number, len: number) =>
  b.toString('latin1', from, from + len).replace(/\0.*$/s, '').trim()

/** An ID3v1 tag's fields, by Graffiti's keys. Empty fields are left out. */
export function readId3v1(b: Buffer): TagMap {
  if (b.length < 128 || b.toString('latin1', 0, 3) !== 'TAG') return {}
  const tags: TagMap = {}
  const set = (key: string, v: string) => { if (v) tags[key] = v }
  set('title', v1Text(b, 3, 30))
  set('artist', v1Text(b, 33, 30))
  set('album', v1Text(b, 63, 30))
  set('date', v1Text(b, 93, 4))
  // ID3v1.1: a zero byte, then the track number, in the last two bytes of the comment
  const v11 = b[125] === 0 && b[126] !== 0
  set('comment', v1Text(b, 97, v11 ? 28 : 30))
  if (v11) set('tracknumber', String(b[126]))
  const genre = ID3V1_GENRES[b[127]]
  if (genre) set('genre', genre)
  return tags
}

/** A field ID3v1 can't hold as it is: cut to 30 bytes, or with characters Latin-1 lacks. */
export interface Id3v1Loss { key: string; value: string; stored: string }

/** A loss in words: "ID3v1 holds title as "…"", or "ID3v1 can't hold tracknumber "A1"". */
export const id3v1LossText = (l: Id3v1Loss) =>
  l.stored ? `ID3v1 holds ${l.key} "${l.value}" as "${l.stored}"` : `ID3v1 can't hold ${l.key} "${l.value}"`

const first = (v: TagMap[string] | undefined) => (Array.isArray(v) ? v[0] : v) ?? ''
const latin1 = (s: string) => s.replace(/[^\x00-\xff]/g, '?')

/** An ID3v1.1 tag holding these tags (Graffiti's keys), and what it could not hold in full. */
export function buildId3v1(tags: TagMap): { bytes: Buffer; losses: Id3v1Loss[] } {
  const b = Buffer.alloc(128)
  b.write('TAG', 0, 'latin1')
  const losses: Id3v1Loss[] = []
  const put = (key: string, value: string, at: number, len: number) => {
    const stored = latin1(value).slice(0, len)
    b.write(stored, at, len, 'latin1')
    if (stored !== value) losses.push({ key, value, stored })
  }
  // A field with several values: ID3v1 holds the first
  for (const key of ['title', 'artist', 'album', 'date', 'comment', 'tracknumber', 'genre']) {
    const v = tags[key]
    if (Array.isArray(v) && v.length > 1) losses.push({ key, value: v.join('; '), stored: v[0] })
  }
  put('title', first(tags.title), 3, 30)
  put('artist', first(tags.artist), 33, 30)
  put('album', first(tags.album), 63, 30)
  const year = first(tags.date).match(/^\d{4}/)?.[0] ?? ''
  b.write(year, 93, 4, 'latin1')
  if (first(tags.date) && first(tags.date) !== year) losses.push({ key: 'date', value: first(tags.date), stored: year })
  put('comment', first(tags.comment), 97, 28)
  const trackText = first(tags.tracknumber).split('/')[0].trim()
  const track = /^\d+$/.test(trackText) ? Number(trackText) : NaN
  if (Number.isInteger(track) && track > 0 && track < 256) b[126] = track
  else if (trackText) losses.push({ key: 'tracknumber', value: first(tags.tracknumber), stored: '' })
  const genre = first(tags.genre)
  // A genre given by its ID3v1 number, as ID3v2 allows: "(17)" or "17"
  const ref = genre.trim().match(/^\((\d+)\)$|^(\d+)$/)
  const refIdx = ref ? Number(ref[1] ?? ref[2]) : -1
  const idx = refIdx >= 0 && refIdx < ID3V1_GENRES.length ? refIdx : ID3V1_GENRES.findIndex(g => g.toLowerCase() === genre.toLowerCase())
  b[127] = idx >= 0 ? idx : 255
  if (genre && idx < 0) losses.push({ key: 'genre', value: genre, stored: '' })
  return { bytes: b, losses }
}

/** Where each ID3v1 field is in the 128 bytes. */
const V1_FIELDS: Record<string, [number, number]> = {
  title: [3, 33], artist: [33, 63], album: [63, 93], date: [93, 97], genre: [127, 128],
}

/**
 * An existing ID3v1 tag with only these fields (Graffiti's keys) set from
 * tags: every other byte stays as it is, so text in a code page other than
 * Latin-1 (cp1251...) is never re-encoded. Keys with no ID3v1 field are
 * ignored. losses: what the fields written could not hold in full.
 */
export function patchId3v1(old: Buffer, tags: TagMap, keys: Iterable<string>): { bytes: Buffer; losses: Id3v1Loss[] } {
  const b = Buffer.from(old.subarray(0, 128))
  const fresh = buildId3v1(tags)
  const wanted = new Set(keys)
  const v11 = b[125] === 0 && b[126] !== 0
  const losses = fresh.losses.filter(l => wanted.has(l.key))
  for (const [key, [from, to]] of Object.entries(V1_FIELDS)) if (wanted.has(key)) fresh.bytes.copy(b, from, from, to)
  if (wanted.has('comment')) {
    fresh.bytes.copy(b, 97, 97, 125)
    // A 30-byte comment (ID3v1.0) ran into the track bytes: they go with it
    if (!v11) { b[125] = 0; b[126] = 0 }
  }
  if (wanted.has('tracknumber')) {
    // The track number goes in the last two comment bytes (ID3v1.1). In an
    // ID3v1.0 tag whose comment uses them, it would cut the comment: the
    // track is then left to ID3v2, and said so
    if (v11 || wanted.has('comment') || (b[125] === 0 && b[126] === 0)) {
      b[125] = 0
      b[126] = fresh.bytes[126]
    } else if ((fresh.bytes[126] !== 0 || first(tags.tracknumber)) && !losses.some(l => l.key === 'tracknumber')) {
      losses.push({ key: 'tracknumber', value: first(tags.tracknumber), stored: '' })
    }
  }
  return { bytes: b, losses }
}

// --- APEv2 -------------------------------------------------------------------

export interface ApeItem { key: string; values: string[]; data?: Buffer }

/**
 * The items of an APEv2 block (header optional, footer required), and what
 * is wrong with it: the items must fill the space between header and footer
 * exactly, in the number the footer gives, and header and footer must agree.
 * hasHeader: the footer's flag, when the caller has read it.
 */
export function parseApe(block: Buffer, hasHeader?: boolean): { items: ApeItem[]; problem?: string } {
  const items: ApeItem[] = []
  if (block.length < 32) return { items, problem: 'it is too short' }
  const footer = block.subarray(block.length - 32)
  if (footer.toString('latin1', 0, 8) !== 'APETAGEX') return { items, problem: 'no footer' }
  const version = footer.readUInt32LE(8)
  const size = footer.readUInt32LE(12)
  const count = footer.readUInt32LE(16)
  const flags = footer.readUInt32LE(20)
  if (version !== 1000 && version !== 2000) return { items, problem: `unknown version ${version}` }
  const header = hasHeader ?? (flags & 0x80000000) !== 0
  if (block.length !== size + (header ? 32 : 0)) return { items, problem: 'its size does not match' }
  let pos = 0
  if (header) {
    if (block.toString('latin1', 0, 8) !== 'APETAGEX') return { items, problem: 'the header is missing' }
    if (block.readUInt32LE(8) !== version || block.readUInt32LE(12) !== size || block.readUInt32LE(16) !== count) {
      return { items, problem: 'the header and footer disagree' }
    }
    pos = 32
  }
  const end = block.length - 32
  for (let i = 0; i < count; i++) {
    if (pos + 8 > end) return { items, problem: `item ${i + 1} of ${count} is missing` }
    const len = block.readUInt32LE(pos)
    const itemFlags = block.readUInt32LE(pos + 4)
    const keyEnd = block.indexOf(0, pos + 8)
    if (keyEnd < 0 || keyEnd >= end || keyEnd - (pos + 8) < 2 || keyEnd + 1 + len > end) return { items, problem: `item ${i + 1} runs past the tag` }
    const key = block.toString('latin1', pos + 8, keyEnd)
    if (!/^[\x20-\x7e]+$/.test(key)) return { items, problem: `item ${i + 1} has a bad name` }
    const value = block.subarray(keyEnd + 1, keyEnd + 1 + len)
    const kind = (itemFlags >> 1) & 3
    if (kind === 0) {
      const text = value.toString('utf8')
      if (!Buffer.from(text, 'utf8').equals(value)) return { items, problem: `item ${key} is not UTF-8 text` }
      items.push({ key, values: text.split('\0') })
    } else {
      // Binary data, or an external locator: kept as data
      items.push({ key, values: [], data: Buffer.from(value) })
    }
    pos = keyEnd + 1 + len
  }
  if (pos !== end) return { items, problem: `the item count (${count}) does not match the items` }
  return { items }
}

// Picard's APEv2 names that differ from its Vorbis names
const APE_NAMES: Record<string, string> = {
  'album artist': 'ALBUMARTIST',
  'original artist': 'ORIGINALARTIST',
  'weblink': 'WEBSITE',
  'mixartist': 'REMIXER',
  'musicbrainz_albumstatus': 'RELEASESTATUS',
  'musicbrainz_albumtype': 'RELEASETYPE',
}

// Picture types of APE cover items ("Cover Art (Front)")
const APE_COVERS: Record<string, number> = {
  'cover art (other)': 0, 'cover art (icon)': 1, 'cover art (other icon)': 2, 'cover art (front)': 3, 'cover art (back)': 4,
  'cover art (leaflet)': 5, 'cover art (media)': 6, 'cover art (lead artist)': 7, 'cover art (artist)': 8, 'cover art (conductor)': 9,
  'cover art (band)': 10, 'cover art (composer)': 11, 'cover art (lyricist)': 12, 'cover art (recording location)': 13,
  'cover art (during recording)': 14, 'cover art (during performance)': 15, 'cover art (video capture)': 16,
  'cover art (illustration)': 18, 'cover art (band logotype)': 19, 'cover art (publisher logotype)': 20,
}

const sniffMime = (d: Buffer) =>
  d[0] === 0x89 && d.toString('latin1', 1, 4) === 'PNG' ? 'image/png' : d[0] === 0xff && d[1] === 0xd8 ? 'image/jpeg' : normaliseMime('')

/**
 * An APEv2 tag's items by Graffiti's keys, as Picard names them (its Vorbis
 * names, apart from a few), and its pictures. Binary items that are not
 * pictures are listed in `unread`.
 */
export function apeToTags(items: ApeItem[], keys: VorbisKeyTable): { tags: TagMap; pictures: PictureImage[]; unread: string[] } {
  const raw: TagMap = {}
  const direct: TagMap = {}
  const pictures: PictureImage[] = []
  const unread: string[] = []
  const add = (map: TagMap, k: string, vals: string[]) => {
    const all = [...(map[k] === undefined ? [] : Array.isArray(map[k]) ? map[k] as string[] : [map[k] as string]), ...vals]
    map[k] = all.length === 1 ? all[0] : all
  }
  for (const item of items) {
    const lower = item.key.toLowerCase()
    if (item.data) {
      const type = APE_COVERS[lower]
      if (type === undefined) { unread.push(item.key); continue }
      // The value is a file name, a NUL, then the image
      const nul = item.data.indexOf(0)
      const data = item.data.subarray(nul + 1)
      pictures.push({ data: Buffer.from(data), mimeType: sniffMime(data), pictureType: type })
      continue
    }
    const vals = item.values.filter(v => v !== '')
    if (!vals.length) continue
    if (lower === 'year') { add(direct, 'date', vals); continue }
    if (lower === 'track' || lower === 'disc') {
      const [n, total] = vals[0].split('/').map(s => s.trim())
      const [numKey, totalKey] = lower === 'track' ? ['tracknumber', 'tracktotal'] : ['discnumber', 'disctotal']
      if (n) direct[numKey] = n
      if (total) direct[totalKey] = total
      continue
    }
    add(raw, (APE_NAMES[lower] ?? item.key).toLowerCase(), vals)
  }
  return { tags: { ...fromVorbis(raw, keys), ...direct }, pictures, unread }
}

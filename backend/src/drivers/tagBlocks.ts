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
    const read = async (at: number, n: number) => {
      const b = Buffer.alloc(Math.max(0, Math.min(n, size - at)))
      if (b.length) await handle.read(b, 0, b.length, at)
      return b
    }
    const blocks: TagBlock[] = []
    let pos = 0
    // Some taggers stack more than one ID3v2 tag
    for (let i = 0; i < 4; i++) {
      const head = await read(pos, 10)
      const n = id3v2Size(head)
      if (!n || pos + n > size) break
      blocks.push({ kind: 'id3v2', at: 'start', start: pos, end: pos + n, version: head[3] })
      pos += n
      // An MP3 has one tag of its own; what follows is audio
      if (container === 'mp3') break
    }
    const magic = MAGIC[container]
    if (magic && (await read(pos, 4)).toString('latin1') !== magic) return null
    const dataStart = pos

    const tailBlocks: TagBlock[] = []
    let end = size
    if (end - 128 >= dataStart && (await read(end - 128, 3)).toString('latin1') === 'TAG') {
      tailBlocks.unshift({ kind: 'id3v1', at: 'end', start: end - 128, end })
      end -= 128
    }
    if (end - 32 >= dataStart) {
      const footer = await read(end - 32, 32)
      if (footer.toString('latin1', 0, 8) === 'APETAGEX') {
        const tagSize = footer.readUInt32LE(12)
        const hasHeader = (footer.readUInt32LE(20) & 0x80000000) !== 0
        const start = end - tagSize - (hasHeader ? 32 : 0)
        if (tagSize >= 32 && start >= dataStart) {
          tailBlocks.unshift({ kind: 'apev2', at: 'end', start, end })
          end = start
        }
      }
    }
    return { container, size, blocks: [...blocks, ...tailBlocks] }
  } finally {
    await handle.close()
  }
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
  put('title', first(tags.title), 3, 30)
  put('artist', first(tags.artist), 33, 30)
  put('album', first(tags.album), 63, 30)
  const year = first(tags.date).match(/^\d{4}/)?.[0] ?? ''
  b.write(year, 93, 4, 'latin1')
  if (first(tags.date) && first(tags.date) !== year) losses.push({ key: 'date', value: first(tags.date), stored: year })
  put('comment', first(tags.comment), 97, 28)
  const track = Number(first(tags.tracknumber).split('/')[0])
  if (Number.isInteger(track) && track > 0 && track < 256) b[126] = track
  const genre = first(tags.genre)
  const idx = ID3V1_GENRES.findIndex(g => g.toLowerCase() === genre.toLowerCase())
  b[127] = idx >= 0 ? idx : 255
  if (genre && idx < 0) losses.push({ key: 'genre', value: genre, stored: '' })
  return { bytes: b, losses }
}

// --- APEv2 -------------------------------------------------------------------

export interface ApeItem { key: string; values: string[]; data?: Buffer }

/** The items of an APEv2 block (header optional, footer required). */
export function parseApe(block: Buffer): ApeItem[] {
  const footer = block.subarray(block.length - 32)
  if (footer.toString('latin1', 0, 8) !== 'APETAGEX') return []
  const count = footer.readUInt32LE(16)
  const hasHeader = block.toString('latin1', 0, 8) === 'APETAGEX'
  let pos = hasHeader ? 32 : 0
  const end = block.length - 32
  const items: ApeItem[] = []
  for (let i = 0; i < count && pos + 8 < end; i++) {
    const len = block.readUInt32LE(pos)
    const flags = block.readUInt32LE(pos + 4)
    const keyEnd = block.indexOf(0, pos + 8)
    if (keyEnd < 0 || keyEnd + 1 + len > end) break
    const key = block.toString('latin1', pos + 8, keyEnd)
    const value = block.subarray(keyEnd + 1, keyEnd + 1 + len)
    const kind = (flags >> 1) & 3
    if (kind === 1) items.push({ key, values: [], data: Buffer.from(value) })
    else items.push({ key, values: value.toString('utf8').split('\0') })
    pos = keyEnd + 1 + len
  }
  return items
}

// Picard's APEv2 names that differ from its Vorbis names
const APE_NAMES: Record<string, string> = {
  'album artist': 'ALBUMARTIST',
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

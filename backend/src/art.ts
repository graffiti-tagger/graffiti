import fs from 'fs/promises'
import path from 'path'
import os from 'os'
import { assertWritable, buildId3File, parseId3 } from './drivers/id3Tag.js'
import { replaceViaWorkFile } from './workFile.js'
import { uncancellable } from './cancel.js'
import { withPathLock } from './pathLock.js'
import { runTool, tagWriteTimeout } from './runTool.js'
import { errorDetails, log } from './eventLog.js'
import { TagDrivers, type CliBinaries, type PictureImage } from './drivers/index.js'
import { normaliseMime, parseFlacPicture } from './drivers/flacPicture.js'

export type ArtImage = PictureImage
/** The tools art reads and writes use: metaflac (FLAC), vorbiscomment (Ogg), AtomicParsley (M4A). */
export type ArtBins = CliBinaries & { metaflac: string }

export const PICTURE_TYPE_LABELS: Record<number, string> = {
  0: 'Other', 1: 'File icon', 2: 'Other file icon', 3: 'Front cover',
  4: 'Back cover', 5: 'Leaflet', 6: 'Media', 7: 'Lead artist',
  8: 'Artist', 9: 'Conductor', 10: 'Band', 11: 'Composer',
  12: 'Lyricist', 13: 'Recording location', 14: 'During recording',
  15: 'During performance', 16: 'Screen capture', 17: 'Bright fish',
  18: 'Illustration', 19: 'Band logo', 20: 'Publisher logo',
}

export function pictureTypeLabel(n: number): string {
  return PICTURE_TYPE_LABELS[n] ?? `Type ${n}`
}

function synchsafeToInt(buf: Buffer, offset: number): number {
  return ((buf[offset]   & 0x7f) << 21) |
         ((buf[offset+1] & 0x7f) << 14) |
         ((buf[offset+2] & 0x7f) <<  7) |
          (buf[offset+3] & 0x7f)
}

// --- FLAC binary parser ---

export async function extractAllFlacArt(filePath: string): Promise<ArtImage[]> {
  return (await readFlacPictures(filePath)).map(p => p.image)
}

// Each PICTURE block with its metadata block number (STREAMINFO is 0), as
// metaflac's --block-number counts them.
async function readFlacPictures(filePath: string): Promise<Array<{ blockNumber: number; image: ArtImage }>> {
  try {
    return await readFlacPicturesOrThrow(filePath)
  } catch (err) {
    // Callers treat [] as "no art"; say that it couldn't be read
    log.warn('art', `Could not read embedded art: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return []
  }
}

async function readFlacPicturesOrThrow(filePath: string): Promise<Array<{ blockNumber: number; image: ArtImage }>> {
  let handle: fs.FileHandle | null = null
  try {
    handle = await fs.open(filePath, 'r')
    const marker = Buffer.alloc(4)
    if ((await handle.read(marker, 0, 4, 0)).bytesRead < 4) return []
    if (marker.toString('ascii') !== 'fLaC') return []

    const results: Array<{ blockNumber: number; image: ArtImage }> = []
    let pos = 4
    let blockNumber = -1

    while (++blockNumber < 100) {
      const hdr = Buffer.alloc(4)
      const { bytesRead } = await handle.read(hdr, 0, 4, pos)
      if (bytesRead < 4) break

      const isLast = !!(hdr[0] & 0x80)
      const blockType = hdr[0] & 0x7f
      const blockLen = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]
      pos += 4

      if (blockType === 6 && blockLen > 24) {
        const body = Buffer.alloc(blockLen)
        const { bytesRead: n } = await handle.read(body, 0, blockLen, pos)
        if (n > 24) {
          const img = parseFlacPicture(body)
          if (img) results.push({ blockNumber, image: img })
        }
      }

      pos += blockLen
      if (isLast) break
    }

    return results
  } finally {
    await handle?.close()
  }
}

// --- MP3 (ID3v2) parser ---

export function parseApicFrame(frame: Buffer, v22: boolean): ArtImage | null {
  let i = 0
  const encoding = frame[i++]

  let mimeType: string
  if (v22) {
    mimeType = normaliseMime(frame.toString('ascii', i, i + 3))
    i += 3
  } else {
    const mimeEnd = frame.indexOf(0, i)
    if (mimeEnd === -1) return null
    mimeType = normaliseMime(frame.toString('ascii', i, mimeEnd))
    i = mimeEnd + 1
  }

  const pictureType = frame[i++]

  const descStart = i
  let descEnd: number
  if (encoding === 1 || encoding === 2) {
    while (i + 1 < frame.length && !(frame[i] === 0 && frame[i + 1] === 0)) i += 2
    descEnd = i
    i += 2
  } else {
    while (i < frame.length && frame[i] !== 0) i++
    descEnd = i
    i++
  }

  if (i >= frame.length) return null
  const description = id3Text(frame.subarray(descStart, descEnd), encoding)
  return { data: Buffer.from(frame.subarray(i)), mimeType, pictureType, description }
}

/** ID3v2 text in one of its encodings: 0 Latin-1, 1 UTF-16 with BOM, 2 UTF-16BE, 3 UTF-8. */
function id3Text(bytes: Buffer, encoding: number): string {
  if (encoding === 3) return bytes.toString('utf8')
  if (encoding === 1 || encoding === 2) {
    let b = Buffer.from(bytes)
    let bigEndian = encoding === 2
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) { bigEndian = true; b = b.subarray(2) }
    else if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) { bigEndian = false; b = b.subarray(2) }
    if (b.length % 2) b = b.subarray(0, b.length - 1)
    return (bigEndian ? Buffer.from(b).swap16() : b).toString('utf16le')
  }
  return bytes.toString('latin1')
}

export async function extractAllMp3Art(filePath: string): Promise<ArtImage[]> {
  try {
    return await readMp3ArtOrThrow(filePath)
  } catch (err) {
    // Callers treat [] as "no art"; say that it couldn't be read
    log.warn('art', `Could not read embedded art: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return []
  }
}

async function readMp3ArtOrThrow(filePath: string): Promise<ArtImage[]> {
  let handle: fs.FileHandle | null = null
  try {
    handle = await fs.open(filePath, 'r')
    const hdr = Buffer.alloc(10)
    if ((await handle.read(hdr, 0, 10, 0)).bytesRead < 10) return []
    if (hdr.toString('ascii', 0, 3) !== 'ID3') return []

    const major = hdr[3]
    const flags = hdr[5]
    const tagSize = synchsafeToInt(hdr, 6)

    const tag = Buffer.alloc(tagSize)
    await handle.read(tag, 0, tagSize, 10)

    let pos = 0
    if (flags & 0x40) {
      pos += major === 4 ? synchsafeToInt(tag, 0) : tag.readUInt32BE(0)
    }

    const idLen  = major === 2 ? 3 : 4
    const hdrLen = idLen + (major === 2 ? 3 : 4) + (major === 2 ? 0 : 2)
    const results: ArtImage[] = []

    while (pos + hdrLen <= tagSize) {
      const frameId = tag.toString('ascii', pos, pos + idLen)
      if (!frameId || frameId[0] === '\0') break

      const frameSize = major === 2
        ? (tag[pos + 3] << 16) | (tag[pos + 4] << 8) | tag[pos + 5]
        : major === 4
          ? synchsafeToInt(tag, pos + 4)
          : tag.readUInt32BE(pos + 4)

      pos += hdrLen

      if ((frameId === 'APIC' || frameId === 'PIC') && frameSize > 0) {
        const img = parseApicFrame(tag.subarray(pos, pos + frameSize), frameId === 'PIC')
        if (img) results.push(img)
      }

      pos += frameSize
    }

    return results
  } finally {
    await handle?.close()
  }
}

// --- Any format ---

/** A file's pictures could not be read, so whether it has art is unknown. */
export class UnreadableArtError extends Error {
  constructor(filePath: string, cause: Error) {
    super(`Could not read the pictures in ${path.basename(filePath)}, so it was left alone: ${cause.message}`)
  }
}

/** The picture types embedded in a file. Throws UnreadableArtError when they can't be read. */
export async function readEmbeddedPictureTypes(filePath: string, bins: CliBinaries = {}): Promise<number[]> {
  const ext = path.extname(filePath).toLowerCase()
  try {
    if (ext === '.flac') return (await readFlacPicturesOrThrow(filePath)).map(p => p.image.pictureType)
    if (ext === '.mp3') return (await readMp3ArtOrThrow(filePath)).map(a => a.pictureType)
    if (ext === '.ogg' || ext === '.m4a') return await new TagDrivers(bins).readPictureTypes(filePath)
    return []
  } catch (err) {
    throw new UnreadableArtError(filePath, err as Error)
  }
}

/**
 * Whether a file with these picture types already has the wanted one. A front
 * cover follows the rule health uses (hasFrontCover: 3 or 0). M4A's covr has
 * no types and reads as 3, so any covr satisfies 0 and 3 there.
 */
export function hasPictureOfType(types: number[], wanted: number, filePath: string): boolean {
  const front = wanted === 3 || (wanted === 0 && path.extname(filePath).toLowerCase() === '.m4a')
  return types.some(t => front ? t === 3 || t === 0 : t === wanted)
}

/**
 * Every picture embedded in a file, in file order, read once. [] for formats
 * without art. Throws UnreadableArtError when the pictures can't be read
 * (extractAllArt logs that and gives []).
 */
export async function readAllArt(filePath: string, bins: CliBinaries = {}): Promise<ArtImage[]> {
  const ext = path.extname(filePath).toLowerCase()
  try {
    if (ext === '.flac') return (await readFlacPicturesOrThrow(filePath)).map(p => p.image)
    if (ext === '.mp3') return await readMp3ArtOrThrow(filePath)
    if (ext === '.ogg' || ext === '.m4a') return await new TagDrivers(bins).readPictures(filePath)
    return []
  } catch (err) {
    throw new UnreadableArtError(filePath, err as Error)
  }
}

/** Every picture embedded in a file, in file order. [] for formats without art. */
export async function extractAllArt(filePath: string, bins: CliBinaries = {}): Promise<ArtImage[]> {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.flac') return extractAllFlacArt(filePath)
  if (ext === '.mp3') return extractAllMp3Art(filePath)
  if (ext !== '.ogg' && ext !== '.m4a') return []
  try {
    return await new TagDrivers(bins).readPictures(filePath)
  } catch (err) {
    log.warn('art', `Could not read embedded art: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return []
  }
}

// --- Folder images ---

export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'])

export interface FolderImage {
  filePath: string
  name: string
  mimeType: string
  /** Whether the name is one of the cover conventions (folderCoverRank). */
  cover: boolean
}

export function mimeFromExt(ext: string): string {
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.bmp') return 'image/bmp'
  return 'image/jpeg'
}

// The folder image names that mean "this album's front cover", best first.
// The one list of them: the art routes, health ("a folder image counts as
// front cover") and the Fix art step all use folderCoverRank. Names are
// compared without case, and any image extension (IMAGE_EXTS) counts.
const FOLDER_COVER_NAMES: RegExp[] = [
  /^cover$/,
  /^folder$/,
  /^front$/,
  // cover-front, cover_front, front cover...
  /^(cover[\s._-]*front|front[\s._-]*cover)$/,
  /^album$/,
  // <album name>: rank 5, see below
  // Windows Media Player: AlbumArt_{GUID}_Large, AlbumArt_{GUID}_Small, AlbumArtSmall
  /^albumart(?!.*small)/,
  /^albumart.*small/,
]
const ALBUM_NAME_RANK = 5

/** Letters and digits only, in lower case: file names can't hold every character a tag can. */
const looseName = (s: string) => s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/**
 * Where a folder image's name comes in the cover conventions (lower is
 * better), or null when it is not a cover name. albumName: the album's
 * title, so an image named after the album counts too.
 */
export function folderCoverRank(fileName: string, albumName?: string | null): number | null {
  const ext = path.extname(fileName).toLowerCase()
  if (!IMAGE_EXTS.has(ext)) return null
  const stem = path.basename(fileName, path.extname(fileName)).toLowerCase().trim()
  const i = FOLDER_COVER_NAMES.findIndex(re => re.test(stem))
  if (i !== -1) return i < ALBUM_NAME_RANK ? i : i + 1
  if (albumName && looseName(albumName) !== '' && looseName(stem) === looseName(albumName)) return ALBUM_NAME_RANK
  return null
}

/** The image files in a folder, by name. albumName lets an image named after the album count as a cover. */
export async function listFolderImages(dirPath: string, albumName?: string | null): Promise<FolderImage[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    return entries
      .filter(e => e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase()))
      .map(e => ({
        filePath: path.join(dirPath, e.name),
        name: e.name,
        mimeType: mimeFromExt(path.extname(e.name).toLowerCase()),
        cover: folderCoverRank(e.name, albumName) !== null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

// Subfolders that hold an album's other art (booklet scans and the like).
// Their images are listed with the album's, but never count as its cover.
// Names are compared without case.
export const ART_SUBFOLDER_NAMES = ['scans', 'scan', 'artwork', 'art', 'covers', 'cover', 'images', 'booklet']

/** A disc folder of a multi-disc album: cd, disc or disk and a number (CD1, Disc 2, disk_03). */
export function isDiscFolderName(name: string): boolean {
  return /^(cd|disc|disk)[\s._-]*\d+(?!\d)/i.test(name)
}

/** The art subfolders (ART_SUBFOLDER_NAMES) directly in a folder, by name. */
export async function listArtSubfolders(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    return entries
      .filter(e => e.isDirectory() && ART_SUBFOLDER_NAMES.includes(e.name.toLowerCase()))
      .map(e => path.join(dirPath, e.name))
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

/** The folder's cover image: the best match of the conventions (folderCoverRank), or null. */
export async function findFolderCover(dirPath: string, albumName?: string | null): Promise<{ filePath: string; mimeType: string } | null> {
  let best: { filePath: string; mimeType: string; rank: number } | null = null
  for (const image of await listFolderImages(dirPath, albumName)) {
    const rank = folderCoverRank(image.name, albumName)
    if (rank !== null && (!best || rank < best.rank)) best = { filePath: image.filePath, mimeType: image.mimeType, rank }
  }
  return best && { filePath: best.filePath, mimeType: best.mimeType }
}

// --- Write operations ---

// Art writes take the file's lock, as tag writes do (see pathLock.ts), and
// a job cancel doesn't stop one part way (see cancel.ts)

export function removeEmbeddedArt(filePath: string, bins: ArtBins): Promise<void> {
  return uncancellable(() => withPathLock(filePath, () => removeArt(filePath, bins)))
}

async function removeArt(filePath: string, bins: ArtBins): Promise<void> {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.flac') {
    await replaceViaWorkFile(filePath, async work => {
      await fs.copyFile(filePath, work)
      // --dont-use-padding rewrites the whole file
      await runTool(bins.metaflac, ['--remove', '--block-type=PICTURE', '--dont-use-padding', work], { timeoutMs: await tagWriteTimeout([work]), file: filePath })
    })
  } else if (ext === '.mp3') {
    // Only the APIC frames go; every other frame keeps its bytes
    const original = await fs.readFile(filePath)
    const tag = parseId3(original)
    // A tag that can't be read in full may hold art that can't be seen
    assertWritable(tag, filePath)
    if (!tag.frames.some(f => f.id === 'APIC')) return
    tag.frames = tag.frames.filter(f => f.id !== 'APIC')
    const updated = buildId3File(original, tag)
    await replaceViaWorkFile(filePath, work => fs.writeFile(work, updated))
  } else if (ext === '.ogg' || ext === '.m4a') {
    await new TagDrivers(bins).removePictures(filePath)
  } else {
    throw new Error(`Removing embedded art not supported for ${ext} files`)
  }
}

/**
 * Embeds a picture, replacing pictures of the same type. onlyMissing: only if
 * the file has none of that type; the check runs under the file's lock, with
 * the write, so two at once can't both write. A file whose pictures can't be
 * read is never treated as missing: UnreadableArtError.
 */
export function addEmbeddedArt(
  filePath: string,
  imageData: Buffer,
  mimeType: string,
  pictureType: number,
  bins: ArtBins,
  opts: { onlyMissing?: boolean } = {},
): Promise<'added' | 'skipped'> {
  return uncancellable(() => withPathLock(filePath, async () => {
    if (opts.onlyMissing && hasPictureOfType(await readEmbeddedPictureTypes(filePath, bins), pictureType, filePath)) return 'skipped'
    await addArt(filePath, imageData, mimeType, pictureType, bins)
    return 'added'
  }))
}

async function addArt(
  filePath: string,
  imageData: Buffer,
  mimeType: string,
  pictureType: number,
  bins: ArtBins
): Promise<void> {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.flac') {
    await setFlacPicture(filePath, imageData, mimeType, pictureType, bins)
  } else if (ext === '.mp3') {
    await addMp3ApicFrame(filePath, imageData, mimeType, pictureType)
  } else if (ext === '.ogg' || ext === '.m4a') {
    await new TagDrivers(bins).setPicture(filePath, { data: imageData, mimeType: normaliseMime(mimeType), pictureType })
  } else {
    throw new Error(`Adding embedded art not supported for ${ext} files`)
  }
}

// Replace the FLAC's pictures of one type, keeping the others untouched
// (description, MIME type and dimensions included): remove only the replaced
// blocks by number, then import the new picture. That takes two metaflac runs,
// so both work on a copy that is renamed over the original only when complete:
// a failure can't leave the file without art.
async function setFlacPicture(
  filePath: string,
  imageData: Buffer,
  mimeType: string,
  pictureType: number,
  bins: { metaflac: string }
): Promise<void> {
  const replaced = (await readFlacPictures(filePath))
    .filter(p => p.image.pictureType === pictureType)
    .map(p => p.blockNumber)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-art-'))
  try {
    const file = path.join(tmpDir, mimeType === 'image/png' ? 'new.png' : 'new.jpg')
    await fs.writeFile(file, imageData)
    await replaceViaWorkFile(filePath, async work => {
      await fs.copyFile(filePath, work)
      const timeoutMs = await tagWriteTimeout([work])
      if (replaced.length) {
        await runTool(bins.metaflac, ['--remove', `--block-number=${replaced.join(',')}`, work], { timeoutMs, file: filePath })
      }
      // SPEC is TYPE|MIME|DESCRIPTION|DIMENSIONS|FILE; empty fields are detected.
      await runTool(bins.metaflac, [`--import-picture-from=${pictureType}|${mimeType}|||${file}`, work], { timeoutMs, file: filePath })
    })
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

// Write an APIC frame into the MP3's ID3v2 tag, replacing pictures of the
// same type. Every other frame keeps its bytes (see id3Tag.ts).
async function addMp3ApicFrame(
  filePath: string,
  imageData: Buffer,
  mimeType: string,
  pictureType: number
): Promise<void> {
  const original = await fs.readFile(filePath)
  if (original.length < 10 || original.toString('ascii', 0, 3) !== 'ID3') {
    throw new Error('No ID3v2 tag found in MP3 — cannot embed art')
  }
  const tag = parseId3(original)
  assertWritable(tag, filePath)
  const apicBody = Buffer.concat([
    Buffer.from([0x00]),                      // encoding: ISO-8859-1
    Buffer.from(mimeType + '\0', 'latin1'),
    Buffer.from([pictureType]),
    Buffer.from('\0', 'latin1'),              // empty description
    imageData,
  ])
  tag.frames = [
    ...tag.frames.filter(f => !(f.id === 'APIC' && f.body && parseApicFrame(f.body, false)?.pictureType === pictureType)),
    { id: 'APIC', flags: Buffer.alloc(2), stored: apicBody, body: apicBody },
  ]
  const updated = buildId3File(original, tag)
  await replaceViaWorkFile(filePath, work => fs.writeFile(work, updated))
}

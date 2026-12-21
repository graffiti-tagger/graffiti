// The FLAC PICTURE block: FLAC files hold it as a metadata block, Ogg files
// in base64 in a METADATA_BLOCK_PICTURE comment.
import type { PictureImage } from './ITagDriver.js'

export function normaliseMime(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower === 'image/jpg' || lower === 'jpg' || lower === 'jpeg') return 'image/jpeg'
  if (lower === 'png') return 'image/png'
  if (lower === 'webp') return 'image/webp'
  return lower || 'image/jpeg'
}

/** The picture in a PICTURE block, or null when the block is cut short. */
export function parseFlacPicture(body: Buffer): PictureImage | null {
  try {
    let i = 0
    const pictureType = body.readUInt32BE(i); i += 4
    const mimeLen = body.readUInt32BE(i); i += 4
    const mimeType = normaliseMime(body.toString('ascii', i, i + mimeLen)); i += mimeLen
    const descLen = body.readUInt32BE(i); i += 4
    i += descLen
    i += 16 // width, height, depth, colorCount
    const dataLen = body.readUInt32BE(i); i += 4
    if (i + dataLen > body.length) return null
    return { data: Buffer.from(body.subarray(i, i + dataLen)), mimeType, pictureType }
  } catch {
    return null
  }
}

/** A PICTURE block, with the image's description (UTF-8) if it has one; width, height and depth 0 (unknown), as the format allows. */
export function buildFlacPicture(image: PictureImage): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const mime = Buffer.from(image.mimeType, 'ascii')
  const desc = Buffer.from(image.description ?? '', 'utf8')
  return Buffer.concat([
    u32(image.pictureType), u32(mime.length), mime, u32(desc.length), desc,
    u32(0), u32(0), u32(0), u32(0),
    u32(image.data.length), image.data,
  ])
}

/** A PICTURE block with its description; null when it can't be read. */
export function parseFlacPictureFull(body: Buffer): PictureImage | null {
  try {
    let i = 0
    const pictureType = body.readUInt32BE(i); i += 4
    const mimeLen = body.readUInt32BE(i); i += 4
    const mimeType = normaliseMime(body.toString('ascii', i, i + mimeLen)); i += mimeLen
    const descLen = body.readUInt32BE(i); i += 4
    const description = body.toString('utf8', i, i + descLen); i += descLen
    i += 16
    const dataLen = body.readUInt32BE(i); i += 4
    if (i + dataLen > body.length) return null
    return { data: Buffer.from(body.subarray(i, i + dataLen)), mimeType, pictureType, description }
  } catch {
    return null
  }
}

// An image's format and pixel size, read from its header (no decoding).
// JPEG, PNG, GIF, BMP and WebP: the formats art is kept in (art.ts IMAGE_EXTS).

export interface ImageInfo {
  mimeType: string
  width: number
  height: number
}

/** The format and pixel size of an image, or null when it is not one of the formats or is cut short. */
export function imageInfo(buf: Buffer): ImageInfo | null {
  try {
    return png(buf) ?? jpeg(buf) ?? gif(buf) ?? bmp(buf) ?? webp(buf)
  } catch {
    // A read past the end: cut short
    return null
  }
}

const info = (mimeType: string, width: number, height: number): ImageInfo | null =>
  width > 0 && height > 0 ? { mimeType, width, height } : null

function png(b: Buffer): ImageInfo | null {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.toString('ascii', 12, 16) !== 'IHDR') return null
  return info('image/png', b.readUInt32BE(16), b.readUInt32BE(20))
}

function jpeg(b: Buffer): ImageInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]
    // Fill bytes, and markers without a length
    if (marker === 0xff) { i++; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    const len = b.readUInt16BE(i + 2)
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return info('image/jpeg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5))
    }
    if (marker === 0xda || marker === 0xd9) return null
    i += 2 + len
  }
  return null
}

function gif(b: Buffer): ImageInfo | null {
  if (b.length < 10 || (b.toString('ascii', 0, 6) !== 'GIF87a' && b.toString('ascii', 0, 6) !== 'GIF89a')) return null
  return info('image/gif', b.readUInt16LE(6), b.readUInt16LE(8))
}

function bmp(b: Buffer): ImageInfo | null {
  if (b.length < 26 || b.toString('ascii', 0, 2) !== 'BM') return null
  // BITMAPCOREHEADER (12 bytes) has 16-bit sizes; the others 32-bit, height negative when top-down
  if (b.readUInt32LE(14) === 12) return info('image/bmp', b.readUInt16LE(18), b.readUInt16LE(20))
  return info('image/bmp', Math.abs(b.readInt32LE(18)), Math.abs(b.readInt32LE(22)))
}

function webp(b: Buffer): ImageInfo | null {
  if (b.length < 16 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') return null
  const chunk = b.toString('ascii', 12, 16)
  const d = 20
  if (chunk === 'VP8X') return info('image/webp', b.readUIntLE(d + 4, 3) + 1, b.readUIntLE(d + 7, 3) + 1)
  if (chunk === 'VP8 ') {
    if (b[d + 3] !== 0x9d || b[d + 4] !== 0x01 || b[d + 5] !== 0x2a) return null
    return info('image/webp', b.readUInt16LE(d + 6) & 0x3fff, b.readUInt16LE(d + 8) & 0x3fff)
  }
  if (chunk === 'VP8L') {
    if (b[d] !== 0x2f) return null
    const bits = b.readUInt32LE(d + 1)
    return info('image/webp', (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
  }
  return null
}

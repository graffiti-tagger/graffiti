// Tag blocks for the tag format tests: ID3v2 tags and APEv2 blocks built
// byte by byte. Shared by test files; not a test file itself.
import { buildId3File, type Id3Tag } from '../drivers/id3Tag.js'

/** An APEv2 block (header and footer) with these text items. */
export function apeBlock(items: Array<[string, string]>): Buffer {
  const body = Buffer.concat(items.map(([k, v]) => {
    const value = Buffer.from(v, 'utf8')
    const head = Buffer.alloc(8)
    head.writeUInt32LE(value.length, 0)
    return Buffer.concat([head, Buffer.from(`${k}\0`, 'latin1'), value])
  }))
  const frame = (isHeader: boolean) => {
    const b = Buffer.alloc(32)
    b.write('APETAGEX', 0, 'latin1')
    b.writeUInt32LE(2000, 8)
    b.writeUInt32LE(body.length + 32, 12)
    b.writeUInt32LE(items.length, 16)
    b.writeUInt32LE((0x80000000 | (isHeader ? 0x20000000 : 0)) >>> 0, 20)
    return b
  }
  return Buffer.concat([frame(true), body, frame(false)])
}

export const id3Tag = (version: 3 | 4, frames: Id3Tag['frames']): Buffer =>
  buildId3File(Buffer.alloc(0), { version, frames, size: 0 })


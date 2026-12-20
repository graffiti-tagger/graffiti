// The length of MP3, Ogg and M4A files, read from their headers (FLAC's comes
// from metaflac). Each returns seconds, or null when the file can't be read
// or holds no length.
import fs from 'fs/promises'

async function withFile<T>(filePath: string, read: (handle: fs.FileHandle, size: number) => Promise<T | null>): Promise<T | null> {
  let handle: fs.FileHandle | null = null
  try {
    handle = await fs.open(filePath, 'r')
    const { size } = await handle.stat()
    return await read(handle, size)
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

async function readAt(handle: fs.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(Math.max(0, length))
  const { bytesRead } = await handle.read(buf, 0, buf.length, position)
  return buf.subarray(0, bytesRead)
}

// --- MP3 ---------------------------------------------------------------------

// kbit/s by [MPEG-1 or 2/2.5][layer 1..3][index]
const BITRATES: Record<string, number[]> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
}
const SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }

export interface MpegFrame { mpeg1: boolean; layer: number; bitrate: number; sampleRate: number; mono: boolean; length: number; samples: number }

export function parseFrameHeader(buf: Buffer, i: number): MpegFrame | null {
  if (i + 4 > buf.length || buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) return null
  const version = (buf[i + 1] >> 3) & 3
  const layer = 4 - ((buf[i + 1] >> 1) & 3)
  const bitrateIndex = buf[i + 2] >> 4
  const rateIndex = (buf[i + 2] >> 2) & 3
  if (version === 1 || layer === 4 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null
  const mpeg1 = version === 3
  const bitrate = BITRATES[`${mpeg1 ? 1 : 2}-${layer}`][bitrateIndex] * 1000
  const sampleRate = SAMPLE_RATES[version][rateIndex]
  const padding = (buf[i + 2] >> 1) & 1
  const samples = layer === 1 ? 384 : layer === 2 || mpeg1 ? 1152 : 576
  const length = layer === 1
    ? (Math.floor(12 * bitrate / sampleRate) + padding) * 4
    : Math.floor(samples / 8 * bitrate / sampleRate) + padding
  return { mpeg1, layer, bitrate, sampleRate, mono: buf[i + 3] >> 6 === 3, length, samples }
}

export function mp3Seconds(filePath: string): Promise<number | null> {
  return withFile(filePath, async (handle, size) => {
    let start = 0
    const head = await readAt(handle, 0, 10)
    if (head.length === 10 && head.toString('latin1', 0, 3) === 'ID3') {
      const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f)
      start = 10 + tagSize + (head[5] & 0x10 ? 10 : 0)
    }
    const buf = await readAt(handle, start, 128 * 1024)
    for (let i = 0; i + 4 <= buf.length; i++) {
      const frame = parseFrameHeader(buf, i)
      if (!frame) continue
      // A real frame is followed by another (unless the buffer ends first)
      if (i + frame.length + 4 <= buf.length && !parseFrameHeader(buf, i + frame.length)) continue
      // Xing / Info header: the frame count
      const side = frame.mpeg1 ? (frame.mono ? 17 : 32) : (frame.mono ? 9 : 17)
      const x = i + 4 + side
      const tag = buf.toString('latin1', x, x + 4)
      if ((tag === 'Xing' || tag === 'Info') && x + 12 <= buf.length && buf.readUInt32BE(x + 4) & 1) {
        return buf.readUInt32BE(x + 8) * frame.samples / frame.sampleRate
      }
      // VBRI header (Fraunhofer)
      const v = i + 4 + 32
      if (buf.toString('latin1', v, v + 4) === 'VBRI' && v + 18 <= buf.length) {
        return buf.readUInt32BE(v + 14) * frame.samples / frame.sampleRate
      }
      // Constant bitrate: the audio's size
      let end = size
      const tail = await readAt(handle, size - 128, 3)
      if (tail.toString('latin1') === 'TAG') end -= 128
      return Math.max(0, end - start - i) * 8 / frame.bitrate
    }
    return null
  })
}

// --- Ogg (Vorbis, Opus) -------------------------------------------------------

export function oggSeconds(filePath: string): Promise<number | null> {
  return withFile(filePath, async (handle, size) => {
    const head = await readAt(handle, 0, 4096)
    if (head.toString('latin1', 0, 4) !== 'OggS') return null
    const segments = head[26]
    const packet = 27 + segments
    let rate: number
    let preSkip = 0
    if (head.toString('latin1', packet, packet + 7) === '\x01vorbis') {
      rate = head.readUInt32LE(packet + 12)
    } else if (head.toString('latin1', packet, packet + 8) === 'OpusHead') {
      rate = 48000
      preSkip = head.readUInt16LE(packet + 10)
    } else {
      return null
    }
    const serial = head.readUInt32LE(14)
    // The last page of the stream holds the total in samples (granule position)
    const tailStart = Math.max(0, size - 65536)
    const tail = await readAt(handle, tailStart, size - tailStart)
    for (let i = tail.lastIndexOf('OggS'); i >= 0; i = i > 0 ? tail.lastIndexOf('OggS', i - 1) : -1) {
      if (i + 27 > tail.length || tail.readUInt32LE(i + 14) !== serial) continue
      const granule = tail.readBigInt64LE(i + 6)
      if (granule < 0n) continue
      return Math.max(0, Number(granule) - preSkip) / rate
    }
    return null
  })
}

// --- M4A -----------------------------------------------------------------------

export function mp4Seconds(filePath: string): Promise<number | null> {
  return withFile(filePath, async (handle, size) => {
    // Boxes in [start, end): find `type`, return where its contents start and end
    const find = async (type: string, start: number, end: number): Promise<[number, number] | null> => {
      let pos = start
      while (pos + 8 <= end) {
        const hdr = await readAt(handle, pos, 16)
        if (hdr.length < 8) return null
        let boxSize = hdr.readUInt32BE(0)
        let headerSize = 8
        if (boxSize === 1) {
          if (hdr.length < 16) return null
          boxSize = Number(hdr.readBigUInt64BE(8))
          headerSize = 16
        } else if (boxSize === 0) {
          boxSize = end - pos
        }
        if (boxSize < headerSize) return null
        if (hdr.toString('latin1', 4, 8) === type) return [pos + headerSize, Math.min(end, pos + boxSize)]
        pos += boxSize
      }
      return null
    }
    const moov = await find('moov', 0, size)
    const mvhd = moov && await find('mvhd', moov[0], moov[1])
    if (!mvhd) return null
    const body = await readAt(handle, mvhd[0], 32)
    const v1 = body[0] === 1
    const timescale = v1 ? body.readUInt32BE(20) : body.readUInt32BE(12)
    const duration = v1 ? Number(body.readBigUInt64BE(24)) : body.readUInt32BE(16)
    return timescale > 0 ? duration / timescale : null
  })
}

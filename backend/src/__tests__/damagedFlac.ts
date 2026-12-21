// Damaged FLAC files for the decode advice and repair tests: one good file
// (tags, a picture, a seek table, padding), then copies with junk around
// the stream, damaged metadata, a cut, a flipped bit or a bad MD5; and copies
// with tag blocks of other formats (ID3v2, APEv2, ID3v1), which are tag
// data, not junk, alone or with real junk beside them.
// Shared by test files; not a test file itself.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin } from './helpers.js'

export interface DamagedFlac {
  dir: string
  good: string
  junkBefore: string; id3v2: string; junkAfter: string; id3v1: string
  /** Zeros after the audio (the only bytes a repair removes there); and zeros, then tag blocks. */
  zerosAfter: string; zerosAndTags: string
  badComment: string; badBlockLength: string
  truncated: string; bitFlip: string
  noMd5: string; badMd5: string
  /** Tag blocks of other formats: only tags; tags with junk; a cut file with a tag. */
  apev2: string; junkAndTags: string; id3v2Junk: string; id3v2Stacked: string; truncatedId3v1: string
  /** The exact bytes of those tag blocks, as written. */
  tags: { id3v2: Buffer; apev2: Buffer; id3v1: Buffer }
}

/** An APEv2 tag with a header and a footer, holding these text items. */
export function apeTag(items: Record<string, string>): Buffer {
  const body = Buffer.concat(Object.entries(items).map(([k, v]) => {
    const value = Buffer.from(v, 'utf8')
    const head = Buffer.alloc(8); head.writeUInt32LE(value.length, 0)
    return Buffer.concat([head, Buffer.from(`${k}\0`, 'latin1'), value])
  }))
  const frame = (isHeader: boolean) => {
    const b = Buffer.alloc(32)
    b.write('APETAGEX', 0, 'latin1')
    b.writeUInt32LE(2000, 8)
    b.writeUInt32LE(body.length + 32, 12)
    b.writeUInt32LE(Object.keys(items).length, 16)
    b.writeUInt32LE((0x80000000 | (isHeader ? 0x20000000 : 0)) >>> 0, 20)
    return b
  }
  return Buffer.concat([frame(true), body, frame(false)])
}

/** Offsets of each metadata block's header in a FLAC file with no ID3v2 tag. */
export function blockOffsets(buf: Buffer): Array<{ at: number; type: number; length: number }> {
  const out = []
  let p = 4
  for (;;) {
    const type = buf[p] & 0x7f
    const length = buf.readUIntBE(p + 1, 3)
    out.push({ at: p, type, length })
    if (buf[p] & 0x80) break
    p += 4 + length
  }
  return out
}

/** The offset of a frame header at about `share` of the file. */
function frameNear(buf: Buffer, share: number): number {
  let p = Math.floor(buf.length * share)
  while (!(buf[p] === 0xff && buf[p + 1] === 0xf8)) p++
  return p
}

let made: Promise<DamagedFlac | null> | undefined

export async function damagedFlacProblem(): Promise<string | null> {
  if (!(await hasBin(BINS.ffmpeg))) return 'ffmpeg not found'
  if (!(await hasBin(BINS.flac)) || !(await hasBin(BINS.metaflac))) return 'flac not found'
  return (await damagedFlacFixtures()) ? null : 'could not make the damaged FLAC fixtures'
}

/** The fixtures, made once per test process (20 s of pink noise). */
export function damagedFlacFixtures(): Promise<DamagedFlac | null> {
  made ??= (async () => {
    try {
      const dir = await mkdtemp(join(tmpdir(), 'gt-damaged-flac-'))
      const p = (name: string) => join(dir, name)
      const wav = p('src.wav')
      await execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.5:duration=20:seed=7',
        '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', '-map_metadata', '-1', '-fflags', '+bitexact', wav])
      const png = p('cover.png')
      await execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1', png])
      const f = { dir } as DamagedFlac
      f.good = p('good.flac')
      await execFileP(BINS.flac, ['-s', '-f', '-T', 'TITLE=Meanest Man', '-T', 'ARTIST=Test Artist', '-T', 'ALBUM=Test Album', '-o', f.good, wav])
      await execFileP(BINS.metaflac, [`--import-picture-from=3||||${png}`, f.good])
      const good = await readFile(f.good)
      const write = async (name: string, data: Buffer) => { const out = p(name); await writeFile(out, data); return out }
      f.junkBefore = await write('junk_before.flac', Buffer.concat([Buffer.alloc(300), good]))
      // A minimal ID3v2.3 tag: header and 16 bytes of padding
      const id3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 16]), Buffer.alloc(16)])
      f.id3v2 = await write('id3v2.flac', Buffer.concat([id3, good]))
      f.junkAfter = await write('junk_after.flac', Buffer.concat([good, Buffer.from('GARBAGE'.repeat(50))]))
      const v1 = Buffer.alloc(128)
      v1.write('TAG'); v1.write('Old Title', 3); v1.write('Old Artist', 33)
      f.id3v1 = await write('id3v1.flac', Buffer.concat([good, v1]))
      const ape = apeTag({ Title: 'Ape Title', Artist: 'Ape Artist' })
      f.tags = { id3v2: id3, apev2: ape, id3v1: v1 }
      f.apev2 = await write('apev2.flac', Buffer.concat([good, ape]))
      f.zerosAfter = await write('zeros_after.flac', Buffer.concat([good, Buffer.alloc(350)]))
      f.zerosAndTags = await write('zeros_and_tags.flac', Buffer.concat([good, Buffer.alloc(350), ape, v1]))
      f.junkAndTags = await write('junk_and_tags.flac', Buffer.concat([good, Buffer.from('GARBAGE'.repeat(50)), ape, v1]))
      f.id3v2Junk = await write('id3v2_junk.flac', Buffer.concat([id3, Buffer.from('JUNK'.repeat(25)), good]))
      f.id3v2Stacked = await write('id3v2_stacked.flac', Buffer.concat([id3, id3, good]))
      const blocks = blockOffsets(good)
      const vc = blocks.find(b => b.type === 4)!
      // The vendor string's length runs far past the block
      const bad = Buffer.from(good)
      bad.writeUInt32LE(0x00ffffff, vc.at + 4)
      f.badComment = await write('bad_comment.flac', bad)
      const longer = Buffer.from(good)
      longer.writeUIntBE(vc.length + 5000, vc.at + 1, 3)
      f.badBlockLength = await write('bad_block_length.flac', longer)
      f.truncated = await write('truncated.flac', good.subarray(0, Math.floor(good.length * 0.6)))
      f.truncatedId3v1 = await write('truncated_id3v1.flac', Buffer.concat([good.subarray(0, Math.floor(good.length * 0.6)), v1]))
      const flip = Buffer.from(good)
      flip[frameNear(flip, 0.4) + 200] ^= 0x01
      f.bitFlip = await write('bit_flip.flac', flip)
      const md5At = 4 + 4 + 18
      const noMd5 = Buffer.from(good); noMd5.fill(0, md5At, md5At + 16)
      f.noMd5 = await write('no_md5.flac', noMd5)
      const badMd5 = Buffer.from(good); for (let i = md5At; i < md5At + 16; i++) badMd5[i] ^= 0x5a
      f.badMd5 = await write('bad_md5.flac', badMd5)
      return f
    } catch {
      return null
    }
  })()
  return made
}

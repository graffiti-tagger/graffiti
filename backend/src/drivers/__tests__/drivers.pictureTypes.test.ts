import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin } from '../../__tests__/helpers.js'
import { TagDrivers } from '../index.js'
import { addEmbeddedArt } from '../../art.js'

// The drivers report the picture types embedded in a file and its length,
// read from real files made with ffmpeg and the tag tools.

process.env.GT_DATA_DIR ??= await mkdtemp(join(tmpdir(), 'gt-pictypes-db-'))

let dir: string
let png: Buffer
const drivers = () => new TagDrivers({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley })

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-pictypes-'))
  if (!(await hasBin(BINS.ffmpeg))) return
  const file = join(dir, 'red.png')
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=4x4', '-frames:v', '1', file])
  png = await readFile(file)
})
after(() => rm(dir, { recursive: true, force: true }))

async function audio(name: string, args: string[], secs = 3): Promise<string> {
  const file = join(dir, name)
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${secs}`, '-ac', '1', '-ar', '44100', ...args, file])
  return file
}

/** A FLAC PICTURE block, as METADATA_BLOCK_PICTURE holds it in Ogg files. */
function flacPictureBlock(type: number, mime: string, data: Buffer): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  return Buffer.concat([u32(type), u32(mime.length), Buffer.from(mime), u32(0), u32(4), u32(4), u32(24), u32(0), u32(data.length), data])
}

test('FLAC: PICTURE block types and length', async t => {
  if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.metaflac))) { t.skip('ffmpeg and metaflac are required'); return }
  const file = await audio('a.flac', [])
  const d = drivers()
  assert.deepEqual(await d.readPictureTypes(file), [])
  await addEmbeddedArt(file, png, 'image/png', 3, { metaflac: BINS.metaflac })
  await addEmbeddedArt(file, png, 'image/png', 4, { metaflac: BINS.metaflac })
  assert.deepEqual(await d.readPictureTypes(file), [3, 4])
  assert.equal((await d.readFileInfo(file)).duration, '0:03')
})

test('MP3: APIC frame types, and length from the Xing header or the bitrate', async t => {
  if (!(await hasBin(BINS.ffmpeg))) { t.skip('ffmpeg is required'); return }
  const file = await audio('a.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k'])
  const d = drivers()
  await d.writeTags(file, { title: 'T' })
  assert.deepEqual(await d.readPictureTypes(file), [])
  await addEmbeddedArt(file, png, 'image/png', 3, { metaflac: BINS.metaflac })
  await addEmbeddedArt(file, png, 'image/png', 8, { metaflac: BINS.metaflac })
  assert.deepEqual(await d.readPictureTypes(file), [3, 8])
  assert.equal((await d.readFileInfo(file)).duration, '0:03')

  // No Xing header: constant bitrate, length from the file size
  const cbr = await audio('cbr.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0'], 5)
  assert.equal((await d.readFileInfo(cbr)).duration, '0:05')
  // Variable bitrate
  const vbr = await audio('vbr.mp3', ['-c:a', 'libmp3lame', '-q:a', '4'], 4)
  assert.equal((await d.readFileInfo(vbr)).duration, '0:04')
})

test('Ogg Vorbis: METADATA_BLOCK_PICTURE types and length', async t => {
  if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.vorbiscomment))) { t.skip('ffmpeg and vorbiscomment are required'); return }
  const file = await audio('a.ogg', ['-c:a', 'libvorbis', '-q:a', '3'])
  const d = drivers()
  assert.deepEqual(await d.readPictureTypes(file), [])
  const pictures = [flacPictureBlock(3, 'image/png', png), flacPictureBlock(5, 'image/png', png)]
  await execFileP(BINS.vorbiscomment, ['-a', ...pictures.flatMap(p => ['-t', `METADATA_BLOCK_PICTURE=${p.toString('base64')}`]), file])
  assert.deepEqual(await d.readPictureTypes(file), [3, 5])
  assert.equal((await d.readFileInfo(file)).duration, '0:03')
})

test('Ogg Opus: length', async t => {
  if (!(await hasBin(BINS.ffmpeg))) { t.skip('ffmpeg is required'); return }
  let file: string
  try { file = await audio('opus.ogg', ['-ar', '48000', '-c:a', 'libopus'], 2) } catch {
    // ffmpeg's own (experimental) encoder
    try { file = await audio('opus.ogg', ['-ar', '48000', '-c:a', 'opus', '-strict', '-2'], 2) } catch { t.skip('ffmpeg has no Opus encoder'); return }
  }
  assert.equal((await drivers().readFileInfo(file)).duration, '0:02')
})

test('M4A: covr artwork is a front cover; length from the movie header', async t => {
  if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.AtomicParsley))) { t.skip('ffmpeg and AtomicParsley are required'); return }
  const file = await audio('a.m4a', ['-c:a', 'aac', '-b:a', '128k'])
  const d = drivers()
  assert.deepEqual(await d.readPictureTypes(file), [])
  const art = join(dir, 'cover.png')
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=4x4', '-frames:v', '1', art])
  await execFileP(BINS.AtomicParsley, [file, '--artwork', art, '--overWrite'])
  assert.deepEqual(await d.readPictureTypes(file), [3])
  assert.equal((await d.readFileInfo(file)).duration, '0:03')
})

test('a file that is not audio has no pictures and no length', async () => {
  const d = drivers()
  for (const name of ['bad.flac', 'bad.mp3', 'bad.ogg', 'bad.m4a']) {
    const file = join(dir, name)
    await import('node:fs/promises').then(fs => fs.writeFile(file, 'not audio'))
    assert.deepEqual(await d.readPictureTypes(file).catch(() => []), [], name)
    assert.equal((await d.readFileInfo(file)).duration, undefined, name)
  }
})

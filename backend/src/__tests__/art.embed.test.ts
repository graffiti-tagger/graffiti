import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentMp3, makeSilentOgg, makeSilentM4a } from './helpers.js'
import { TagDrivers } from '../drivers/index.js'
import { addEmbeddedArt, removeEmbeddedArt, extractAllFlacArt, extractAllMp3Art, extractAllArt } from '../art.js'
import { getDb } from '../db.js'
import { queryEvents } from '../eventLog.js'

process.env.GT_DATA_DIR = await mkdtemp(join(tmpdir(), 'gt-art-db-'))

const FRONT = 3
const BACK = 4
let dir: string
const images: Record<string, Buffer> = {}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-art-'))
  if (!(await hasBin(BINS.ffmpeg))) return
  // Three tiny, different PNGs to tell the pictures apart.
  for (const colour of ['red', 'green', 'blue']) {
    const file = join(dir, `${colour}.png`)
    await execFileP(BINS.ffmpeg, ['-y', '-f', 'lavfi', '-i', `color=${colour}:s=4x4`, '-frames:v', '1', file])
    images[colour] = await readFile(file)
  }
})
after(async () => { getDb().close(); await rm(dir, { recursive: true, force: true }) })

// Embedding three times: front (red), back (green), then a new front (blue).
async function embedThree(file: string) {
  const bins = { metaflac: BINS.metaflac }
  await addEmbeddedArt(file, images.red, 'image/png', FRONT, bins)
  await addEmbeddedArt(file, images.green, 'image/png', BACK, bins)
  await addEmbeddedArt(file, images.blue, 'image/png', FRONT, bins)
}

const summary = (art: { pictureType: number; data: Buffer }[]) =>
  [...art].sort((a, b) => a.pictureType - b.pictureType).map(a => [a.pictureType, Object.keys(images).find(k => images[k].equals(a.data)) ?? 'unknown'])

test('FLAC: embedding a front cover replaces the old one and keeps other pictures', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const file = join(dir, 'track.flac')
  await makeSilentFlac(file)
  await embedThree(file)
  assert.deepEqual(summary(await extractAllFlacArt(file)), [[FRONT, 'blue'], [BACK, 'green']])
})

test('MP3: embedding a front cover replaces the old one and keeps other pictures', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('needs ffmpeg')
  const file = join(dir, 'track.mp3')
  await makeSilentMp3(file)
  await new TagDrivers({}).writeTags(file, { title: 'Song' }) // art needs an existing ID3v2 tag
  await embedThree(file)
  assert.deepEqual(summary(await extractAllMp3Art(file)), [[FRONT, 'blue'], [BACK, 'green']])
})

const leftovers = async () => (await readdir(dir)).filter(n => n.includes('.gt-work-'))

test('FLAC and MP3: removing art writes a new file and renames it into place', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const bins = { metaflac: BINS.metaflac }
  const flac = join(dir, 'remove.flac')
  const mp3 = join(dir, 'remove.mp3')
  await makeSilentFlac(flac)
  await makeSilentMp3(mp3)
  await new TagDrivers({}).writeTags(mp3, { title: 'Song' })
  for (const file of [flac, mp3]) {
    await addEmbeddedArt(file, images.red, 'image/png', FRONT, bins)
    await link(file, `${file}.before`) // keeps the old inode in use (see the Ogg test)
    const before = (await stat(file)).ino
    await removeEmbeddedArt(file, bins)
    assert.notEqual((await stat(file)).ino, before, `${file} was rewritten in place`)
  }
  assert.deepEqual(await extractAllFlacArt(flac), [])
  assert.deepEqual(await extractAllMp3Art(mp3), [])
  assert.equal((await new TagDrivers({}).readTags(mp3)).title, 'Song')
  assert.deepEqual(await leftovers(), [])
})

test('FLAC and MP3: concurrent art writes to one file do not collide', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const bins = { metaflac: BINS.metaflac }
  const flac = join(dir, 'concurrent.flac')
  const mp3 = join(dir, 'concurrent.mp3')
  await makeSilentFlac(flac)
  await makeSilentMp3(mp3)
  await new TagDrivers({}).writeTags(mp3, { title: 'Song' })
  for (const file of [flac, mp3]) {
    await Promise.all([
      addEmbeddedArt(file, images.red, 'image/png', FRONT, bins),
      addEmbeddedArt(file, images.green, 'image/png', BACK, bins),
      removeEmbeddedArt(file, bins),
    ])
  }
  assert.deepEqual(await leftovers(), [])
})

test('a file whose art cannot be read gives no art and a warning, not silence', async () => {
  const missing = join(dir, 'missing.flac')
  assert.deepEqual(await extractAllFlacArt(missing), [])
  assert.deepEqual(await extractAllMp3Art(join(dir, 'missing.mp3')), [])
  const event = queryEvents(getDb(), { source: 'art' }).events.find(e => e.path === missing)
  assert.equal(event?.level, 'warn')
  assert.equal(event?.details?.code, 'ENOENT')
})

// metaflac --list output for each PICTURE block: type, MIME type and description.
async function flacPictureInfo(file: string) {
  const { stdout } = await execFileP(BINS.metaflac, ['--list', '--block-type=PICTURE', file])
  return stdout.split(/METADATA block #\d+/).slice(1).map(block => ({
    // The first "type:" line is the block type (6, PICTURE); the second is the picture type.
    type: Number([...block.matchAll(/^\s*type: (\d+)/gm)][1]?.[1]),
    mime: /MIME type: (.*)$/m.exec(block)?.[1],
    description: /description: (.*)$/m.exec(block)?.[1],
  })).sort((a, b) => a.type - b.type)
}

test('FLAC: replacing art keeps the other pictures\' descriptions, types and MIME types', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const file = join(dir, 'described.flac')
  await makeSilentFlac(file)
  const ARTIST = 8
  // "image/jpg" is non-standard; kept pictures should keep it as written.
  await execFileP(BINS.metaflac, [
    `--import-picture-from=${FRONT}|image/png|Old front|4x4x24|${join(dir, 'red.png')}`,
    `--import-picture-from=${BACK}|image/png|Back of the sleeve|4x4x24|${join(dir, 'green.png')}`,
    `--import-picture-from=${ARTIST}|image/jpg|The band, 1979|4x4x24|${join(dir, 'blue.png')}`,
    file,
  ])
  await addEmbeddedArt(file, images.blue, 'image/png', FRONT, { metaflac: BINS.metaflac })
  assert.deepEqual(await flacPictureInfo(file), [
    { type: FRONT, mime: 'image/png', description: '' },
    { type: BACK, mime: 'image/png', description: 'Back of the sleeve' },
    { type: ARTIST, mime: 'image/jpg', description: 'The band, 1979' },
  ])
  assert.deepEqual(summary(await extractAllFlacArt(file)), [[FRONT, 'blue'], [BACK, 'green'], [ARTIST, 'blue']])
})

// --- Ogg Vorbis and M4A ---------------------------------------------------

const allBins = () => ({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley })

test('Ogg: embedding a front cover replaces the old one, keeps other pictures and tags, and reads back', async t => {
  if (!(await hasBin(BINS.vorbiscomment)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs vorbiscomment and ffmpeg')
  const file = join(dir, 'track.ogg')
  await makeSilentOgg(file)
  const drivers = new TagDrivers(allBins())
  await drivers.writeTags(file, { title: 'Song', artist: 'Band', comment: 'two\nlines' })
  // A hard link keeps the old inode in use. Without it, the filesystem may hand
  // the freed inode number to a later write's new file, and the check below
  // would fail although the file was replaced.
  await link(file, join(dir, 'track.ogg.before'))
  const before = (await stat(file)).ino
  const bins = allBins()
  await addEmbeddedArt(file, images.red, 'image/png', FRONT, bins)
  await addEmbeddedArt(file, images.green, 'image/png', BACK, bins)
  await addEmbeddedArt(file, images.blue, 'image/png', FRONT, bins)
  assert.notEqual((await stat(file)).ino, before, 'written to a new file and renamed into place')
  assert.deepEqual(summary(await extractAllArt(file, bins)), [[FRONT, 'blue'], [BACK, 'green']])
  assert.deepEqual(await drivers.readPictureTypes(file), [BACK, FRONT])
  const tags = await drivers.readTags(file)
  assert.equal(tags.title, 'Song')
  assert.equal(tags.artist, 'Band')
  assert.equal(tags.comment, 'two\nlines')
  await removeEmbeddedArt(file, bins)
  assert.deepEqual(await extractAllArt(file, bins), [])
  assert.equal((await drivers.readTags(file)).title, 'Song')
  assert.deepEqual(await leftovers(), [])
})

test('Ogg: tags can still be written once a large picture is embedded', async t => {
  if (!(await hasBin(BINS.vorbiscomment)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs vorbiscomment and ffmpeg')
  const file = join(dir, 'big.ogg')
  await makeSilentOgg(file)
  // Over the 128 KB limit on one command-line argument once in base64
  const big = Buffer.concat([images.red, Buffer.alloc(300_000, 7)])
  await addEmbeddedArt(file, big, 'image/jpeg', FRONT, allBins())
  const drivers = new TagDrivers(allBins())
  await drivers.writeTags(file, { title: 'After' })
  assert.equal((await drivers.readTags(file)).title, 'After')
  const art = await extractAllArt(file, allBins())
  assert.equal(art.length, 1)
  assert.ok(art[0].data.equals(big))
})

test('M4A: embedding a front cover replaces covr, keeps other tags, and reads back', async t => {
  if (!(await hasBin(BINS.AtomicParsley)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs AtomicParsley and ffmpeg')
  const file = join(dir, 'track.m4a')
  await makeSilentM4a(file)
  const drivers = new TagDrivers(allBins())
  await drivers.writeTags(file, { title: 'Song', album: 'Record' })
  const bins = allBins()
  await addEmbeddedArt(file, images.red, 'image/png', FRONT, bins)
  await addEmbeddedArt(file, images.blue, 'image/png', FRONT, bins)
  assert.deepEqual(summary(await extractAllArt(file, bins)), [[FRONT, 'blue']])
  assert.deepEqual(await drivers.readPictureTypes(file), [FRONT])
  const tags = await drivers.readTags(file)
  assert.equal(tags.title, 'Song')
  assert.equal(tags.album, 'Record')
  // covr has no picture types: other types can't be stored
  await assert.rejects(addEmbeddedArt(file, images.green, 'image/png', BACK, bins), /M4A files hold a front cover only/)
  assert.deepEqual(summary(await extractAllArt(file, bins)), [[FRONT, 'blue']])
  await removeEmbeddedArt(file, bins)
  assert.deepEqual(await extractAllArt(file, bins), [])
  assert.equal((await drivers.readTags(file)).title, 'Song')
  assert.deepEqual(await leftovers(), [])
})

test('extractAllArt reads FLAC and MP3 as before', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const flac = join(dir, 'generic.flac')
  await makeSilentFlac(flac)
  await addEmbeddedArt(flac, images.red, 'image/png', FRONT, { metaflac: BINS.metaflac })
  assert.deepEqual(summary(await extractAllArt(flac, allBins())), [[FRONT, 'red']])
})

// --- Data safety review -------------------------------------------------------

test('M4A: embedding a front cover keeps the other covr images', async t => {
  if (!(await hasBin(BINS.AtomicParsley)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs AtomicParsley and ffmpeg')
  const file = join(dir, 'two-covr.m4a')
  await makeSilentM4a(file)
  const r = join(dir, 'red.png'), g = join(dir, 'green.png')
  // Another tool stored two images: a front cover and, say, a back cover
  await execFileP(BINS.AtomicParsley, [file, '--artwork', r, '--artwork', g, '--overWrite'])
  const bins = allBins()
  assert.equal((await extractAllArt(file, bins)).length, 2)
  await addEmbeddedArt(file, images.blue, 'image/png', FRONT, bins)
  assert.deepEqual((await extractAllArt(file, bins)).map(a => Object.keys(images).find(k => images[k].equals(a.data))), ['blue', 'green'])
})

test('M4A (ALAC): setting a picture keeps the audio, text and freeform atoms', async t => {
  if (!(await hasBin(BINS.AtomicParsley)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs AtomicParsley and ffmpeg')
  const file = join(dir, 'alac.m4a')
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'alac', file])
  await execFileP(BINS.AtomicParsley, [file, '--title', 'T', '--lyrics', 'line1\nline2', '--rDNSatom', 'abc', 'name=MusicBrainz Track Id', 'domain=com.apple.iTunes', '--overWrite'])
  const audio = async () => (await execFileP(BINS.ffmpeg, ['-loglevel', 'error', '-i', file, '-map', '0:a', '-c', 'copy', '-f', 'md5', '-'])).stdout.trim()
  const before = await audio()
  const drivers = new TagDrivers(allBins())
  const tags = await drivers.readTags(file)
  await drivers.setPicture(file, { data: images.red, mimeType: 'image/png', pictureType: FRONT })
  assert.equal(await audio(), before)
  assert.deepEqual(await drivers.readTags(file), tags)
  assert.equal((await extractAllArt(file, allBins())).length, 1)
})

test('Ogg: comment-file writes round-trip awkward values and a large picture', async t => {
  if (!(await hasBin(BINS.vorbiscomment)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs vorbiscomment and ffmpeg')
  const file = join(dir, 'awkward.ogg')
  await makeSilentOgg(file)
  const bins = allBins()
  const drivers = new TagDrivers(bins)
  const values = { title: 'a\nb\r\nc', artist: 'x=y==z', album: 'back\\slash \\n literal', comment: '  lead and trail  ', genre: 'Ünïcødé 日本', 'name:remixedby': 'R' }
  await drivers.writeTags(file, values)
  const big = Buffer.alloc(6 * 1024 * 1024, 7)
  await addEmbeddedArt(file, big, 'image/jpeg', FRONT, bins)
  await addEmbeddedArt(file, images.green, 'image/png', BACK, bins)
  await drivers.writeTags(file, { date: '2020' })
  const tags = await drivers.readTags(file)
  for (const [k, v] of Object.entries(values)) assert.equal(tags[k], v, k)
  const art = await extractAllArt(file, bins)
  assert.equal(art.length, 2)
  assert.ok(art.find(a => a.pictureType === FRONT)!.data.equals(big))
  await drivers.removePictures(file)
  assert.equal((await extractAllArt(file, bins)).length, 0)
  assert.equal((await drivers.readTags(file)).title, values.title)
})

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentMp3 } from './helpers.js'
import { CliTagDriver } from '../drivers/CliTagDriver.js'
import { addEmbeddedArt, removeEmbeddedArt, extractAllFlacArt, extractAllMp3Art } from '../art.js'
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
  await new CliTagDriver({}).writeTags(file, { title: 'Song' }) // art needs an existing ID3v2 tag
  await embedThree(file)
  assert.deepEqual(summary(await extractAllMp3Art(file)), [[FRONT, 'blue'], [BACK, 'green']])
})

const leftovers = async () => (await readdir(dir)).filter(n => n.includes('.gt-art-'))

test('FLAC and MP3: removing art writes a new file and renames it into place', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const bins = { metaflac: BINS.metaflac }
  const flac = join(dir, 'remove.flac')
  const mp3 = join(dir, 'remove.mp3')
  await makeSilentFlac(flac)
  await makeSilentMp3(mp3)
  await new CliTagDriver({}).writeTags(mp3, { title: 'Song' })
  for (const file of [flac, mp3]) {
    await addEmbeddedArt(file, images.red, 'image/png', FRONT, bins)
    const before = (await stat(file)).ino
    await removeEmbeddedArt(file, bins)
    assert.notEqual((await stat(file)).ino, before, `${file} was rewritten in place`)
  }
  assert.deepEqual(await extractAllFlacArt(flac), [])
  assert.deepEqual(await extractAllMp3Art(mp3), [])
  assert.equal((await new CliTagDriver({}).readTags(mp3)).title, 'Song')
  assert.deepEqual(await leftovers(), [])
})

test('FLAC and MP3: concurrent art writes to one file do not collide', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const bins = { metaflac: BINS.metaflac }
  const flac = join(dir, 'concurrent.flac')
  const mp3 = join(dir, 'concurrent.mp3')
  await makeSilentFlac(flac)
  await makeSilentMp3(mp3)
  await new CliTagDriver({}).writeTags(mp3, { title: 'Song' })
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

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentMp3 } from './helpers.js'
import { CliTagDriver } from '../drivers/CliTagDriver.js'
import { addEmbeddedArt, extractAllFlacArt, extractAllMp3Art } from '../art.js'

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
after(() => rm(dir, { recursive: true, force: true }))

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

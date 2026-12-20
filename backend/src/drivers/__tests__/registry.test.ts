import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentMp3 } from '../../__tests__/helpers.js'
import { driverFor, initDrivers, FlacDriver, M4aDriver, Mp3Driver, OggDriver, TagDrivers } from '../index.js'
import { ID3_KEYS, KeyTable, VORBIS_KEYS, type Id3Spec } from '../standardTags.js'
import { parseId3, readDescribed } from '../id3Tag.js'
import { readFile } from 'node:fs/promises'

test('driverFor picks the driver for the file format', () => {
  initDrivers({})
  assert.ok(driverFor('/m/a.flac') instanceof FlacDriver)
  assert.ok(driverFor('/m/a.FLAC') instanceof FlacDriver)
  assert.ok(driverFor('/m/a.ogg') instanceof OggDriver)
  assert.ok(driverFor('/m/a.mp3') instanceof Mp3Driver)
  assert.ok(driverFor('/m/a.m4a') instanceof M4aDriver)
  assert.throws(() => driverFor('/m/a.wav'), /No driver available/)
})

test('each driver handles its own format only', () => {
  const drivers = new TagDrivers()
  const exts = ['.flac', '.ogg', '.mp3', '.m4a']
  for (const d of drivers.drivers) {
    assert.equal(exts.filter(e => d.canHandle(`/m/a${e}`)).length, 1, d.name)
  }
})

test('the FLAC driver stores keys where its key table says', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  const dir = await mkdtemp(join(tmpdir(), 'gt-keytable-'))
  const file = join(dir, 'a.flac')
  await makeSilentFlac(file)
  const keys = new KeyTable([...VORBIS_KEYS.entries.filter(([k]) => k !== 'title'), ['title', ['SONGNAME']]])
  const driver = new FlacDriver(keys, BINS.metaflac)
  await driver.writeTags(file, { title: 'Song' })
  const { stdout } = await execFileP(BINS.metaflac, ['--export-tags-to=-', file])
  assert.match(stdout, /^SONGNAME=Song$/m)
  assert.doesNotMatch(stdout, /^TITLE=/m)
  assert.equal((await driver.readTags(file)).title, 'Song')
  // With the built-in table the same comment is a tag of its own
  assert.equal((await new FlacDriver(VORBIS_KEYS, BINS.metaflac).readTags(file)).songname, 'Song')
})

test('the MP3 driver stores keys where its key table says', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('ffmpeg required')
  const dir = await mkdtemp(join(tmpdir(), 'gt-keytable-'))
  const file = join(dir, 'a.mp3')
  await makeSilentMp3(file)
  const mood: Id3Spec = { kind: 'txxx', desc: 'My Mood' }
  const keys = new KeyTable<Id3Spec>([...ID3_KEYS.entries.filter(([k]) => k !== 'mood'), ['mood', mood]])
  const driver = new Mp3Driver(keys)
  await driver.writeTags(file, { mood: 'Calm' })
  const frames = parseId3(await readFile(file)).frames
  assert.equal(frames.some(f => f.id === 'TMOO'), false)
  const txxx = frames.filter(f => f.id === 'TXXX').map(f => readDescribed('TXXX', f.body!))
  assert.deepEqual(txxx, [{ desc: 'My Mood', value: 'Calm' }])
  assert.equal((await driver.readTags(file)).mood, 'Calm')
})

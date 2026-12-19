import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentMp3, makeSilentOgg, makeSilentM4a } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'

const driver = new CliTagDriver({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley })

let dir: string
before(async () => { dir = await mkdtemp(join(tmpdir(), 'gt-remove-tags-')) })
after(async () => { await rm(dir, { recursive: true, force: true }) })

const KEEP = { title: 'Keys To Your Heart', artist: 'The 101ers' }
// ffmpeg adds an ENCODER tag to the test files
const withoutEncoder = ({ encoder: _e, ...rest }: Record<string, unknown>) => rest

test('FLAC: removeTags deletes the tags, in any case, and keeps the rest', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  const f = join(dir, 'a.flac')
  await makeSilentFlac(f)
  await driver.writeTags(f, { ...KEEP, mood: 'Happy', musicbrainz_albumid: 'x' })
  // A tag name written in lower case by another tagger
  await execFileP(BINS.metaflac, ['--set-tag=comment=hello', f])
  await driver.removeTags(f, ['mood', 'MUSICBRAINZ_ALBUMID', 'comment'])
  assert.deepEqual(withoutEncoder(await driver.readTags(f)), KEEP)
})

test('OGG: removeTags deletes the tags and keeps the rest', async t => {
  if (!(await hasBin(BINS.vorbiscomment)) || !(await hasBin(BINS.ffmpeg))) return t.skip('vorbiscomment and ffmpeg required')
  const f = join(dir, 'a.ogg')
  await makeSilentOgg(f)
  await driver.writeTags(f, { ...KEEP, mood: 'Happy' })
  assert.equal((await driver.readTags(f)).mood, 'Happy')
  await driver.removeTags(f, ['mood'])
  const tags = await driver.readTags(f)
  assert.equal(tags.mood, undefined)
  assert.equal(tags.title, KEEP.title)
  assert.equal(tags.artist, KEEP.artist)
})

test('MP3: removeTags deletes standard and TXXX frames and keeps the rest', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('ffmpeg required')
  const f = join(dir, 'a.mp3')
  await makeSilentMp3(f)
  await driver.writeTags(f, { ...KEEP, mood: 'Happy', date: '1976-05-01', musicbrainz_releaseid: 'rel', acoustid_id: 'aid' })
  assert.equal((await driver.readTags(f)).mood, 'Happy')
  await driver.removeTags(f, ['mood', 'date', 'musicbrainz_releaseid'])
  const tags = await driver.readTags(f)
  assert.equal(tags.mood, undefined)
  assert.equal(tags.date, undefined)
  assert.equal(tags.musicbrainz_releaseid, undefined)
  assert.equal(tags.acoustid_id, 'aid')
  assert.equal(tags.title, KEEP.title)
  assert.equal(tags.artist, KEEP.artist)
})

test('M4A: removeTags deletes standard and freeform atoms and keeps the rest', async t => {
  if (!(await hasBin(BINS.AtomicParsley)) || !(await hasBin(BINS.ffmpeg))) return t.skip('AtomicParsley and ffmpeg required')
  const f = join(dir, 'a.m4a')
  await makeSilentM4a(f)
  await driver.writeTags(f, { ...KEEP, genre: 'Rock', mood: 'Happy', label: 'Chiswick', acoustid_id: 'aid' })
  const before = await driver.readTags(f)
  assert.deepEqual([before.genre, before.mood, before.label], ['Rock', 'Happy', 'Chiswick'])
  await driver.removeTags(f, ['genre', 'mood', 'label'])
  const tags = await driver.readTags(f)
  assert.equal(tags.genre, undefined)
  assert.equal(tags.mood, undefined)
  assert.equal(tags.label, undefined)
  assert.equal(tags.acoustid_id, 'aid')
  assert.equal(tags.title, KEEP.title)
  assert.equal(tags.artist, KEEP.artist)
})

test('M4A: a multi-line value that looks like an atom line does not confuse removal', async t => {
  if (!(await hasBin(BINS.AtomicParsley)) || !(await hasBin(BINS.ffmpeg))) return t.skip('AtomicParsley and ffmpeg required')
  const f = join(dir, 'lyrics.m4a')
  await makeSilentM4a(f)
  // AtomicParsley prints the lyric over several lines; the middle one quotes its own output format
  const lyric = 'First line\nshe sang Atom "----" [com.apple.iTunes;MOOD] contains: Happy\nLast line'
  await driver.writeTags(f, { ...KEEP, lyrics: lyric, mood: 'Calm' })
  assert.equal((await driver.readTags(f)).lyrics, lyric)
  await driver.removeTags(f, ['mood'])
  const tags = await driver.readTags(f)
  assert.equal(tags.mood, undefined)
  assert.equal(tags.lyrics, lyric)
  assert.equal(tags.title, KEEP.title)
})

test('OGG: removing a tag keeps multi-line and non-ASCII values of the others', async t => {
  if (!(await hasBin(BINS.vorbiscomment)) || !(await hasBin(BINS.ffmpeg))) return t.skip('vorbiscomment and ffmpeg required')
  const f = join(dir, 'lyrics.ogg')
  await makeSilentOgg(f)
  const lyric = 'Erste Zeile\nZweite Zeile – Björk'
  await driver.writeTags(f, { ...KEEP, lyrics: lyric, mood: 'Calm' })
  await driver.removeTags(f, ['mood'])
  const tags = await driver.readTags(f)
  assert.equal(tags.mood, undefined)
  assert.equal(tags.lyrics, lyric)
})

test('removeTags with no keys leaves the file alone', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  const f = join(dir, 'b.flac')
  await makeSilentFlac(f)
  await driver.writeTags(f, KEEP)
  await driver.removeTags(f, [])
  assert.deepEqual(withoutEncoder(await driver.readTags(f)), KEEP)
})

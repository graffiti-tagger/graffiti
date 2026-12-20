import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, hasBin, makeSilentFlac } from './helpers.js'
import { CliTagDriver } from '../drivers/CliTagDriver.js'
import { logicalTagKey, toFileKeys, toLogicalTags } from '../tagKeys.js'

test('an edit goes to the name the file already uses for that tag', () => {
  const inFile = { initialkey: 'Am', title: 'Song' }
  assert.deepEqual(toFileKeys({ key: 'Bm', title: 'New' }, inFile), { initialkey: 'Bm', title: 'New' })
  assert.deepEqual(toFileKeys({ key: 'Bm' }, { title: 'Song' }), { key: 'Bm' }, 'no other name in the file: logical key')
})

test('MusicBrainz ID names follow Picard: MUSICBRAINZ_TRACKID is the recording ID', () => {
  assert.equal(logicalTagKey('MUSICBRAINZ_TRACKID'), 'musicbrainz_recordingid')
  assert.equal(logicalTagKey('musicbrainz_recordingid'), 'musicbrainz_recordingid')
  assert.equal(logicalTagKey('MUSICBRAINZ_RELEASETRACKID'), 'musicbrainz_releasetrackid')
  assert.equal(logicalTagKey('musicbrainz_albumid'), 'musicbrainz_releaseid')
  // The album artist's ID is not the track artist's
  assert.equal(logicalTagKey('musicbrainz_albumartistid'), 'musicbrainz_albumartistid')
  assert.equal(toLogicalTags({ MUSICBRAINZ_TRACKID: 'rec' }).musicbrainz_recordingid, 'rec')
})

test('the editor sees a value stored under another name', () => {
  assert.equal(toLogicalTags({ INITIALKEY: 'Am' }).key, 'Am')
})

test('editing Key on a FLAC tagged INITIALKEY leaves one key tag, with the new value', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const dir = await mkdtemp(join(tmpdir(), 'gt-keys-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const driver = new CliTagDriver({ metaflac: BINS.metaflac })
  const file = join(dir, 'track.flac')
  await makeSilentFlac(file)
  await driver.writeTags(file, { initialkey: 'Am' })

  const existing = await driver.readTags(file)
  await driver.writeTags(file, toFileKeys({ key: 'Bm' }, existing))

  const after = await driver.readTags(file)
  const keyTags = Object.entries(after).filter(([k]) => ['key', 'initialkey'].includes(k.toLowerCase()))
  assert.deepEqual(keyTags, [['initialkey', 'Bm']])
})

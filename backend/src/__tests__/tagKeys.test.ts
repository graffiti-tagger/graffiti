import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac } from './helpers.js'
import { CliTagDriver } from '../drivers/CliTagDriver.js'
import { logicalTagKey, toLogicalTags } from '../tagKeys.js'

test('MusicBrainz ID names follow Picard: MUSICBRAINZ_TRACKID is the recording ID', () => {
  assert.equal(logicalTagKey('MUSICBRAINZ_TRACKID'), 'musicbrainz_recordingid')
  assert.equal(logicalTagKey('musicbrainz_recordingid'), 'musicbrainz_recordingid')
  assert.equal(logicalTagKey('MUSICBRAINZ_RELEASETRACKID'), 'musicbrainz_releasetrackid')
  assert.equal(logicalTagKey('musicbrainz_albumid'), 'musicbrainz_releaseid')
  // The album artist's ID is not the track artist's
  assert.equal(logicalTagKey('musicbrainz_albumartistid'), 'musicbrainz_albumartistid')
  assert.equal(toLogicalTags({ MUSICBRAINZ_TRACKID: 'rec' }).musicbrainz_recordingid, 'rec')
})

test('ReplayGain tags have rg_* logical keys', () => {
  assert.equal(logicalTagKey('replaygain_track_gain'), 'rg_track_gain')
  assert.equal(logicalTagKey('REPLAYGAIN_ALBUM_PEAK'), 'rg_album_peak')
  assert.equal(logicalTagKey('rg_track_gain'), 'rg_track_gain')
  assert.equal(toLogicalTags({ replaygain_track_gain: '-1 dB' }).rg_track_gain, '-1 dB')
})

test('editing Key on a FLAC tagged INITIALKEY writes Picard\'s KEY and drops INITIALKEY', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const dir = await mkdtemp(join(tmpdir(), 'gt-keys-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const driver = new CliTagDriver({ metaflac: BINS.metaflac })
  const file = join(dir, 'track.flac')
  await makeSilentFlac(file)
  await execFileP(BINS.metaflac, ['--set-tag=INITIALKEY=Am', file])
  assert.equal((await driver.readTags(file)).key, undefined, 'INITIALKEY is not read')

  await driver.writeTags(file, { key: 'Bm' })

  const { stdout } = await execFileP(BINS.metaflac, ['--export-tags-to=-', file])
  const keyTags = stdout.split('\n').filter(l => /^(KEY|INITIALKEY)=/i.test(l))
  assert.deepEqual(keyTags, ['KEY=Bm'])
  assert.equal((await driver.readTags(file)).key, 'Bm')
})

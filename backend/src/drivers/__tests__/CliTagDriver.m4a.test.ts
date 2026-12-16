import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliTagDriver } from '../CliTagDriver.js'

const exec = promisify(execFile)
const ffmpeg = process.env.TEST_FFMPEG ?? 'ffmpeg'
const atomic = process.env.TEST_ATOMIC_PARSLEY ?? 'AtomicParsley'

test('M4A tags round-trip and partial updates preserve totals and identifiers', async t => {
  try {
    await exec(ffmpeg, ['-version'])
    await exec(atomic, ['--version'])
  } catch {
    t.skip('ffmpeg and AtomicParsley are required')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'gt-m4a-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'track.m4a')
  await exec(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', file])
  const driver = new CliTagDriver({ AtomicParsley: atomic })
  await driver.writeTags(file, {
    title: 'Björk', tracknumber: '1', tracktotal: '10', discnumber: '2', disctotal: '3',
    musicbrainz_recordingid: 'recording-id', musicbrainz_releaseid: 'release-id',
    acoustid_id: 'acoustid', label: 'Example', catalognumber: 'CAT-1', genre: 'Rock',
  })
  let tags = await driver.readTags(file)
  assert.equal(tags.title, 'Björk')
  assert.equal(tags.tracknumber, '1')
  assert.equal(tags.tracktotal, '10')
  assert.equal(tags.discnumber, '2')
  assert.equal(tags.disctotal, '3')
  assert.equal(tags.musicbrainz_recordingid, 'recording-id')
  assert.equal(tags.musicbrainz_releaseid, 'release-id')
  assert.equal(tags.acoustid_id, 'acoustid')
  assert.equal(tags.label, 'Example')
  assert.equal(tags.catalognumber, 'CAT-1')
  assert.equal(tags.genre, 'Rock')

  await driver.writeTags(file, { tracknumber: '3', musicbrainz_recordingid: 'new-id' })
  tags = await driver.readTags(file)
  assert.equal(tags.tracknumber, '3')
  assert.equal(tags.tracktotal, '10')
  assert.equal(tags.musicbrainz_recordingid, 'new-id')
  assert.equal(tags.musicbrainz_releaseid, 'release-id')

  await driver.writeTags(file, {
    album: 'Room Service',
    albumartist: 'Bryan Adams',
    date: '2004-09-10',
    label: 'Badams Music Limited',
    musicbrainz_releaseid: 'b9d27306-25c6-4517-8020-d489bbc80895',
    musicbrainz_releasegroupid: '7bc30a72-6243-306a-92f5-20f2aa07e9a4',
  })
  tags = await driver.readTags(file)
  assert.equal(tags.album, 'Room Service')
  assert.equal(tags.albumartist, 'Bryan Adams')
  assert.equal(tags.date, '2004-09-10')
  assert.equal(tags.label, 'Badams Music Limited')
  assert.equal(tags.musicbrainz_releaseid, 'b9d27306-25c6-4517-8020-d489bbc80895')
  assert.equal(tags.musicbrainz_releasegroupid, '7bc30a72-6243-306a-92f5-20f2aa07e9a4')
  assert.equal(tags.musicbrainz_recordingid, 'new-id')
  assert.equal(tags.tracktotal, '10')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb } from '../../db.js'
import { readConfig } from '../../config.js'
import { initDrivers, driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { refetchAlbums } from '../refetchAlbums.js'

test('automatic refetch reports threshold skips and applies a match when the threshold is lowered', async t => {
  const exec = promisify(execFile)
  const ffmpeg = process.env.TEST_FFMPEG ?? 'ffmpeg'
  const atomic = process.env.TEST_ATOMIC_PARSLEY ?? 'AtomicParsley'
  try { await exec(ffmpeg, ['-version']); await exec(atomic, ['--version']) } catch {
    t.skip('ffmpeg and AtomicParsley are required')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'gt-auto-refetch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  const file = join(dir, 'track.m4a')
  await exec(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', file])
  initDrivers({ AtomicParsley: atomic })
  const driver = driverFor(file)
  await driver.writeTags(file, { artist: 'Artist', albumartist: 'Artist', album: 'Album', title: 'Song', date: '1999' })
  await rescanFile(file, driver)
  const db = getDb()
  t.after(() => db.close())
  db.prepare('INSERT INTO track_tag_prefs (path, tag_key) VALUES (?, ?)').run(file, 'date')
  const score = 95
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (input) => {
    const url = String(input)
    // The second release scores lower: two releases tied at the top score
    // are ambiguous and are left for a manual choice.
    if (url.includes('/release?query=')) return Response.json({ releases: [['release-id', score], ['second-release-id', score - 20]].map(([id, s]) => ({
      id, title: 'Album', score: s,
      'artist-credit': [{ artist: { name: 'Artist' } }], media: [{ 'track-count': 1 }],
    })) })
    if (url.includes('/release/release-id?')) return Response.json({
      id: 'release-id', title: 'Album', date: '2000',
      'artist-credit': [{ artist: { name: 'Artist' } }], media: [{ 'track-count': 1 }],
    })
    throw new Error(`Unexpected request: ${url}`)
  }
  const config = await readConfig()
  const events: import('../refetchAlbums.js').RefetchEvent[] = []
  const skipped = await refetchAlbums([file], config, event => events.push(event), false, 95)
  assert.equal(skipped[0].nSkipped, 1)
  assert.ok(events.some(event => 'status' in event && event.status === 'skipped' && event.message === 'No search score above 95%'))
  assert.equal((await driver.readTags(file)).musicbrainz_releaseid, undefined)
  const applied = await refetchAlbums([file], config, () => {}, false, 90)
  assert.equal(applied[0].nWritten, 1)
  const tags = await driver.readTags(file)
  assert.equal(tags.musicbrainz_releaseid, 'release-id')
  assert.equal(tags.date, '1999')
})

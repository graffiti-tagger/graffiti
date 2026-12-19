import { test } from 'node:test'
import assert from 'node:assert/strict'
import { differingTags } from '../tagAudit.js'
import { auditTags } from '../tagAudit.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDrivers, driverFor } from '../../drivers/index.js'
import { getDb } from '../../db.js'
import { rescanFile } from '../../scanner.js'
import { queryEvents } from '../../eventLog.js'

test('tag audit reports missing, changed and incomplete multi-value tags', () => {
  assert.deepEqual(differingTags(
    { title: 'Title', genre: ['Rock', 'Pop'], label: 'Label', artist: 'Artist' },
    { title: 'Title', genre: ['Rock'], label: 'Other', extra: 'preserved' },
  ), ['genre', 'label', 'artist'])
  assert.deepEqual(differingTags({ genre: ['Rock'] }, { genre: 'Rock' }), [])
})

test('audit is read-only and repair writes and verifies stored tags', async t => {
  const exec = promisify(execFile)
  const ffmpeg = process.env.TEST_FFMPEG ?? 'ffmpeg'
  const atomic = process.env.TEST_ATOMIC_PARSLEY ?? 'AtomicParsley'
  try { await exec(ffmpeg, ['-version']); await exec(atomic, ['--version']) } catch {
    t.skip('ffmpeg and AtomicParsley are required')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'gt-tag-audit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  const file = join(dir, 'track.m4a')
  await exec(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', file])
  initDrivers({ AtomicParsley: atomic })
  const driver = driverFor(file)
  await driver.writeTags(file, { title: 'On disk', musicbrainz_releaseid: 'disk-id' })
  await rescanFile(file, driver)
  getDb().prepare('UPDATE tracks SET tags_json = ? WHERE path = ?').run(
    JSON.stringify({ title: 'In database', musicbrainz_releaseid: 'db-id' }), file,
  )
  const scan = await auditTags()
  assert.deepEqual(scan[0].differing, ['title', 'musicbrainz_releaseid'])
  assert.equal((await driver.readTags(file)).title, 'On disk')
  const repaired = await auditTags([file], true)
  assert.deepEqual(repaired, [{ path: file, differing: [] }])
  const event = queryEvents(getDb(), { source: 'tags' }).events.find(e => e.path === file)
  assert.match(event!.message, /repaired/)
  assert.deepEqual(event!.details?.keys, ['title', 'musicbrainz_releaseid'])
  assert.equal((await driver.readTags(file)).musicbrainz_releaseid, 'db-id')
  assert.deepEqual((await auditTags())[0].differing, [])
})

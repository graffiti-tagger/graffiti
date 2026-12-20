import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, hasBin, makeSilentFlac } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../../drivers/CliTagDriver.js'
import { initDrivers } from '../../drivers/index.js'
import { getDb } from '../../db.js'
import { queryEvents } from '../../eventLog.js'
import { removeIgnoredTags } from '../removeIgnoredTags.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-remove-ignored-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
after(() => getDb().close())

test('ignored tags are removed from the files, not set to empty, and the run is in the event log', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const driver = new CliTagDriver({ metaflac: BINS.metaflac })
  const a = join(dir, 'a.flac')
  const b = join(dir, 'b.flac')
  const broken = join(dir, 'broken.flac')
  await makeSilentFlac(a)
  await makeSilentFlac(b)
  await writeFile(broken, 'not a flac file')
  await driver.writeTags(a, { title: 'One', mood: 'Happy', initialkey: 'Am' })
  await driver.writeTags(b, { title: 'Two' })

  const progress: number[] = []
  const before = queryEvents(getDb(), { limit: 1 }).events[0]?.id ?? 0
  const result = await removeIgnoredTags([a, b, broken], ['mood', 'key'], done => progress.push(done))

  assert.deepEqual(result, { total: 3, changed: 1, failed: 1 })
  assert.deepEqual(progress, [1, 2, 3])
  const tags = await driver.readTags(a)
  assert.equal('mood' in tags, false, 'MOOD is gone, not MOOD=')
  assert.equal('initialkey' in tags, false, 'the file name of a logical key is removed too')
  assert.equal(tags.title, 'One')
  assert.equal((await driver.readTags(b)).title, 'Two')

  const events = queryEvents(getDb(), { source: 'tags', limit: 50 }).events.filter(e => e.id > before)
  assert.ok(events.some(e => e.level === 'info' && /Removing ignored tags from 3 file/.test(e.message)), 'start event')
  assert.ok(events.some(e => e.level === 'warn' && e.path === broken), 'a warning for the file that failed')
  assert.ok(events.some(e => e.level === 'warn' && /removed from 1 file.*1 failed/.test(e.message)), 'summary event')
  // The database row is refreshed from the file
  const row = getDb().prepare('SELECT tags_json FROM tracks WHERE path = ?').get(a) as { tags_json: string }
  assert.equal('mood' in JSON.parse(row.tags_json), false)
})

test('an ignored tag under another name is removed, and the standard field stays', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const driver = new CliTagDriver({ metaflac: BINS.metaflac })
  const f = join(dir, 'both.flac')
  await makeSilentFlac(f)
  await driver.writeTags(f, { musicbrainz_recordingid: 'new', 'name:musicbrainz_recordingid': 'old' })

  const result = await removeIgnoredTags([f], ['name:musicbrainz_recordingid'])
  assert.deepEqual(result, { total: 1, changed: 1, failed: 0 })
  const tags = await driver.readTags(f)
  assert.equal(tags['name:musicbrainz_recordingid'], undefined)
  assert.equal(tags.musicbrainz_recordingid, 'new')
})

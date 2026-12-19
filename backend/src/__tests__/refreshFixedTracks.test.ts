import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, hasBin, makeSilentFlac } from './helpers.js'
import { CliTagDriver } from '../drivers/CliTagDriver.js'
import { initDrivers } from '../drivers/index.js'
import { getDb, getTrackByPath } from '../db.js'
import { refreshFixedTracks, rescanFile } from '../scanner.js'
import { queryEvents } from '../eventLog.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-refresh-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
const db = getDb() // one connection for the file
after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

test('after Fix rewrites a file, its database row shows the new tags', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const driver = new CliTagDriver({ metaflac: BINS.metaflac })

  const file = join(dir, 'track.flac')
  await makeSilentFlac(file)
  await driver.writeTags(file, { title: 'Old title', album: 'Old album' })
  await rescanFile(file, driver)
  assert.equal(getTrackByPath(db, file)?.title, 'Old title')

  // What the Fix pipeline does to the file
  await driver.writeTags(file, { title: 'New title', album: 'New album' })
  await refreshFixedTracks([file])

  const row = getTrackByPath(db, file)
  assert.equal(row?.title, 'New title')
  assert.equal(row?.album, 'New album')
  assert.equal(JSON.parse(row?.tags_json ?? '{}').title, 'New title',
    'stale tags_json would let Tag Audit "Repair" write the old tags back')
})

test('a file that cannot be refreshed is reported in the event log', async () => {
  initDrivers({ metaflac: BINS.metaflac })
  const missing = join(dir, 'gone.flac')
  await refreshFixedTracks([missing])
  const event = queryEvents(db, { source: 'library' }).events.find(e => e.path === missing)
  assert.equal(event?.level, 'warn')
  assert.match(event!.message, /not refreshed/)
})

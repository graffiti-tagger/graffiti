import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac } from '../../__tests__/helpers.js'
import { getDb, getTrackByPath } from '../../db.js'
import { readConfig } from '../../config.js'
import { queryEvents } from '../../eventLog.js'
import { initDrivers, driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { refetchAlbums, logRefetchEvent, groupByAlbum, type RefetchEvent } from '../refetchAlbums.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-refetch-writes-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
const db = getDb()
after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

// An album of real FLAC files tagged with a release ID, scanned into the
// database. The files listed in `broken` are then overwritten with junk, so
// writing tags to them fails.
async function album(name: string, tracks: number, broken: number[]): Promise<string[]> {
  const folder = join(dir, name)
  await mkdir(folder)
  const paths: string[] = []
  for (let i = 0; i < tracks; i++) {
    const p = join(folder, `${i + 1}.flac`)
    await makeSilentFlac(p)
    const driver = driverFor(p)
    await driver.writeTags(p, { artist: 'Artist', albumartist: 'Artist', album: name, title: `Song ${i + 1}`, musicbrainz_releaseid: 'rel' })
    await rescanFile(p, driver)
    paths.push(p)
  }
  for (const i of broken) await writeFile(paths[i], 'not a flac file')
  return paths
}

function mockMusicBrainz(t: import('node:test').TestContext) {
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = String(input)
    if (url.includes('/release/rel?')) return Response.json({
      id: 'rel', title: 'Album', date: '2001', 'artist-credit': [{ artist: { name: 'Artist' } }],
    })
    if (url.includes('coverartarchive.org')) return new Response(null, { status: 404 })
    throw new Error(`Unexpected request: ${url}`)
  })
}

async function run(paths: string[]) {
  const events: RefetchEvent[] = []
  const results = await refetchAlbums(paths, await readConfig(), e => { events.push(e); logRefetchEvent(e, false) }, false)
  const albumEvents = events.filter(e => 'phase' in e && e.phase === 'album' && e.status !== 'running') as Extract<RefetchEvent, { phase: 'album' }>[]
  const writeStep = events.filter(e => 'step' in e && e.step === 'write' && e.path === paths[0] && e.status !== 'running').at(-1)
  const logged = queryEvents(db, { source: 'refetch' }).events.filter(e => e.path === paths[0] || e.path === join(paths[0], '..'))
  return { result: results[0], events, albumEvents, writeStep, logged }
}

test('an album where every write failed is reported as an error', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const paths = await album('All Failed', 2, [0, 1])
  mockMusicBrainz(t)
  const { result, events, albumEvents, writeStep, logged } = await run(paths)

  assert.equal(result.nWritten, 0)
  assert.equal(result.nSkipped, 2)
  assert.equal(result.error, 'No files written: 2 of 2 failed')
  assert.equal(writeStep && 'status' in writeStep ? writeStep.status : undefined, 'error')
  assert.ok(!events.some(e => 'phase' in e && e.phase === 'done'), 'no done event for an album with nothing written')
  assert.deepEqual(albumEvents.map(e => e.status), ['error'])
  assert.match(albumEvents[0].message ?? '', /No files written: 2 of 2 failed/)
  const entry = logged.find(e => e.level === 'error')
  assert.ok(entry, 'an error is logged')
  assert.match(entry.message, /All Failed.*No files written: 2 of 2 failed/)
  assert.equal((entry.details?.failed as unknown[] | undefined)?.length, 2)
  assert.ok(!logged.some(e => e.level === 'info'), 'no success entry')
})

test('an album where some writes failed is a warning with counts', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const paths = await album('Some Failed', 3, [1])
  mockMusicBrainz(t)
  const { result, events, albumEvents, writeStep, logged } = await run(paths)

  assert.equal(result.nWritten, 2)
  assert.equal(result.nSkipped, 1)
  assert.equal(writeStep && 'status' in writeStep ? writeStep.status : undefined, 'warn')
  assert.ok(events.some(e => 'phase' in e && e.phase === 'done'))
  assert.deepEqual(albumEvents.map(e => e.status), ['warn'])
  assert.match(albumEvents[0].message ?? '', /2 of 3 files written; 1 failed/)
  assert.equal((await driverFor(paths[0]).readTags(paths[0])).album, 'Album')
  const entry = logged.find(e => e.level === 'warn')
  assert.ok(entry, 'a warning is logged')
  assert.match(entry.message, /Some Failed.*2 of 3 files written; 1 failed/)
  assert.deepEqual((entry.details?.failed as { path: string }[]).map(f => f.path), [paths[1]])
  assert.ok(!logged.some(e => e.level === 'info'), 'no success entry')
})

test('an album where every write succeeded is logged as done', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const paths = await album('All Written', 2, [])
  mockMusicBrainz(t)
  const { result, albumEvents, writeStep, logged } = await run(paths)

  assert.equal(result.nWritten, 2)
  assert.equal(writeStep && 'status' in writeStep ? writeStep.status : undefined, 'ok')
  assert.deepEqual(albumEvents.map(e => e.status), ['done'])
  assert.ok(logged.some(e => e.level === 'info' && /2 written, 0 skipped/.test(e.message)))
  assert.ok(!logged.some(e => e.level === 'warn' || e.level === 'error'))
})

test('Picard-named IDs in a FLAC file steer manual refetch', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const folder = join(dir, 'Picard')
  await mkdir(folder)
  const byGroup = join(folder, '1.flac')
  const byRelease = join(folder, 'other', '1.flac')
  await mkdir(join(folder, 'other'))
  for (const [p, tags] of [
    [byGroup, ['MUSICBRAINZ_RELEASEGROUPID=rg-b']],
    [byRelease, ['MUSICBRAINZ_ALBUMID=stored']],
  ] as const) {
    await makeSilentFlac(p)
    await execFileP(BINS.metaflac, ['--set-tag=ARTIST=Artist', '--set-tag=ALBUMARTIST=Artist', '--set-tag=ALBUM=Album', ...tags.map(tag => `--set-tag=${tag}`), p])
    await rescanFile(p, driverFor(p))
  }
  const [groupRow] = groupByAlbum([getTrackByPath(db, byGroup)!])
  assert.deepEqual(groupRow.releaseGroupIds, ['rg-b'])
  const [releaseRow] = groupByAlbum([getTrackByPath(db, byRelease)!])
  assert.deepEqual(releaseRow.releaseIds, ['stored'])

  const fetched: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = String(input)
    if (url.includes('/release?query=')) return Response.json({ releases: ['a', 'b'].map(id => ({
      id, title: 'Album', score: 100, 'release-group': { id: `rg-${id}` },
      'artist-credit': [{ artist: { name: 'Artist' } }], media: [{ 'track-count': 1 }],
    })) })
    const m = url.match(/\/release\/([^?]+)\?/)
    if (m) { fetched.push(m[1]); return Response.json({ id: m[1], title: 'Album', 'artist-credit': [{ artist: { name: 'Artist' } }] }) }
    if (url.includes('coverartarchive.org')) return new Response(null, { status: 404 })
    throw new Error(`Unexpected request: ${url}`)
  })
  await refetchAlbums([byGroup], await readConfig(), () => {}, true)
  await refetchAlbums([byRelease], await readConfig(), () => {}, true)
  assert.deepEqual(fetched, ['b', 'stored'])
})

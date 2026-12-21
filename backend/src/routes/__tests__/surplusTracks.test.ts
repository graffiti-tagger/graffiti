// Missing and surplus tracks through the routes, on real files: the issues,
// keeping a surplus file, and moving one out to the holding folder.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { libraryRoutes } from '../library.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getTrackByPath, queryTracks, getHealthSummary } from '../../db.js'
import { healthPolicy } from '../../pipeline/health.js'
import { driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { listIgnores, ANY_INSTANCE } from '../../healthIgnores.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('surplus')
after(env.cleanup)

const post = (url: string, payload: unknown) => ({ method: 'POST' as const, url, payload: payload as object })
const exists = (p: string) => access(p).then(() => true, () => false)
const dir = () => join(env.library, 'Morning Glory', 'Watching')
const tags = (n: number, total: number, release: string, year: string) => ({
  title: `Song ${n}`, artist: 'Morning Glory', albumartist: 'Morning Glory', album: 'The Whole World Is Watching',
  tracknumber: `${n}/${total}`, date: year, musicbrainz_albumid: release,
})

beforeEach(async () => {
  const config = await readConfig()
  await writeConfig({ ...config, tagSettings: { title: 'mandatory' }, healthChecks: undefined, duplicatesFolder: '.graffiti-duplicates' })
  getDb().prepare('DELETE FROM tracks').run()
  getDb().prepare('DELETE FROM health_ignores').run()
  await rm(env.library, { recursive: true, force: true })
  await mkdir(env.library, { recursive: true })
})

/** Three tracks of the 2007 release and one of the 2003 release, in one folder. */
async function mixed() {
  const files = []
  for (const n of [1, 2, 3]) files.push(await flacFile(join(dir(), `0${n} Song ${n}.flac`), tags(n, 3, 'rel-2007', '2007')))
  // Another title, so it is not also a copy of 02 Song 2 (the duplicates check)
  const old = await flacFile(join(dir(), '02 Song 2 (2003).flac'), { ...tags(2, 5, 'rel-2003', '2003'), title: 'Song 2 (demo)' })
  return { files, old, all: [...files, old] }
}

const issuesOf = async (app: Awaited<ReturnType<typeof routeApp>>, paths: string[], ignored = false) =>
  (await app.inject(post('/api/library/health-issues', ignored ? { paths, ignored } : { paths }))).json()

test('a mixed folder: the surplus file is named, with the mix, and each file\'s choices', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const data = await issuesOf(app, a.all)
  const surplus = data.issues.find((i: { key: string }) => i.key === 'surplus_tracks')
  assert.equal(surplus.missing, 1)
  assert.equal(surplus.label, 'Surplus tracks')
  assert.equal(surplus.album, true, 'an album check, so it can be ignored on the album')
  assert.equal(surplus.detail, '3 files from the 2007 3-track release, 1 from the 2003 5-track release')
  assert.deepEqual(data.fixes.find((g: { fix: string }) => g.fix === 'surplus').actions, ['keep_surplus', 'move_surplus', 'retag_surplus', 'split_releases'])
  const file = data.tracks.find((x: { key: string }) => x.key === 'surplus_tracks')
  assert.equal(file.path, a.old)
  assert.match(file.detail, /From the 2003 5-track release/)
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 1)
})

test('keep it: the file stays and the album passes; un-ignore brings it back', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const kept = await app.inject(post('/api/library/health-ignores', { paths: [a.old], key: 'surplus_tracks', reason: 'Bonus take' }))
  assert.deepEqual(kept.json(), { ignored: 1 })
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 0)
  const policy = healthPolicy(await readConfig())
  assert.equal(queryTracks(getDb(), { conditions: [{ key: '', op: 'unhealthy' }], policy }).total, 0, 'the Grid preset agrees')
  const shown = await issuesOf(app, a.all, true)
  assert.deepEqual(shown.ignored.map((i: { key: string; reasons: string[] }) => [i.key, i.reasons]), [['surplus_tracks', ['Bonus take']]])

  await app.inject(post('/api/library/health-ignores/remove', { paths: [a.old], key: 'surplus_tracks' }))
  assert.equal(getHealthSummary(getDb(), policy).albumsWithIssues, 1)
})

test('ignore always: the album passes whatever surplus files come, and keeps the ignore when renamed', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const res = await app.inject(post('/api/library/health-ignores', { paths: a.all, key: 'surplus_tracks', reason: 'Split from a box set', always: true }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), { ignored: 1 })
  assert.deepEqual(listIgnores(getDb()).map(r => [r.scope, r.fingerprint]), [['album', ANY_INSTANCE]])
  const summary = async () => (await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues
  assert.equal(await summary(), 0)

  // Another file of the old release joins the folder; then a rescan of all
  const more = await flacFile(join(dir(), '04 Song 4 (2003).flac'), { ...tags(4, 5, 'rel-2003', '2003'), title: 'Song 4 (demo)' })
  for (const p of [...a.all, more]) await rescanFile(p, driverFor(p))
  assert.equal(await summary(), 0)
  const shown = await issuesOf(app, [...a.all, more], true)
  assert.deepEqual(shown.issues.filter((i: { key: string }) => i.key === 'surplus_tracks'), [])
  assert.deepEqual(shown.ignored.map((i: { key: string; reasons: string[] }) => [i.key, i.reasons]), [['surplus_tracks', ['Split from a box set']]])
  assert.equal(shown.ignored[0].album, true)

  // A write renames the album: the ignore goes with it
  for (const p of [...a.all, more]) {
    await driverFor(p).writeTags(p, { album: 'Watching (Box Set Disc 1)' })
    await rescanFile(p, driverFor(p))
  }
  assert.equal(getTrackByPath(getDb(), more)!.album, 'Watching (Box Set Disc 1)')
  assert.deepEqual(listIgnores(getDb()).map(r => r.target), ['Morning Glory\u0000Watching (Box Set Disc 1)'])
  assert.equal(await summary(), 0)

  // Un-ignore: it counts again
  const removed = await app.inject(post('/api/library/health-ignores/remove', { paths: a.all, key: 'surplus_tracks' }))
  assert.deepEqual(removed.json(), { removed: 1 })
  assert.equal(await summary(), 1)
})

test('move out: only once confirmed, to the holding folder; the index and Health follow', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  badRequest(await app.inject(post('/api/library/surplus/move', { paths: [a.old] })))
  assert.match(badRequest(await app.inject(post('/api/library/surplus/move', { paths: [a.files[0]], confirmed: true }))), /Not a surplus track/)
  assert.ok(await exists(a.files[0]))

  const res = await app.inject(post('/api/library/surplus/move', { paths: [a.old], confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  const to = join(env.library, '.graffiti-duplicates', 'Morning Glory', 'Watching', '02 Song 2 (2003).flac')
  assert.deepEqual(res.json(), { moved: [{ path: a.old, to }], errors: [] })
  assert.ok(await exists(to))
  assert.ok(!(await exists(a.old)))
  assert.equal(getTrackByPath(getDb(), a.old), undefined)
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 0)
})

test('missing tracks: information, named by number', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const one = await flacFile(join(dir(), '01.flac'), tags(1, 4, 'rel-2007', '2007'))
  const three = await flacFile(join(dir(), '03.flac'), tags(3, 4, 'rel-2007', '2007'))
  const data = await issuesOf(app, [one, three])
  const missing = data.issues.find((i: { key: string }) => i.key === 'missing_tracks')
  assert.equal(missing.detail, 'Missing 2 of 4: tracks 2, 4')
  assert.deepEqual(missing.actions, [])
  // Turned off, it is not checked
  const config = await readConfig()
  await writeConfig({ ...config, healthChecks: { album: { missing_tracks: { enabled: false } } } })
  assert.equal((await issuesOf(app, [one, three])).issues.some((i: { key: string }) => i.key === 'missing_tracks'), false)
})

const plain = (title: string, num: string, album = 'A') => ({ title, artist: 'X', albumartist: 'X', album, tracknumber: num, musicbrainz_albumid: 'rel-1' })

test('move out: each file is checked again just before it goes; one no longer surplus stays', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const d = join(env.library, 'X', 'A')
  // A disc of 3 with four files: two numbered 1 and two numbered 2. Once one
  // goes, three files are left for three tracks: the other is not surplus.
  await flacFile(join(d, '01 a.flac'), plain('Alpha', '1/3'))
  const b1 = await flacFile(join(d, '01 a take.flac'), plain('Alpha take', '1/3'))
  await flacFile(join(d, '02 b.flac'), plain('Beta', '2/3'))
  const b2 = await flacFile(join(d, '02 b take.flac'), plain('Beta take', '2/3'))
  const app = await routeApp(libraryRoutes)
  const res = await app.inject(post('/api/library/surplus/move', { paths: [b1, b2], confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().moved.map((m: { path: string }) => m.path), [b1])
  assert.match(res.json().errors[0].error, /Not a surplus track/)
  assert.ok(await exists(b2))
})

test('move out never leaves an album with no files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const d = join(env.library, 'X', 'A')
  const a = await flacFile(join(d, '01 a.flac'), plain('Alpha', '1/1'))
  const b = await flacFile(join(d, '01 a take.flac'), plain('Alpha take', '1/1'))
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/surplus/move', { paths: [a, b], confirmed: true }))), /no files/)
  assert.ok(await exists(a) && await exists(b))
})

test('a disc numbered on from the one before is not surplus: nothing moves', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const d = join(env.library, 'X', 'A Disc 2')
  const files = []
  for (const [n, title] of [[11, 'Kilo'], [12, 'Lima'], [13, 'Mike']] as const) files.push(await flacFile(join(d, `${n}.flac`), plain(title, `${n}/10`, 'A (Disc 2)')))
  const app = await routeApp(libraryRoutes)
  assert.equal((await app.inject(post('/api/library/surplus/move', { paths: files, confirmed: true }))).statusCode, 400)
  for (const f of files) assert.ok(await exists(f))
})

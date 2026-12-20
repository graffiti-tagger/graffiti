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
  assert.equal(surplus.detail, '3 files from the 2007 3-track release, 1 from the 2003 5-track release')
  assert.deepEqual(data.fixes.find((g: { fix: string }) => g.fix === 'surplus').actions, ['keep_surplus', 'move_surplus', 'retag_surplus'])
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

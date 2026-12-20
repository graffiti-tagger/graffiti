// Library routes, on real FLAC files in a temp library.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { libraryRoutes } from '../library.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getTrackByPath } from '../../db.js'
import { driverFor } from '../../drivers/index.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('library')
after(env.cleanup)

const post = (url: string, payload?: unknown) => ({ method: 'POST' as const, url, ...(payload === undefined ? {} : { payload: payload as object }) })
const albumDir = join(env.library, 'Band', 'Record')
const tags = (n: number) => ({ title: `Song ${n}`, artist: 'Band', albumartist: 'Band', album: 'Record', tracknumber: String(n), date: '2001' })

test('scan indexes the library; tracks, tree and albums read the index', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  await flacFile(join(albumDir, '01.flac'), tags(1))
  await flacFile(join(albumDir, '02.flac'), tags(2))
  getDb().prepare('DELETE FROM tracks').run()

  const scan = await app.inject(post('/api/library/scan'))
  assert.equal(scan.statusCode, 200)
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n, 2)

  const all = (await app.inject({ url: '/api/library/tracks' })).json()
  assert.equal(all.total, 2)
  assert.equal(all.limit, null)
  const page = (await app.inject({ url: `/api/library/tracks?limit=1&offset=1&sortKey=title&sortDir=desc&filters=${encodeURIComponent('{"album":"rec"}')}` })).json()
  assert.deepEqual(page.tracks.map((r: { title: string }) => r.title), ['Song 1'])
  assert.equal(page.total, 2)

  const tree = (await app.inject({ url: '/api/library/tree' })).json()
  assert.equal(tree[0].albums[0].tracks.length, 2)
  const albums = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json()
  assert.equal(albums.total, albums.albums.length)
})

test('library queries refuse invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject({ url: '/api/library/tracks?limit=ten' })), /limit must match pattern/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tracks?offset=-1' })), /offset must match pattern/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tracks?sortDir=up' })), /sortDir/)
  assert.match(badRequest(await app.inject({ url: '/api/library/albums' })), /unhealthy/)
  assert.match(badRequest(await app.inject({ url: '/api/library/albums?unhealthy=0' })), /unhealthy must be equal to constant/)
})

test('rebuild runs as a job; its status shows the result', async () => {
  const app = await routeApp(libraryRoutes)
  const res = await app.inject(post('/api/library/rebuild'))
  assert.equal(res.statusCode, 202)
  const { jobId } = res.json()
  let status
  for (let i = 0; i < 100; i++) {
    status = (await app.inject({ url: '/api/library/rebuild/status' })).json()
    if (!status.running) break
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal(status.jobId, jobId)
  assert.equal(status.status, 'done')
})

test('scan and rebuild refuse without a library folder', async () => {
  const config = await readConfig()
  const app = await routeApp(libraryRoutes, { config: async () => ({ ...config, libraryPath: '' }) })
  assert.match(badRequest(await app.inject(post('/api/library/scan'))), /Library path not configured/)
  assert.match(badRequest(await app.inject(post('/api/library/rebuild'))), /Library path not configured/)
})

test('path review lists misplaced files and moves them', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const misplaced = await flacFile(join(env.library, 'loose.flac'), tags(3))
  const app = await routeApp(libraryRoutes)
  const review = (await app.inject({ url: '/api/library/path-review' })).json()
  const move = review.results.find((r: { path: string }) => r.path === misplaced)
  assert.ok(move?.destination.startsWith(albumDir), JSON.stringify(review))

  const res = await app.inject(post('/api/library/path-review', { moves: [{ path: misplaced, destination: move.destination }] }))
  assert.equal(res.statusCode, 200)
  await access(move.destination)
  await assert.rejects(access(misplaced))
})

test('path review refuses invalid moves', async () => {
  const app = await routeApp(libraryRoutes)
  const p = join(env.library, 'x.flac')
  assert.match(badRequest(await app.inject(post('/api/library/path-review', { moves: [] }))), /moves must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject(post('/api/library/path-review', { moves: [{ path: p }] }))), /destination/)
  assert.equal(badRequest(await app.inject(post('/api/library/path-review', { moves: [{ path: p, destination: p }, { path: p, destination: p }] }))), 'moves must contain unique paths and reviewed destinations')
})

test('audit-tags compares the index with the files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(albumDir, '04.flac'), tags(4))
  await driverFor(file).writeTags(file, { title: 'Changed behind our back' })
  const app = await routeApp(libraryRoutes)
  const one = (await app.inject(post('/api/library/audit-tags', { paths: [file] }))).json()
  assert.deepEqual(one.results.map((r: { path: string; differing: string[] }) => [r.path, r.differing]), [[file, ['title']]])
  // No body: the whole library
  const all = await app.inject(post('/api/library/audit-tags'))
  assert.equal(all.statusCode, 200)
  assert.ok(all.json().results.length >= 1)
})

test('audit-tags refuses invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/audit-tags', { paths: 'all' }))), /paths must be array/)
  assert.equal(badRequest(await app.inject(post('/api/library/audit-tags', { repair: true }))), 'paths required for repair')
  assert.match(badRequest(await app.inject(post('/api/library/audit-tags', { repair: 'yes' }))), /repair must be boolean/)
})

test('recompute-health and health-issues', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(albumDir, '05.flac'), { title: 'No genre' })
  const config = await readConfig()
  await writeConfig({ ...config, tagSettings: { ...config.tagSettings, genre: 'mandatory' } })
  const app = await routeApp(libraryRoutes)
  const recompute = (await app.inject(post('/api/library/recompute-health'))).json()
  assert.ok(recompute.updated >= 1)
  const issues = (await app.inject(post('/api/library/health-issues', { paths: [file] }))).json()
  assert.equal(issues.total, 1)
  assert.deepEqual(issues.issues.find((i: { key: string }) => i.key === 'genre'), { key: 'genre', missing: 1, total: 1 })
  assert.deepEqual((await app.inject(post('/api/library/health-issues', { paths: [] }))).json().total, 0)
})

test('health-issues refuses invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/health-issues', {}))), /paths/)
  assert.match(badRequest(await app.inject(post('/api/library/health-issues', { paths: [1] }))), /paths\/0 must be string/)
})

test('delete removes library files and refuses others', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(albumDir, '06.flac'), tags(6))
  const app = await routeApp(libraryRoutes)
  const res = (await app.inject(post('/api/library/delete', { paths: [file] }))).json()
  assert.deepEqual(res.deleted, [file])
  await assert.rejects(access(file))
  assert.equal(getTrackByPath(getDb(), file), undefined)

  const outside = join(env.dir, 'outside.flac')
  await writeFile(outside, '')
  assert.equal((await app.inject(post('/api/library/delete', { paths: [outside] }))).statusCode, 403)
  await access(outside)
})

test('delete refuses invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/delete', { paths: [] }))), /paths must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject(post('/api/library/delete', {}))), /paths/)
})

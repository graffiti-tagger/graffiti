// Ignoring a health issue through the routes, on real files: it stops
// counting, shows again when asked, survives a rescan and follows a move.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { libraryRoutes } from '../library.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getTrackByPath } from '../../db.js'
import { driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { listIgnores } from '../../healthIgnores.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest, finishedJob } from './routeHelpers.js'

const env = await setupEnv('health-ignores')
after(env.cleanup)

const post = (url: string, payload: unknown) => ({ method: 'POST' as const, url, payload: payload as object })
const tags = (n: number, title: string, extra: Record<string, string> = {}) =>
  ({ title, artist: 'Band', albumartist: 'Band', album: 'Live', tracknumber: String(n), date: '2001', ...extra })

beforeEach(async () => {
  const config = await readConfig()
  await writeConfig({ ...config, tagSettings: { title: 'mandatory', genre: 'mandatory' }, healthChecks: undefined })
  getDb().prepare('DELETE FROM tracks').run()
  getDb().prepare('DELETE FROM health_ignores').run()
  await rm(env.library, { recursive: true, force: true })
  await mkdir(env.library, { recursive: true })
})

async function album() {
  const dir = join(env.library, 'Band', 'Live (2001)')
  const noGenre = await flacFile(join(dir, '01 - Intro.flac'), tags(1, 'Intro'))
  const rock = await flacFile(join(dir, '02 - Song.flac'), tags(2, 'Song', { genre: 'Rock' }))
  return { noGenre, rock, paths: [noGenre, rock] }
}

test('an ignored issue stops counting, and shows again muted when asked for', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 1)

  const res = await app.inject(post('/api/library/health-ignores', { paths: a.paths, key: 'genre', reason: 'An intro has no genre' }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), { ignored: 1 })

  const summary = (await app.inject({ url: '/api/library/health-summary' })).json()
  assert.equal(summary.albumsWithIssues, 0)
  assert.equal(summary.passing, 2)
  assert.deepEqual((await app.inject({ url: '/api/library/albums?unhealthy=1' })).json().albums, [])

  const shown = (await app.inject({ url: '/api/library/albums?unhealthy=1&paths=1&ignored=1' })).json().albums
  assert.equal(shown.length, 1)
  assert.deepEqual(shown[0].paths.sort(), [...a.paths].sort())

  const issues = (await app.inject(post('/api/library/health-issues', { paths: a.paths }))).json()
  assert.deepEqual(issues.issues, [])
  assert.equal(issues.ignored, undefined, 'ignored issues only when asked for')
  const withIgnored = (await app.inject(post('/api/library/health-issues', { paths: a.paths, ignored: true }))).json()
  assert.equal(withIgnored.ignored.length, 1)
  const [ig] = withIgnored.ignored
  assert.equal(ig.key, 'genre')
  assert.equal(ig.album, undefined, 'a track check is not an album check')
  assert.equal(ig.missing, 1)
  assert.deepEqual(ig.reasons, ['An intro has no genre'])
  assert.equal(typeof ig.since, 'number')
})

test('the ignore survives a rescan and follows the file when organize moves it', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  await app.inject(post('/api/library/health-ignores', { paths: [a.noGenre], key: 'genre' }))

  await rescanFile(a.noGenre, driverFor(a.noGenre))
  assert.equal(getTrackByPath(getDb(), a.noGenre)!.health_score, 100)
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 0)

  // The template puts the track elsewhere: organize moves it
  const config = await readConfig()
  await writeConfig({ ...config, pathTemplate: '%albumartist%/%album%/%tracknumber% %title%.%extension%' })
  const review = (await app.inject({ url: '/api/library/path-review' })).json().results as Array<{ path: string; destination?: string }>
  const moves = review.filter(r => r.destination).map(r => ({ path: r.path, destination: r.destination! }))
  assert.equal(moves.length, 2)
  await finishedJob(await app.inject(post('/api/library/path-review', { moves })))
  const moved = moves.find(m => m.path === a.noGenre)!.destination
  assert.deepEqual(listIgnores(getDb()).map(r => r.target), [moved])
  assert.equal(getTrackByPath(getDb(), moved)!.health_score, 100)
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 0)
})

test('un-ignore brings the issue back; bad requests are refused', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  await app.inject(post('/api/library/health-ignores', { paths: a.paths, key: 'genre' }))
  const res = await app.inject(post('/api/library/health-ignores/remove', { paths: a.paths, key: 'genre' }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), { removed: 1 })
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 1)
  assert.ok(getTrackByPath(getDb(), a.noGenre)!.health_score! < 100)

  badRequest(await app.inject(post('/api/library/health-ignores', { paths: a.paths })))
  badRequest(await app.inject(post('/api/library/health-ignores', { paths: a.paths, key: '' })))
  badRequest(await app.inject(post('/api/library/health-ignores', { paths: a.paths, key: 'genre', reason: 'x'.repeat(2000) })))
})

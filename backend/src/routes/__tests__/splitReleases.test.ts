// Splitting a folder that mixes releases into one folder per release, through
// the routes, on real files: the preview, the moves, folder files, a name
// already taken, and a path template that gives both releases one folder.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readdir, readFile, rm, writeFile, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { libraryRoutes } from '../library.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getTrackByPath } from '../../db.js'
import { listIgnores } from '../../healthIgnores.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('split')
after(env.cleanup)

const post = (url: string, payload: unknown) => ({ method: 'POST' as const, url, payload: payload as object })
const exists = (p: string) => access(p).then(() => true, () => false)
const artist = () => join(env.library, 'Morning Glory')
const source = () => join(artist(), 'Watching')
const tags = (n: number, total: number, release: string, year: string, title = `Song ${n}`) => ({
  title, artist: 'Morning Glory', albumartist: 'Morning Glory', album: 'The Whole World Is Watching',
  tracknumber: `${n}/${total}`, date: year, musicbrainz_albumid: release,
})
const YEAR_TEMPLATE = '%albumartist%/%album% (%date%)/%tracknumber% - %title%.%extension%'
const PLAIN_TEMPLATE = '%albumartist%/%album%/%tracknumber% - %title%.%extension%'

async function useTemplate(pathTemplate: string) {
  const config = await readConfig()
  // Only the surplus check: the 2003 release is not complete here
  await writeConfig({ ...config, pathTemplate, tagSettings: { title: 'mandatory' }, healthChecks: { album: { missing_tracks: { enabled: false } } } })
}

beforeEach(async () => {
  await useTemplate(YEAR_TEMPLATE)
  getDb().prepare('DELETE FROM tracks').run()
  getDb().prepare('DELETE FROM health_ignores').run()
  await rm(env.library, { recursive: true, force: true })
  await mkdir(env.library, { recursive: true })
})

/** Three tracks of the 2007 release and two of the 2003 release in one folder, with a cover and a log. */
async function mixed(folder = source()) {
  const now: string[] = []
  for (const n of [1, 2, 3]) now.push(await flacFile(join(folder, `0${n} Song ${n}.flac`), tags(n, 3, 'rel-2007', '2007')))
  const old: string[] = []
  for (const n of [1, 2]) old.push(await flacFile(join(folder, `0${n} Song ${n} (2003).flac`), tags(n, 5, 'rel-2003', '2003', `Early ${n}`)))
  await writeFile(join(folder, 'cover.jpg'), 'cover')
  await writeFile(join(folder, 'rip.log'), 'log')
  return { now, old, all: [...now, ...old] }
}

const surplusOf = async (app: Awaited<ReturnType<typeof routeApp>>, paths: string[]) =>
  (await app.inject(post('/api/library/health-issues', { paths }))).json().issues.find((i: { key: string }) => i.key === 'surplus_tracks')

test('the Fix dialog offers a split only for a mix of releases', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const data = (await app.inject(post('/api/library/health-issues', { paths: a.all }))).json()
  assert.ok(data.fixes.find((g: { fix: string }) => g.fix === 'surplus').actions.includes('split_releases'))

  // One release with a track beyond its total: surplus, but nothing to split
  await rm(source(), { recursive: true })
  getDb().prepare('DELETE FROM tracks').run()
  const one = [await flacFile(join(source(), '01.flac'), tags(1, 1, 'rel-2007', '2007')), await flacFile(join(source(), '02.flac'), tags(2, 1, 'rel-2007', '2007'))]
  const single = (await app.inject(post('/api/library/health-issues', { paths: one }))).json()
  assert.ok(!single.fixes.find((g: { fix: string }) => g.fix === 'surplus').actions.includes('split_releases'))
})

test('preview: a folder per release from the path template, every move listed, folder files with the bigger release', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const res = await app.inject(post('/api/library/split-releases/preview', { paths: a.all }))
  assert.equal(res.statusCode, 200, res.body)
  const [plan] = res.json().folders
  const to2007 = join(artist(), 'The Whole World Is Watching (2007)')
  const to2003 = join(artist(), 'The Whole World Is Watching (2003)')
  assert.equal(plan.folder, source())
  assert.deepEqual(plan.releases.map((r: { name: string; folder: string; added?: string }) => [r.name, r.folder, r.added ?? null]), [
    ['the 2007 3-track release', to2007, null],
    ['the 2003 5-track release', to2003, null],
  ])
  // File names are kept: only the folder changes
  assert.deepEqual(plan.releases[1].moves, a.old.map(p => ({ from: p, to: join(to2003, p.split('/').pop()!) })))
  assert.deepEqual(plan.folderFiles, [
    { from: join(source(), 'cover.jpg'), to: join(to2007, 'cover.jpg'), copy: false },
    { from: join(source(), 'rip.log'), to: join(to2007, 'rip.log'), copy: false },
  ])
  assert.deepEqual(plan.conflicts, [])
  // Nothing moved yet
  assert.ok(await exists(a.old[0]))
})

test('split: only once confirmed and as previewed; files, index, ignores and Health follow; tags unchanged', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  await app.inject(post('/api/library/health-ignores', { paths: [a.old[0]], key: 'surplus_tracks', reason: 'For now' }))
  const tagsBefore = getTrackByPath(getDb(), a.old[0])!.tags_json
  const { folders } = (await app.inject(post('/api/library/split-releases/preview', { paths: a.all }))).json()
  const moves = folders.flatMap((f: { releases: Array<{ moves: unknown[] }> }) => f.releases.flatMap(r => r.moves))
  assert.equal(moves.length, 5)

  badRequest(await app.inject(post('/api/library/split-releases', { paths: a.all, moves })))
  assert.match(badRequest(await app.inject(post('/api/library/split-releases', { paths: a.all, moves: moves.slice(1), confirmed: true }))), /changed since the preview/)

  const res = await app.inject(post('/api/library/split-releases', { paths: a.all, moves, confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.deepEqual(body.errors, [])
  assert.equal(body.moved.length, 5)
  const to2003 = join(artist(), 'The Whole World Is Watching (2003)')
  const to2007 = join(artist(), 'The Whole World Is Watching (2007)')
  assert.deepEqual((await readdir(to2003)).sort(), ['01 Song 1 (2003).flac', '02 Song 2 (2003).flac'])
  assert.deepEqual((await readdir(to2007)).sort(), ['01 Song 1.flac', '02 Song 2.flac', '03 Song 3.flac', 'cover.jpg', 'rip.log'])
  assert.ok(!(await exists(source())), 'the emptied folder is removed')
  assert.deepEqual(body.removedFolders, [source()])

  const moved = getTrackByPath(getDb(), join(to2003, '01 Song 1 (2003).flac'))!
  assert.equal(moved.tags_json, tagsBefore, 'tags are not touched')
  assert.equal(getTrackByPath(getDb(), a.old[0]), undefined)
  // Not surplus any more: the ignore that kept it is gone
  assert.deepEqual(listIgnores(getDb(), 'track'), [])
  assert.equal(await surplusOf(app, [...(await readdir(to2003)).map(n => join(to2003, n)), ...(await readdir(to2007)).filter(n => n.endsWith('.flac')).map(n => join(to2007, n))]), undefined)
  assert.equal((await app.inject({ url: '/api/library/health-summary' })).json().albumsWithIssues, 0)
})

test('a template that gives both releases one folder: the year is added, and the preview says so', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  await useTemplate(PLAIN_TEMPLATE)
  const app = await routeApp(libraryRoutes)
  const here = join(artist(), 'The Whole World Is Watching')
  const a = await mixed(here)
  const [plan] = (await app.inject(post('/api/library/split-releases/preview', { paths: a.all, folderFiles: 'copy' }))).json().folders
  const to2003 = join(artist(), 'The Whole World Is Watching (2003)')
  assert.deepEqual(plan.releases.map((r: { folder: string; added?: string; moves: unknown[] }) => [r.folder, r.added ?? null, r.moves.length]), [
    [here, null, 0],
    [to2003, '2003', 2],
  ])
  assert.match(plan.note, /path template gives both releases the same folder/)
  // Copied: the bigger release keeps the originals where they are
  assert.deepEqual(plan.folderFiles, [
    { from: join(here, 'cover.jpg'), to: join(to2003, 'cover.jpg'), copy: true },
    { from: join(here, 'rip.log'), to: join(to2003, 'rip.log'), copy: true },
  ])

  const moves = plan.releases.flatMap((r: { moves: unknown[] }) => r.moves)
  const res = await app.inject(post('/api/library/split-releases', { paths: a.all, moves, folderFiles: 'copy', confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual((await readdir(to2003)).sort(), ['01 Song 1 (2003).flac', '02 Song 2 (2003).flac', 'cover.jpg', 'rip.log'])
  assert.deepEqual((await readdir(here)).sort(), ['01 Song 1.flac', '02 Song 2.flac', '03 Song 3.flac', 'cover.jpg', 'rip.log'])
  assert.equal(await readFile(join(to2003, 'cover.jpg'), 'utf8'), 'cover')
  assert.equal(getTrackByPath(getDb(), join(to2003, '01 Song 1 (2003).flac'))!.has_folder_cover, 1, 'the index sees the copied cover')
})

test('a name already taken: that file stays, never replaced; the others move', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const to2003 = join(artist(), 'The Whole World Is Watching (2003)')
  await mkdir(to2003, { recursive: true })
  await writeFile(join(to2003, '02 Song 2 (2003).flac'), 'someone else')
  const [plan] = (await app.inject(post('/api/library/split-releases/preview', { paths: a.all }))).json().folders
  assert.deepEqual(plan.conflicts, [{ path: a.old[1], to: join(to2003, '02 Song 2 (2003).flac'), reason: 'A file already exists there' }])
  assert.deepEqual(plan.releases[1].moves.map((m: { from: string }) => m.from), [a.old[0]])
  // A file stays, so the folder files stay too
  assert.deepEqual(plan.folderFiles, [])
  assert.match(plan.folderFilesNote, /audio file stays/)

  const moves = plan.releases.flatMap((r: { moves: unknown[] }) => r.moves)
  const res = await app.inject(post('/api/library/split-releases', { paths: a.all, moves, confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(await readFile(join(to2003, '02 Song 2 (2003).flac'), 'utf8'), 'someone else')
  assert.ok(await exists(a.old[1]))
  assert.ok(await exists(join(to2003, '01 Song 1 (2003).flac')))
  assert.deepEqual((await readdir(source())).sort(), ['02 Song 2 (2003).flac', 'cover.jpg', 'rip.log'])
})

test('a file changed on disk since the scan: nothing moves', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const { folders } = (await app.inject(post('/api/library/split-releases/preview', { paths: a.all }))).json()
  const moves = folders.flatMap((f: { releases: Array<{ moves: unknown[] }> }) => f.releases.flatMap(r => r.moves))
  await utimes(a.old[0], new Date(), new Date(Date.now() + 60_000))
  assert.match(badRequest(await app.inject(post('/api/library/split-releases', { paths: a.all, moves, confirmed: true }))), /changed since it was scanned/)
  for (const p of a.all) assert.ok(await exists(p))
})

test('nothing to split: no folder mixes releases', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const one = await flacFile(join(source(), '01.flac'), tags(1, 1, 'rel-2007', '2007'))
  assert.deepEqual((await app.inject(post('/api/library/split-releases/preview', { paths: [one] }))).json(), { folders: [] })
  assert.match(badRequest(await app.inject(post('/api/library/split-releases', { paths: [one], moves: [], confirmed: true }))), /No folder here mixes releases/)
})

test('two releases of the same year in one template folder: their number of tracks tells them apart', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  await useTemplate(PLAIN_TEMPLATE)
  const app = await routeApp(libraryRoutes)
  const here = join(artist(), 'The Whole World Is Watching')
  const files = [
    await flacFile(join(here, '01 a.flac'), tags(1, 3, 'rel-a', '2007')),
    await flacFile(join(here, '02 a.flac'), tags(2, 3, 'rel-a', '2007')),
    await flacFile(join(here, '01 b.flac'), tags(1, 5, 'rel-b', '2007', 'Other 1')),
  ]
  const [plan] = (await app.inject(post('/api/library/split-releases/preview', { paths: files }))).json().folders
  assert.deepEqual(plan.releases.map((r: { folder: string; added?: string }) => [r.folder, r.added ?? null]), [
    [here, null],
    [`${here} (5 tracks)`, '5 tracks'],
  ])
})

test('a name taken after the preview: refused as changed, nothing moves', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await mixed()
  const { folders } = (await app.inject(post('/api/library/split-releases/preview', { paths: a.all }))).json()
  const moves = folders.flatMap((f: { releases: Array<{ moves: Array<{ to: string }> }> }) => f.releases.flatMap(r => r.moves))
  await mkdir(join(artist(), 'The Whole World Is Watching (2003)'), { recursive: true })
  await writeFile(moves[moves.length - 1].to, 'taken meanwhile')
  assert.match(badRequest(await app.inject(post('/api/library/split-releases', { paths: a.all, moves, confirmed: true }))), /changed since the preview/)
  for (const p of a.all) assert.ok(await exists(p))
  assert.equal(await readFile(moves[moves.length - 1].to, 'utf8'), 'taken meanwhile')
})

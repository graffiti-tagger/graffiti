// The duplicate tracks check and its fix, on real files in a temp library.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { access, copyFile, mkdir, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { libraryRoutes } from '../library.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getTrackByPath } from '../../db.js'
import { driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { makeSilentMp3 } from '../../__tests__/helpers.js'
import { duplicatesFolderProblem } from '../../settingsApi.js'
import { setupEnv, routeApp, flacFile, canTagFlac, finishedJob } from './routeHelpers.js'
// @ts-expect-error plain JS from the frontend
import { initialChoices, removalPlan } from '../../../../src/components/duplicates.js'

const env = await setupEnv('duplicates')
after(env.cleanup)

const post = (url: string, payload: unknown) => ({ method: 'POST' as const, url, payload: payload as object })
const albumDir = join(env.library, 'Band', 'Record')
const holding = join(env.library, '.graffiti-duplicates', 'Band', 'Record')
const tags = (n: number, title: string, extra: Record<string, string> = {}) => ({ title, artist: 'Band', albumartist: 'Band', album: 'Record', tracknumber: String(n), date: '2001', ...extra })
const exists = (p: string) => access(p).then(() => true, () => false)

async function mp3File(filePath: string, t: Record<string, string>): Promise<string> {
  await mkdir(join(filePath, '..'), { recursive: true })
  await makeSilentMp3(filePath)
  await driverFor(filePath).writeTags(filePath, t)
  await rescanFile(filePath, driverFor(filePath))
  return filePath
}

/**
 * The album: 01 Song with a "(1)" copy, 02 Other as FLAC and as an MP3 under
 * another name (same number and title), and 03 Third on its own.
 */
async function album() {
  getDb().prepare('DELETE FROM tracks').run()
  await rm(env.library, { recursive: true, force: true })
  await mkdir(env.library, { recursive: true })
  const song = await flacFile(join(albumDir, '01 Song.flac'), tags(1, 'Song'))
  const songCopy = join(albumDir, '01 Song (1).flac')
  await copyFile(song, songCopy)
  await rescanFile(songCopy, driverFor(songCopy))
  const other = await flacFile(join(albumDir, '02 Other.flac'), tags(2, 'Other'))
  const otherMp3 = await mp3File(join(albumDir, 'other.mp3'), tags(2, 'Other'))
  const third = await flacFile(join(albumDir, '03 Third.flac'), tags(3, 'Third'))
  return { song, songCopy, other, otherMp3, third, all: [song, songCopy, other, otherMp3, third] }
}

beforeEach(async () => {
  const config = await readConfig()
  await writeConfig({ ...config, duplicatesFolder: '.graffiti-duplicates', healthChecks: undefined })
})

test('Health flags the album, and the fix shows each set of copies side by side', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()

  const albums = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json().albums
  const record = albums.find((x: { album: string }) => x.album === 'Record')
  assert.deepEqual(record.issues.find((i: { key: string }) => i.key === 'duplicate_tracks'), { key: 'duplicate_tracks', kind: 'duplicate_tracks', label: 'Duplicate tracks', count: 4 })

  const issues = (await app.inject(post('/api/library/health-issues', { paths: a.all }))).json()
  const group = issues.fixes.find((g: { fix: string }) => g.fix === 'duplicates')
  assert.deepEqual(group, { fix: 'duplicates', keys: ['duplicate_tracks'], actions: ['review_duplicates'] })
  assert.equal(issues.fixes[0].fix, 'duplicates')

  const res = (await app.inject(post('/api/library/duplicates', { paths: [a.third] }))).json()
  assert.equal(res.holdingFolder, '.graffiti-duplicates')
  assert.equal(res.sets.length, 2)
  const [songs, others] = res.sets
  assert.deepEqual(songs.reasons, ['number', 'name'])
  assert.deepEqual(songs.copies.map((c: { path: string }) => c.path).sort(), [a.song, a.songCopy].sort())
  assert.equal(songs.suggested, a.song, 'the copy without " (1)" is suggested')
  assert.deepEqual(songs.tagDiffs, [])
  // Same number and title in different formats; the FLAC is suggested
  assert.deepEqual(others.reasons, ['number'])
  assert.equal(others.suggested, a.other)
  const mp3 = others.copies.find((c: { path: string }) => c.path === a.otherMp3)
  assert.equal(mp3.format, 'mp3')
  assert.equal(mp3.relativePath, join('Band', 'Record', 'other.mp3'))
  assert.equal(mp3.audio.sampleRate, 44100)
  assert.ok(mp3.audio.bitrate > 0)
  assert.ok(mp3.size > 0)
  assert.ok(Array.isArray(mp3.integrity))
  assert.equal(typeof mp3.copySuffix, 'boolean')
})

test('nothing is removed without confirmation, nor the last copy of a track', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  const resolve = (body: object) => app.inject(post('/api/library/duplicates/resolve', body))
  assert.equal((await resolve({ keep: [a.song], remove: [a.songCopy], action: 'move' })).statusCode, 400)
  assert.equal((await resolve({ keep: [a.song], remove: [a.songCopy], action: 'move', confirmed: false })).statusCode, 400)
  // Every copy of 01 Song removed
  const all = await resolve({ keep: [a.other], remove: [a.song, a.songCopy], action: 'delete', confirmed: true })
  assert.equal(all.statusCode, 400)
  // A track that is not a duplicate
  assert.equal((await resolve({ keep: [a.song], remove: [a.third], action: 'delete', confirmed: true })).statusCode, 400)
  // Kept and removed at once
  assert.equal((await resolve({ keep: [a.song], remove: [a.song], action: 'delete', confirmed: true })).statusCode, 400)
  for (const p of a.all) assert.ok(await exists(p), p)
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n, 5)
})

test('move: to the holding folder under the same path; the index and Health follow', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  const res = await app.inject(post('/api/library/duplicates/resolve', { keep: [a.song, a.other], remove: [a.songCopy, a.otherMp3], action: 'move', confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  const { moved, deleted, errors } = res.json()
  assert.deepEqual(errors, [])
  assert.deepEqual(deleted, [])
  assert.deepEqual(moved, [
    { path: a.songCopy, to: join(holding, '01 Song (1).flac') },
    { path: a.otherMp3, to: join(holding, 'other.mp3') },
  ])
  assert.equal(await exists(a.songCopy), false)
  assert.equal(await exists(join(holding, '01 Song (1).flac')), true)
  assert.equal(getTrackByPath(getDb(), a.songCopy), undefined)
  assert.equal(getTrackByPath(getDb(), a.otherMp3), undefined)
  assert.ok(getTrackByPath(getDb(), a.song))
  const albums = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json().albums
  assert.equal(albums.some((x: { issues: Array<{ key: string }> }) => x.issues.some(i => i.key === 'duplicate_tracks')), false)
  // A scan skips the holding folder
  assert.equal((await finishedJob(await app.inject(post('/api/library/scan', {})))).status, 'done')
  assert.equal(getTrackByPath(getDb(), join(holding, '01 Song (1).flac')), undefined)
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n, 3)
})

test('move: a name taken in the holding folder is never overwritten', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  await mkdir(holding, { recursive: true })
  await writeFile(join(holding, '01 Song (1).flac'), 'an earlier copy')
  await writeFile(join(holding, '01 Song (1) (2).flac'), 'another earlier copy')
  const res = await app.inject(post('/api/library/duplicates/resolve', { keep: [a.song], remove: [a.songCopy], action: 'move', confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().moved, [{ path: a.songCopy, to: join(holding, '01 Song (1) (3).flac') }])
  assert.equal(await readFile(join(holding, '01 Song (1).flac'), 'utf-8'), 'an earlier copy')
  assert.equal(await readFile(join(holding, '01 Song (1) (2).flac'), 'utf-8'), 'another earlier copy')
  assert.equal(await exists(a.songCopy), false)
})

test('delete: the copy is removed from disk and the index', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const a = await album()
  const res = await app.inject(post('/api/library/duplicates/resolve', { keep: [a.other], remove: [a.otherMp3], action: 'delete', confirmed: true }))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().deleted, [a.otherMp3])
  assert.equal(await exists(a.otherMp3), false)
  assert.equal(await exists(join(env.library, '.graffiti-duplicates')), false)
  assert.equal(getTrackByPath(getDb(), a.otherMp3), undefined)
})

test('the same stored fingerprint ties tracks with nothing else in common', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  getDb().prepare('DELETE FROM tracks').run()
  const fp = { acoustid_fingerprint: 'AQADtEmUaEkSRZEGAAAAAAAAAAAAAAAA' }
  const x = await flacFile(join(env.library, 'Band', 'Prints', 'a.flac'), { ...tags(1, 'One'), album: 'Prints', ...fp })
  await flacFile(join(env.library, 'Band', 'Prints', 'b.flac'), { ...tags(2, 'Two'), album: 'Prints', ...fp })
  const res = (await app.inject(post('/api/library/duplicates', { paths: [x] }))).json()
  assert.deepEqual(res.sets.map((s: { reasons: string[] }) => s.reasons), [['audio']])
})

test('the holding folder setting: inside the library, starting with a dot', async () => {
  assert.equal(duplicatesFolderProblem('.graffiti-duplicates'), null)
  assert.equal(duplicatesFolderProblem('.trash/duplicates'), null)
  for (const bad of ['', 'duplicates', '/tmp/dups', '../.dups', '.dups/../x', 5]) assert.ok(duplicatesFolderProblem(bad), String(bad))
  const config = await readConfig()
  assert.equal(config.duplicatesFolder, '.graffiti-duplicates')
})

// From the data-safety review of the first version

async function pair() {
  getDb().prepare('DELETE FROM tracks').run()
  await rm(env.library, { recursive: true, force: true })
  const a = await flacFile(join(albumDir, '01 Song.flac'), tags(1, 'Song'))
  const b = join(albumDir, '01 Song (1).flac')
  await copyFile(a, b)
  await rescanFile(b, driverFor(b))
  return { a, b }
}
const resolveBody = (keep: string, remove: string) => post('/api/library/duplicates/resolve', { keep: [keep], remove: [remove], action: 'delete', confirmed: true })

test('two opposite resolves at once (keep A remove B, keep B remove A) leave a copy', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  const { a, b } = await pair()
  const [r1, r2] = await Promise.all([app.inject(resolveBody(a, b)), app.inject(resolveBody(b, a))])
  const left = [await exists(a), await exists(b)].filter(Boolean).length
  assert.equal(left, 1, `${r1.statusCode} ${r1.body} / ${r2.statusCode} ${r2.body}`)
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [200, 400])
})

test('the kept copy must be on disk as indexed: missing or changed, nothing is removed', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  let { a, b } = await pair()
  await unlink(a)
  const gone = await app.inject(resolveBody(a, b))
  assert.equal(gone.statusCode, 400, gone.body)
  assert.ok(await exists(b))
  ;({ a, b } = await pair())
  await utimes(a, new Date(), new Date(Date.now() + 120_000))
  const changed = await app.inject(resolveBody(a, b))
  assert.equal(changed.statusCode, 400, changed.body)
  assert.ok(await exists(b))
})

test('two editions in separate folders with the same album artist and title are not copies', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  getDb().prepare('DELETE FROM tracks').run()
  await rm(env.library, { recursive: true, force: true })
  const ed1 = [1, 2, 3].map(n => join(env.library, 'Band', 'Record (2001)', `0${n} T${n}.flac`))
  const ed2 = [1, 2, 3].map(n => join(env.library, 'Band', 'Record (2015 Remaster)', `0${n} T${n}.flac`))
  for (const [i, p] of ed1.entries()) await flacFile(p, tags(i + 1, `T${i + 1}`))
  for (const [i, p] of ed2.entries()) await flacFile(p, tags(i + 1, `T${i + 1}`, { date: '2015' }))
  const { sets } = (await app.inject(post('/api/library/duplicates', { paths: [ed1[0]] }))).json()
  assert.deepEqual(removalPlan(sets, initialChoices(sets)).remove, [])
  assert.deepEqual(sets, [])
})

test('the same fingerprint across folders is flagged as possible, with nothing picked', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  getDb().prepare('DELETE FROM tracks').run()
  await rm(env.library, { recursive: true, force: true })
  const fp = { acoustid_fingerprint: 'AQADtEmUaEkSRZEGAAAAAAAAAAAAAAAA' }
  const x = await flacFile(join(env.library, 'Band', 'Record (2001)', '01 T.flac'), tags(1, 'T', fp))
  await flacFile(join(env.library, 'Band', 'Record (2015)', '01 T.flac'), tags(1, 'T', fp))
  const { sets } = (await app.inject(post('/api/library/duplicates', { paths: [x] }))).json()
  assert.equal(sets.length, 1)
  assert.equal(sets[0].suggested, null)
  assert.deepEqual(removalPlan(sets, initialChoices(sets)).remove, [])
})

test('different songs are not copies: "Interlude (1)" / "Interlude (2)", and disc folders without a disc number', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  getDb().prepare('DELETE FROM tracks').run()
  await rm(env.library, { recursive: true, force: true })
  const i1 = await flacFile(join(albumDir, 'Interlude (1).flac'), tags(3, 'Interlude (1)'))
  await flacFile(join(albumDir, 'Interlude (2).flac'), tags(7, 'Interlude (2)'))
  const d1 = await flacFile(join(albumDir, 'CD1', '01 Intro.flac'), tags(1, 'Intro'))
  await flacFile(join(albumDir, 'CD2', '01 Intro.flac'), tags(1, 'Intro'))
  const { sets } = (await app.inject(post('/api/library/duplicates', { paths: [i1, d1] }))).json()
  assert.deepEqual(sets, [])
  assert.deepEqual(removalPlan(sets, initialChoices(sets)).remove, [])
  const albums = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json().albums
  assert.equal(albums.some((x: { issues: Array<{ key: string }> }) => x.issues.some(i => i.key === 'duplicate_tracks')), false)
})

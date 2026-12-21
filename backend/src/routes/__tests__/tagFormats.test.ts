import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setupEnv, routeApp, finishedJob, canTagFlac } from './routeHelpers.js'
import { tagFormatsRoutes } from '../tagFormats.js'
import { BINS, makeSilentFlac } from '../../__tests__/helpers.js'
import { id3Tag } from '../../__tests__/tagFixtures.js'
import { textFrame, type Id3Frame } from '../../drivers/id3Tag.js'
import { buildId3v1, readTagLayout } from '../../drivers/tagBlocks.js'
import { driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { getDb } from '../../db.js'

const env = await setupEnv('tagformats')
after(() => env.cleanup())

const post = (url: string, payload?: unknown) => ({ method: 'POST' as const, url, payload: payload as object })

type App = Awaited<ReturnType<typeof routeApp>>
/** The preview's fingerprint of each file, as the dialog sends them back. */
async function fingerprints(app: App, paths: string[], extra: object = {}): Promise<Record<string, string>> {
  const preview = (await app.inject(post('/api/library/tag-formats/preview', { paths, ...extra }))).json()
  return Object.fromEntries(preview.files.map((f: { path: string; fingerprint: string }) => [f.path, f.fingerprint]))
}

/** A FLAC file in the library with an ID3v2 tag in front and ID3v1 at the end, scanned. */
async function dirtyFlac(name: string, extra: Id3Frame[] = []): Promise<string> {
  const dir = join(env.library, 'A', 'B')
  await mkdir(dir, { recursive: true })
  const f = join(dir, name)
  await makeSilentFlac(f)
  await driverFor(f).writeTags(f, { title: 'Native' })
  await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TPE1', ['ID3 Artist']), textFrame(3, 'TIT2', ['ID3 Title']), ...extra]), await readFile(f), buildId3v1({ title: 'ID3 Title' }).bytes]))
  await rescanFile(f, driverFor(f))
  return f
}

test('tag formats: candidates, preview, and the conversion as a job', async t => {
  if (!(await canTagFlac()) || !BINS.flac) return t.skip('metaflac, ffmpeg or flac missing')
  const f = await dirtyFlac('1.flac')
  const app = await routeApp(tagFormatsRoutes)

  const candidates = (await app.inject({ method: 'GET', url: '/api/library/tag-formats/candidates' })).json()
  assert.deepEqual(candidates.paths, [f])
  assert.equal(candidates.prefs.flac.other, 'remove')

  const preview = (await app.inject(post('/api/library/tag-formats/preview', { paths: [f] }))).json()
  assert.equal(preview.files.length, 1)
  assert.deepEqual(preview.files[0].remove, ['ID3v2.3', 'ID3v1'])
  assert.deepEqual(preview.files[0].fields.map((x: { key: string; action: string }) => [x.key, x.action]), [['title', 'keep'], ['artist', 'add']])
  const other = (await app.inject(post('/api/library/tag-formats/preview', { paths: [f], conflict: 'other' }))).json()
  assert.equal(other.files[0].fields.find((x: { key: string }) => x.key === 'title').action, 'replace')

  assert.match(preview.files[0].fingerprint, /^[0-9a-f]{64}$/)
  // The settings are part of the plan: another conflict choice, another fingerprint
  assert.notEqual(other.files[0].fingerprint, preview.files[0].fingerprint)

  // Only once confirmed, and previewed
  const fps = { [f]: preview.files[0].fingerprint }
  assert.equal((await app.inject(post('/api/library/tag-formats', { paths: [f], fingerprints: fps }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, fingerprints: {} }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/library/tag-formats', { paths: ['/etc/passwd'], confirmed: true, fingerprints: { '/etc/passwd': 'a'.repeat(64) } }))).statusCode, 403)
  // A preview made with other settings than the run's is refused
  const stale = await finishedJob(await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, fingerprints: { [f]: other.files[0].fingerprint } })))
  assert.match((stale.result as { failed: Array<{ error: string }> }).failed[0].error, /changed since the preview/)

  const job = await finishedJob(await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, fingerprints: fps })))
  assert.equal(job.kind, 'tag-formats')
  assert.deepEqual(job.result, { converted: [f], unchanged: 0, skipped: [], failed: [], rescanFailed: [] })
  assert.deepEqual((await readTagLayout(f))!.blocks, [])
  const tags = await driverFor(f).readTags(f)
  assert.equal(tags.artist, 'ID3 Artist')
  assert.equal(tags.title, 'Native')
  // Rescanned: the index has the new tags, and the issue is gone
  const row = getDb().prepare('SELECT artist FROM tracks WHERE path = ?').get(f) as { artist: string }
  assert.equal(row.artist, 'ID3 Artist')
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/library/tag-formats/candidates' })).json().paths, [])
})

test('tag formats: a file changed since the scan is refused and left alone', async t => {
  if (!(await canTagFlac()) || !BINS.flac) return t.skip('metaflac, ffmpeg or flac missing')
  const f = await dirtyFlac('2.flac')
  // Changed after the scan (one more byte of ID3v1 padding is enough)
  const changed = Buffer.concat([await readFile(f), Buffer.alloc(0)])
  changed[changed.length - 1] = 1
  await writeFile(f, changed)
  const { utimes } = await import('node:fs/promises')
  await utimes(f, new Date(), new Date(Date.now() + 10_000))
  const app = await routeApp(tagFormatsRoutes, { rescanFile: async () => {} })
  const job = await finishedJob(await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, fingerprints: { [f]: 'a'.repeat(64) } })))
  const result = job.result as { failed: Array<{ error: string }> }
  assert.match(result.failed[0].error, /changed since it was scanned/)
  assert.ok((await readFile(f)).equals(changed))
  assert.match(job.warning!, /1 file not converted/)
})

test('tag formats: a file with data that can\'t be moved is skipped unless the run accepts losing it', async t => {
  if (!(await canTagFlac()) || !BINS.flac) return t.skip('metaflac, ffmpeg or flac missing')
  const body = Buffer.from('com.example\0secret')
  const f = await dirtyFlac('3.flac', [{ id: 'PRIV', flags: Buffer.alloc(2), stored: body, body }])
  const original = await readFile(f)
  const app = await routeApp(tagFormatsRoutes)

  const preview = (await app.inject(post('/api/library/tag-formats/preview', { paths: [f] }))).json()
  assert.equal(preview.files[0].skipped, "Skipped: has data that can't be moved")
  assert.deepEqual(preview.files[0].notMoved, ['PRIV (ID3v2.3)'])
  const lossy = (await app.inject(post('/api/library/tag-formats/preview', { paths: [f], allowLoss: true }))).json()
  assert.equal(lossy.files[0].skipped, undefined)

  const job = await finishedJob(await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, fingerprints: await fingerprints(app, [f]) })))
  assert.deepEqual(job.result, { converted: [], unchanged: 0, skipped: [{ path: f, reason: "Skipped: has data that can't be moved", items: ['PRIV (ID3v2.3)'] }], failed: [], rescanFailed: [] })
  assert.ok((await readFile(f)).equals(original))

  const job2 = await finishedJob(await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, allowLoss: true, fingerprints: await fingerprints(app, [f], { allowLoss: true }) })))
  assert.deepEqual((job2.result as { converted: string[] }).converted, [f])
  assert.deepEqual((await readTagLayout(f))!.blocks, [])
})

test('tag formats: a rescan that fails after the conversion is a warning, not a failure', async t => {
  if (!(await canTagFlac()) || !BINS.flac) return t.skip('metaflac, ffmpeg or flac missing')
  const f = await dirtyFlac('4.flac')
  const app = await routeApp(tagFormatsRoutes, { rescanFile: async () => { throw new Error('database is locked') } })
  const job = await finishedJob(await app.inject(post('/api/library/tag-formats', { paths: [f], confirmed: true, fingerprints: await fingerprints(app, [f]) })))
  assert.deepEqual(job.result, { converted: [f], unchanged: 0, skipped: [], failed: [], rescanFailed: [{ path: f, error: 'database is locked' }] })
  assert.match(job.warning!, /1 file not rescanned/)
  assert.deepEqual((await readTagLayout(f))!.blocks, [])
})

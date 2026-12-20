// Inbox routes, on real FLAC files in a temp inbox and library.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inboxRoutes } from '../inbox.js'
import { readConfig } from '../../config.js'
import { startBatchJob, waitForBatchJob, getBatchJob, type BatchJob } from '../../batch.js'
import { readTags } from '../../tagWriter.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('inbox')
after(env.cleanup)

test('GET /api/inbox lists the audio files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(env.inbox, 'Album', '01.flac'))
  const app = await routeApp(inboxRoutes)
  const res = (await app.inject({ url: '/api/inbox' })).json()
  assert.equal(res.inboxPath, env.inbox)
  assert.equal(res.entries[0].name, 'Album')
  assert.equal(res.entries[0].children[0].path, file)
})

test('POST /api/inbox/add-url streams the download events', async () => {
  const urls: string[] = []
  const app = await routeApp(inboxRoutes, {
    downloadUrlToInbox: async (url, _inbox, emit) => { urls.push(url); emit({ phase: 'done', files: ['/x.flac'] }); return ['/x.flac'] },
  })
  const res = await app.inject({ method: 'POST', url: '/api/inbox/add-url', payload: { url: 'https://example.com/a.zip' } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'text/event-stream')
  assert.equal(res.body, 'data: {"phase":"done","files":["/x.flac"]}\n\n')
  assert.deepEqual(urls, ['https://example.com/a.zip'])
})

test('POST /api/inbox/add-url refuses invalid input', async () => {
  const app = await routeApp(inboxRoutes)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/add-url', payload: {} })), /url/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/add-url', payload: { url: ['https://a'] } })), /url must be string/)
  assert.equal(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/add-url', payload: { url: 'file:///etc/passwd' } })), 'only http and https URLs can be downloaded')
})

test('POST /api/inbox/upload saves audio files and skips the rest', async () => {
  const app = await routeApp(inboxRoutes)
  const boundary = 'graffiti-test'
  const part = (name: string, content: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n`
  const res = await app.inject({
    method: 'POST', url: '/api/inbox/upload',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: part('song.flac', 'not really flac') + part('notes.txt', 'hello') + `--${boundary}--\r\n`,
  })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.deepEqual(body.files, [join(env.inbox, 'song.flac')])
  assert.equal(body.warnings.length, 1)
  assert.equal(await readFile(join(env.inbox, 'song.flac'), 'utf-8'), 'not really flac')
  // Not multipart: nothing to read
  assert.equal((await app.inject({ method: 'POST', url: '/api/inbox/upload', payload: { file: 'x' } })).statusCode, 406)
})

test('POST /api/inbox/apply-tags writes the tags that have a value', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(env.inbox, 'Apply', '01.flac'), { title: 'Keep', album: 'Old' })
  const app = await routeApp(inboxRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/inbox/apply-tags', payload: { path: file, tags: { title: '', album: 'New', genre: null } } })
  assert.deepEqual(res.json(), { ok: true })
  const tags = await readTags(file)
  assert.equal(tags.title, 'Keep')
  assert.equal(tags.album, 'New')
  assert.equal(tags.genre, undefined)
})

test('POST /api/inbox/apply-tags refuses invalid input', async () => {
  const app = await routeApp(inboxRoutes)
  const file = join(env.inbox, 'x.flac')
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/apply-tags', payload: { path: file } })), /tags/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/apply-tags', payload: { path: file, tags: { title: { a: 1 } } } })), /title must be string,array,null/)
})

test('POST /api/inbox/promote moves files into the library', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(env.inbox, 'Promote', '01.flac'), { title: 'Song', artist: 'Band', albumartist: 'Band', album: 'Record', tracknumber: '1', date: '2001' })
  const app = await routeApp(inboxRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/inbox/promote', payload: { paths: [file] } })
  assert.equal(res.statusCode, 200)
  const { promoted, errors } = res.json()
  assert.deepEqual(errors, [])
  assert.equal(promoted.length, 1)
  assert.ok(promoted[0].startsWith(env.library))
  await access(promoted[0])
  await assert.rejects(access(file))
})

test('POST /api/inbox/promote refuses invalid input', async () => {
  const app = await routeApp(inboxRoutes)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/promote', payload: { paths: [] } })), /paths must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/promote', payload: { paths: [join(env.inbox, 'a.flac')], copy: 'all' } })), /copy must be array/)
})

test('batch jobs: start, list, get and dismiss', async () => {
  const started: Array<{ paths: string[]; opts: unknown }> = []
  const fake: BatchJob = {
    id: 'fake-job', stage: 'queued', total: 1, processed: 0, ready: 0, needsReview: [], failed: [], skipped: [],
    replaygainDone: 0, promoted: 0, warnings: [], startedAt: Date.now(), finishedAt: null,
  }
  const app = await routeApp(inboxRoutes, { startBatchJob: (paths, _config, opts) => { started.push({ paths, opts }); return fake } })
  const file = join(env.inbox, 'Batch', '01.flac')
  const res = await app.inject({ method: 'POST', url: '/api/inbox/batch', payload: { paths: [file], replaygain: false } })
  assert.equal(res.statusCode, 202)
  assert.equal(res.json().id, 'fake-job')
  assert.deepEqual(started, [{ paths: [file], opts: { replaygain: false, promote: true, copy: false } }])

  // A real job with no files finishes at once
  const job = startBatchJob([], await readConfig(), { replaygain: false, promote: false })
  await waitForBatchJob(job.id)
  assert.ok((await app.inject({ url: '/api/inbox/batch' })).json().some((j: BatchJob) => j.id === job.id))
  assert.equal((await app.inject({ url: `/api/inbox/batch/${job.id}` })).json().stage, 'done')
  assert.equal((await app.inject({ url: '/api/inbox/batch/nope' })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/inbox/batch/${job.id}` })).statusCode, 204)
  assert.equal(getBatchJob(job.id), undefined)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/inbox/batch/${job.id}` })).statusCode, 409)
})

test('POST /api/inbox/batch refuses invalid input', async () => {
  const app = await routeApp(inboxRoutes)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/batch', payload: { paths: [join(env.inbox, 'a.flac')], promote: 'yes' } })), /promote must be boolean/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/inbox/batch', payload: { paths: [7] } })), /paths\/0 must be string/)
})

// ReplayGain routes, with rsgain faked.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { replayGainRoutes } from '../replaygain.js'
import { startJob, waitForJob, getJob } from '../../jobs.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('replaygain')
after(env.cleanup)

/** An empty file at this path (rsgain is faked in these tests; missing files are left out). */
async function touch(p: string): Promise<string> {
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, '')
  return p
}

/** Starts ReplayGain and waits for its job: 202 at once, the work in the job. */
async function runToEnd(app: Awaited<ReturnType<typeof routeApp>>, url: string, paths: string[]) {
  const res = await app.inject({ method: 'POST', url, payload: { paths } })
  assert.equal(res.statusCode, 202, res.body)
  const { jobId } = res.json()
  await waitForJob(jobId)
  return getJob(jobId)!
}

test('POST /api/library/replaygain runs once per folder and re-reads the files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const a = await flacFile(join(env.library, 'A', '01.flac'))
  const b = await flacFile(join(env.library, 'B', '01.flac'))
  const runs: string[][] = []
  const rescanned: string[] = []
  const app = await routeApp(replayGainRoutes, {
    runReplayGain: async paths => { runs.push(paths) },
    rescanFile: async p => { rescanned.push(p) },
  })
  const job = await runToEnd(app, '/api/library/replaygain', [a, b])
  assert.equal(job.status, 'done')
  assert.equal(job.kind, 'replaygain')
  assert.deepEqual([job.done, job.total], [2, 2])
  assert.deepEqual(runs, [[a], [b]])
  assert.deepEqual(rescanned, [a, b])
})

test('POST /api/library/replaygain runs once per album when a folder holds several', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const a1 = await flacFile(join(env.library, 'Mixed', 'a1.flac'), { albumartist: 'X', album: 'One' })
  const b1 = await flacFile(join(env.library, 'Mixed', 'b1.flac'), { albumartist: 'X', album: 'Two' })
  const a2 = await flacFile(join(env.library, 'Mixed', 'a2.flac'), { albumartist: 'X', album: 'One' })
  const runs: string[][] = []
  const app = await routeApp(replayGainRoutes, { runReplayGain: async paths => { runs.push(paths) }, rescanFile: async () => {} })
  assert.equal((await runToEnd(app, '/api/library/replaygain', [a1, b1, a2])).status, 'done')
  assert.deepEqual(runs, [[a1, a2], [b1]])
})

test('POST /api/inbox/replaygain runs once per album', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const a1 = await flacFile(join(env.inbox, 'Flat', 'a1.flac'), { album: 'One' })
  const b1 = await flacFile(join(env.inbox, 'Flat', 'b1.flac'), { album: 'Two' })
  const a2 = await flacFile(join(env.inbox, 'Flat', 'a2.flac'), { album: 'One' })
  const c1 = await flacFile(join(env.inbox, 'Other', 'c1.flac'), { album: 'One' })
  const runs: string[][] = []
  const app = await routeApp(replayGainRoutes, { runReplayGain: async paths => { runs.push(paths) } })
  assert.equal((await runToEnd(app, '/api/inbox/replaygain', [a1, b1, a2, c1])).status, 'done')
  assert.deepEqual(runs, [[a1, a2], [b1], [c1]])
})

test('a failed rsgain run fails the job, naming the folder; the other albums still run', async () => {
  const runs: string[][] = []
  const app = await routeApp(replayGainRoutes, {
    runReplayGain: async paths => { runs.push(paths); if (paths[0].includes('/A/')) throw new Error('rsgain broke') },
  })
  const a = await touch(join(env.inbox, 'A', '01.flac'))
  const b = await touch(join(env.inbox, 'B', '01.flac'))
  const job = await runToEnd(app, '/api/inbox/replaygain', [a, b])
  assert.equal(job.status, 'failed')
  assert.equal(job.error, `ReplayGain failed for ${join(env.inbox, 'A')}: rsgain broke`)
  assert.equal(runs.length, 2)
})

// #1: album ReplayGain on several albums held the browser's connections
// (6 per server) until rsgain finished, so Settings could not load
test('ReplayGain on many albums answers at once and leaves requests free while rsgain runs', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  let started = 0
  const app = await routeApp(replayGainRoutes, { runReplayGain: async () => { started++; await gate } })
  const ids: string[] = []
  for (let i = 0; i < 8; i++) {
    const t0 = Date.now()
    const res = await app.inject({ method: 'POST', url: '/api/inbox/replaygain', payload: { paths: [await touch(join(env.inbox, `Busy${i}`, '01.flac'))] } })
    assert.equal(res.statusCode, 202)
    assert.ok(Date.now() - t0 < 1000)
    ids.push(res.json().jobId)
  }
  assert.ok(started >= 1)
  assert.equal((await app.inject({ url: '/api/library/replaygain/batch' })).statusCode, 200)
  for (const id of ids) assert.equal(getJob(id)!.status, 'running')
  release()
  for (const id of ids) await waitForJob(id)
  for (const id of ids) assert.equal(getJob(id)!.status, 'done')
})

test('ReplayGain on an album that already has a ReplayGain job answers 409', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const app = await routeApp(replayGainRoutes, { runReplayGain: async () => { await gate } })
  const file = await touch(join(env.inbox, 'Twice', '01.flac'))
  const first = await app.inject({ method: 'POST', url: '/api/inbox/replaygain', payload: { paths: [file] } })
  assert.equal(first.statusCode, 202)
  // Pages know the album's ReplayGain job by its key
  assert.equal(first.json().job.key, `replaygain:${join(env.inbox, 'Twice')}`)
  const second = await app.inject({ method: 'POST', url: '/api/inbox/replaygain', payload: { paths: [file] } })
  assert.equal(second.statusCode, 409)
  assert.equal(second.json().job.id, first.json().jobId)
  release()
  await waitForJob(first.json().jobId)
})

test('ReplayGain routes refuse invalid input', async () => {
  const app = await routeApp(replayGainRoutes)
  for (const url of ['/api/library/replaygain', '/api/inbox/replaygain']) {
    assert.match(badRequest(await app.inject({ method: 'POST', url, payload: {} })), /paths/)
    assert.match(badRequest(await app.inject({ method: 'POST', url, payload: { paths: [''] } })), /paths\/0 must NOT have fewer than 1 characters/)
  }
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/replaygain/batch', payload: { scope: 'some' } })), /scope must be equal to one of the allowed values/)
})

test('library ReplayGain job: start and status', async () => {
  const scopes: string[] = []
  let release!: () => void
  const app = await routeApp(replayGainRoutes, {
    startLibraryReplayGain: scope => {
      scopes.push(scope)
      if (scope === 'missing') return null
      const started = startJob({ kind: 'replaygain', label: 'Library ReplayGain', paths: [], group: 'library-replaygain' }, async job => {
        job.report({ failed: 0, errors: [] })
        job.progress(0, 4)
        await new Promise<void>(r => { release = r })
      })
      return { ...started, total: 4 }
    },
  })
  // No body: the default scope
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library/replaygain/batch' })).json(), { ok: true, total: 0 })
  const res = (await app.inject({ method: 'POST', url: '/api/library/replaygain/batch', payload: { scope: 'all' } })).json()
  assert.equal(res.total, 4)
  assert.deepEqual(scopes, ['missing', 'all'])
  const status = (await app.inject({ url: '/api/library/replaygain/batch' })).json()
  assert.equal(status.running, true)
  assert.equal(status.jobId, res.jobId)
  assert.equal(status.total, 4)
  release()
})

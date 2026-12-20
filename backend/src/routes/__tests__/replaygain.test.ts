// ReplayGain routes, with rsgain faked.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { replayGainRoutes } from '../replaygain.js'
import { startJob } from '../../jobs.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('replaygain')
after(env.cleanup)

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
  const res = await app.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths: [a, b] } })
  assert.deepEqual(res.json(), { ok: true })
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
  const res = await app.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths: [a1, b1, a2] } })
  assert.deepEqual(res.json(), { ok: true })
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
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/inbox/replaygain', payload: { paths: [a1, b1, a2, c1] } })).json(), { ok: true })
  assert.deepEqual(runs, [[a1, a2], [b1], [c1]])
})

test('a failed rsgain run is a 500 naming the folder', async () => {
  const app = await routeApp(replayGainRoutes, { runReplayGain: async () => { throw new Error('rsgain broke') } })
  const res = await app.inject({ method: 'POST', url: '/api/inbox/replaygain', payload: { paths: [join(env.inbox, 'A', '01.flac')] } })
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().error, 'ReplayGain failed: rsgain broke')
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

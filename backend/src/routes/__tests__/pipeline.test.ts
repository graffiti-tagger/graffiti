// The job routes that stream server-sent events. Processing and refetch are
// faked (they need MusicBrainz and AcoustID); removing ignored tags is real.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pipelineRoutes } from '../pipeline.js'
import { startJob, waitForJob, jobEvents, getJob } from '../../jobs.js'
import { readConfig, writeConfig } from '../../config.js'
import { readTags } from '../../tagWriter.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('pipeline')
after(env.cleanup)

/** A started job: 202 with its id at once; its events once it has finished. */
async function eventsOf(res: { statusCode: number; json: () => { jobId: string } }) {
  assert.equal(res.statusCode, 202)
  const { jobId } = res.json()
  await waitForJob(jobId)
  return jobEvents(jobId)!.map(e => e.event)
}

/** A run that sends one event per file. */
const fakeRun = (kind: 'process' | 'fix' | 'refetch', paths: string[], send: (e: never) => void) =>
  startJob({ kind, label: kind, paths }, async () => { for (const p of paths) send({ path: p, phase: 'done' } as never) })

for (const [url, kind] of [['/api/inbox/process', 'process'], ['/api/library/fix', 'fix']] as const) {
  test(`POST ${url} starts a job and answers at once; the run's events go to the job`, async () => {
    const file = join(kind === 'fix' ? env.library : env.inbox, `${kind}.flac`)
    const kinds: string[] = []
    const app = await routeApp(pipelineRoutes, { startProcessRun: (k, paths, _config, send) => { kinds.push(k); return fakeRun(k, paths, send) } })
    const res = await app.inject({ method: 'POST', url, payload: { paths: [file] } })
    assert.equal(res.json().job.kind, kind)
    assert.deepEqual(await eventsOf(res), [{ path: file, phase: 'done' }])
    assert.deepEqual(kinds, [kind])
  })

  test(`POST ${url} refuses invalid input`, async () => {
    const app = await routeApp(pipelineRoutes)
    assert.match(badRequest(await app.inject({ method: 'POST', url, payload: { paths: [] } })), /paths must NOT have fewer than 1 items/)
    assert.match(badRequest(await app.inject({ method: 'POST', url, payload: { paths: '/inbox/a.flac' } })), /paths must be array/)
  })
}

test('POST /api/library/refetch-albums passes dryRun and minScore to the run', async () => {
  const file = join(env.library, 'refetch.flac')
  const seen: unknown[] = []
  const app = await routeApp(pipelineRoutes, {
    startRefetchRun: (paths, _config, send, dryRun, minScore) => { seen.push({ dryRun, minScore }); return fakeRun('refetch', paths, send) },
  })
  const res = await app.inject({ method: 'POST', url: '/api/library/refetch-albums', payload: { paths: [file], dryRun: true, minScore: 90 } })
  assert.deepEqual(await eventsOf(res), [{ path: file, phase: 'done' }])
  assert.deepEqual(seen, [{ dryRun: true, minScore: 90 }])
})

test('POST /api/library/refetch-albums refuses invalid input', async () => {
  const app = await routeApp(pipelineRoutes)
  const paths = [join(env.library, 'refetch.flac')]
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/refetch-albums', payload: { paths, minScore: 100 } })), /minScore must be < 100/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/refetch-albums', payload: { paths, dryRun: 'true' } })), /dryRun must be boolean/)
})

test('a run that conflicts with a running job answers 409', async () => {
  const file = join(env.library, 'busy.flac')
  let release!: () => void
  const holder = startJob({ kind: 'fix', label: 'holder', paths: [file] }, () => new Promise<void>(r => { release = r }))
  const app = await routeApp(pipelineRoutes, { startProcessRun: (k, paths, _c, send) => fakeRun(k, paths, send) })
  const res = await app.inject({ method: 'POST', url: '/api/library/fix', payload: { paths: [file] } })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().job.id, holder.job.id)
  release()
  await holder.done
})

test('POST /api/library/remove-ignored-tags removes them from library files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(pipelineRoutes)
  const config = await readConfig()
  await writeConfig({ ...config, tagSettings: Object.fromEntries(Object.entries(config.tagSettings ?? {}).map(([k, v]) => [k, v === 'ignored' ? 'optional' : v])) })
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library/remove-ignored-tags' })).json(), { removed: 0, message: 'No ignored tags configured' })

  const file = await flacFile(join(env.library, 'ignored.flac'), { title: 'Song', comment: 'remove me' })
  await writeConfig({ ...config, tagSettings: { ...config.tagSettings, comment: 'ignored' } })
  const res = await app.inject({ method: 'POST', url: '/api/library/remove-ignored-tags' })
  assert.equal(res.statusCode, 202)
  await waitForJob(res.json().jobId)
  const job = getJob(res.json().jobId)!
  assert.deepEqual([job.status, job.done, job.total], ['done', 1, 1])
  const tags = await readTags(file)
  assert.equal(tags.comment, undefined)
  assert.equal(tags.title, 'Song')
})

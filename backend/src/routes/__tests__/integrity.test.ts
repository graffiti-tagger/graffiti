import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { setupEnv, routeApp, finishedJob } from './routeHelpers.js'
import { integrityRoutes } from '../integrity.js'
import { getDb, upsertTrack } from '../../db.js'
import { waitForJob } from '../../jobs.js'
import { fixtures, fixturesProblem, copyTo } from '../../__tests__/integrityFixtures.js'

const env = await setupEnv('integrity')
after(() => env.cleanup())

const post = (url: string, payload?: unknown) => ({ method: 'POST' as const, url, payload: payload as object })

test('GET /api/integrity/runs: each run with its cost, what is left and an estimate', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const file = await copyTo((await fixtures())!.flac, env.library, 'a.flac')
  const st = await stat(file)
  upsertTrack(getDb(), {
    path: file, format: 'flac', file_size: st.size, file_mtime: Math.floor(st.mtimeMs / 1000), file_birthtime: 1, title: null, artist: null,
    albumartist: null, album: null, tracknumber: null, discnumber: null, date: null, genre: null, duration: '0:20', tags_json: '{}',
    health_score: 100, has_cover_art: 0, picture_types: '[]',
  })
  const app = await routeApp(integrityRoutes)
  const { runs } = (await app.inject({ url: '/api/integrity/runs' })).json()
  assert.deepEqual(runs.map((r: { id: string; enabled: boolean; pending: number }) => [r.id, r.enabled, r.pending]),
    [['decode', true, 1], ['spectrum', false, 1], ['acoustid', false, 0], ['musicbrainz', false, 0]])
  assert.match(runs[0].cost.text, /0\.2–0\.8 s per track/)
  assert.deepEqual(runs[0].estimateSec, [0, 1])

  // Starting needs the confirmation the UI asks for
  assert.equal((await app.inject(post('/api/integrity/runs/decode', {}))).statusCode, 400)
  assert.equal((await app.inject(post('/api/integrity/runs/nope', { confirmed: true }))).statusCode, 400)
  const refused = await app.inject(post('/api/integrity/runs/spectrum', { confirmed: true }))
  assert.equal(refused.statusCode, 409)
  assert.match(refused.json().error, /Turn on Fake lossless/)
  const started = await app.inject(post('/api/integrity/runs/decode', { confirmed: true }))
  assert.equal(started.statusCode, 202)
  assert.equal(started.json().plan.pending, 1)
  await waitForJob(started.json().job.id)
  const after = (await app.inject({ url: '/api/integrity/runs' })).json().runs[0]
  assert.deepEqual([after.pending, after.checked, after.job.status], [0, 1, 'done'])
})

test('GET /api/integrity/spectrogram: a PNG of a library file; paths outside the library are refused', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const file = await copyTo((await fixtures())!.fake128, env.library, 'fake.flac')
  const app = await routeApp(integrityRoutes)
  const res = await app.inject({ url: `/api/integrity/spectrogram?path=${encodeURIComponent(file)}` })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'image/png')
  assert.equal(res.rawPayload.subarray(1, 4).toString(), 'PNG')
  assert.equal((await app.inject({ url: `/api/integrity/spectrogram?path=${encodeURIComponent('/etc/passwd')}` })).statusCode, 403)
})

test('POST /api/integrity/recheck: runs a check again on the files that fail it, nothing else', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  const flip = await copyTo(f.flacFlip, env.library, 'recheck-flip.flac')
  const good = await copyTo(f.flac, env.library, 'recheck-good.flac')
  for (const file of [flip, good]) {
    const st = await stat(file)
    upsertTrack(getDb(), {
      path: file, format: 'flac', file_size: st.size, file_mtime: Math.floor(st.mtimeMs / 1000), file_birthtime: 1, title: null, artist: null,
      albumartist: null, album: null, tracknumber: null, discnumber: null, date: null, genre: null, duration: '0:20', tags_json: '{}',
      health_score: 100, has_cover_art: 0, picture_types: '[]',
    })
  }
  const rescanned: string[] = []
  const app = await routeApp(integrityRoutes, { rescanFile: async p => { rescanned.push(p) } })
  const res = await finishedJob(await app.inject(post('/api/integrity/recheck', { paths: [flip], checks: ['decode'] })))
  assert.equal(res.kind, 'recheck')
  assert.deepEqual(res.result, { checked: 1, failed: [] })
  // The decode probe ran on that file only, and its result is stored
  const row = (p: string) => getDb().prepare('SELECT integrity_json, health_score FROM tracks WHERE path = ?').get(p) as { integrity_json: string | null; health_score: number }
  assert.ok(JSON.parse(row(flip).integrity_json!).decode)
  assert.ok(row(flip).health_score < 100)
  assert.equal(row(good).integrity_json, null)
  assert.deepEqual(rescanned, [])

  // Checks taken at scan (track length, structure) re-read the file
  const again = await finishedJob(await app.inject(post('/api/integrity/recheck', { paths: [good], checks: ['track_length', 'm4a_structure'] })))
  assert.deepEqual(again.result, { checked: 1, failed: [] })
  assert.deepEqual(rescanned, [good])

  assert.equal((await app.inject(post('/api/integrity/recheck', { paths: [good], checks: ['nope'] }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/integrity/recheck', { paths: [good] }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/integrity/recheck', { paths: ['/etc/passwd'], checks: ['decode'] }))).statusCode, 403)
})

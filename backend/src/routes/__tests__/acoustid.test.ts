// AcoustID submit, with AcoustID and fpcalc faked.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { acoustidRoutes } from '../acoustid.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getPendingSubmissions } from '../../db.js'
import { readTags } from '../../tagWriter.js'
import type { AcoustIDSubmission } from '../../pipeline/acoustid.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('acoustid')
after(env.cleanup)

const url = '/api/library/acoustid-submit'

test('without an AcoustID user key nothing is submitted', async () => {
  const app = await routeApp(acoustidRoutes)
  assert.equal(badRequest(await app.inject({ method: 'POST', url, payload: { paths: [join(env.library, 'a.flac')] } })), 'No AcoustID user key configured in Settings')
})

test('writes known AcoustID IDs and submits the other files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const config = await readConfig()
  await writeConfig({ ...config, musicbrainz: { ...config.musicbrainz, acoustidUserKey: 'user-key' } })
  const known = await flacFile(join(env.library, 'A', '01.flac'), { title: 'Known' })
  const unknown = await flacFile(join(env.library, 'A', '02.flac'), { title: 'New', tracknumber: '2' })
  const submitted: AcoustIDSubmission[] = []
  const app = await routeApp(acoustidRoutes, {
    fingerprint: async () => ({ fingerprint: 'fp', duration: 1 }),
    acoustidByRecording: async ids => new Map(ids.filter(id => id === 'rec-known').map(id => [id, 'acoustid-known'])),
    acoustidSubmit: async (subs, userKey) => { assert.equal(userKey, 'user-key'); submitted.push(...subs); return [{ index: 0, id: 77 }] },
  })
  const res = await app.inject({ method: 'POST', url, payload: { paths: [known, unknown], recordingIds: { [known]: 'rec-known', [unknown]: 'rec-new' } } })
  assert.deepEqual(res.json(), { ok: true, submitted: 1, acoustidTagsWritten: 1 })
  assert.equal((await readTags(known)).acoustid_id, 'acoustid-known')
  assert.deepEqual(submitted.map(s => [s.recordingId, s.trackTitle, s.trackNo]), [['rec-new', 'New', 2]])
  assert.deepEqual(getPendingSubmissions(getDb()).map(r => [r.submission_id, r.path]), [[77, unknown]])
})

test('refuses invalid input', async () => {
  const app = await routeApp(acoustidRoutes)
  const file = join(env.library, 'a.flac')
  assert.match(badRequest(await app.inject({ method: 'POST', url, payload: { paths: [] } })), /paths must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject({ method: 'POST', url, payload: { paths: [file], recordingIds: { [file]: 5 } } })), /must be string/)
})

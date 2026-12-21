import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { setupEnv } from '../../routes/__tests__/routeHelpers.js'
import { BINS } from '../../__tests__/helpers.js'
import { fixtures, fixturesProblem, copyTo } from '../../__tests__/integrityFixtures.js'
import { readConfig, writeConfig, type Config } from '../../config.js'
import { getDb, getTrackByPath, upsertTrack } from '../../db.js'
import { cancelJob, getJob, waitForJob } from '../../jobs.js'
import { queryEvents } from '../../eventLog.js'
import { healthPolicy, storedTrackHealth } from '../health.js'
import { runPlan, startIntegrityRun, RunRefusedError, type RunServices } from '../integrityRuns.js'
import type { MBReleaseDetail } from '../../musicbrainz/client.js'

const env = await setupEnv('integrity-runs')
after(() => env.cleanup())

/** Adds a file to the index as a scan would (size and mtime from the file). */
async function index(filePath: string, tags: Record<string, string> = {}, duration = '0:20') {
  const st = await stat(filePath)
  upsertTrack(getDb(), {
    path: filePath, format: filePath.split('.').pop()!, file_size: st.size, file_mtime: Math.floor(st.mtimeMs / 1000), file_birthtime: 1,
    title: null, artist: null, albumartist: null, album: null, tracknumber: tags.tracknumber ?? null, discnumber: null, date: null, genre: null,
    duration, tags_json: JSON.stringify(tags), health_score: 100, has_cover_art: 0, picture_types: '[]',
  })
}

const issuesOf = (filePath: string, config: Config) =>
  storedTrackHealth(getTrackByPath(getDb(), filePath)!, healthPolicy(config)).issues.filter(i => i.detail !== undefined).map(i => [i.key, i.detail])

async function withChecks(integrity: Record<string, { enabled: boolean }>): Promise<Config> {
  const config = await readConfig()
  const next = { ...config, healthChecks: { ...config.healthChecks!, integrity: { ...config.healthChecks!.integrity, ...integrity } } }
  await writeConfig(next)
  return readConfig()
}

const reset = () => getDb().prepare('DELETE FROM tracks').run()

test('full decode run: estimate first, then results stored per track, logged, and not checked again', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  reset()
  const good = await copyTo(f.flac, env.library, 'good.flac')
  const flip = await copyTo(f.flacFlip, env.library, 'flip.flac')
  const trunc = await copyTo(f.mp3Trunc, env.library, 'trunc.mp3')
  for (const p of [good, flip, trunc]) await index(p)
  const config = await readConfig()

  const plan = runPlan('decode', config)
  assert.equal(plan.pending, 3)
  assert.equal(plan.checked, 0)
  // 0.2–0.8 s per track
  assert.deepEqual(plan.estimateSec, [1, 2])
  assert.equal(plan.cost.tier, 'slow')
  assert.equal(plan.requests, undefined)

  const { job, done } = startIntegrityRun('decode', config)
  assert.equal(job.kind, 'integrity')
  await done
  const finished = getJob(job.id)!
  assert.equal(finished.status, 'done')
  assert.deepEqual([finished.done, finished.total], [3, 3])
  assert.deepEqual(issuesOf(good, config), [])
  assert.equal(issuesOf(flip, config)[0][0], 'decode')
  assert.equal(issuesOf(trunc, config)[0][0], 'length_mismatch')
  // The stored score follows
  assert.ok(getTrackByPath(getDb(), flip)!.health_score! < 100)

  const events = queryEvents(getDb(), { source: 'integrity' }).events.map(e => [e.level, e.message, e.path])
  assert.ok(events.some(([level, message]) => level === 'info' && /^Full decode started: 3 tracks, estimated 1 s–2 s$/.test(message!)), JSON.stringify(events))
  assert.ok(events.some(([level, , path]) => level === 'warn' && path === flip))
  assert.ok(events.some(([, message]) => /^Full decode finished: 3 tracks checked, 2 problem\(s\), 0 not checked$/.test(message!)))

  // Cached by size and mtime: nothing left to check
  assert.deepEqual([runPlan('decode', config).pending, runPlan('decode', config).checked], [0, 3])
  assert.throws(() => startIntegrityRun('decode', config), RunRefusedError)
  // A changed file is checked again
  await utimes(good, new Date(), new Date(Date.now() + 5000))
  await index(good)
  assert.equal(runPlan('decode', config).pending, 1)
})

test('a run can be cancelled, and the next run carries on from where it stopped', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  reset()
  const paths: string[] = []
  for (let i = 0; i < 8; i++) paths.push(await copyTo(f.flac, env.library, `copy${i}.flac`))
  for (const p of paths) await index(p)
  const config = await readConfig()
  const { job, done } = startIntegrityRun('decode', config)
  while ((getJob(job.id)?.done ?? 0) < 1) await new Promise(r => setTimeout(r, 20))
  assert.equal(cancelJob(job.id), 'cancelling')
  await done
  const cancelled = getJob(job.id)!
  assert.equal(cancelled.status, 'cancelled')
  const left = runPlan('decode', config).pending
  assert.ok(left > 0 && left < 8, `left ${left}`)
  assert.equal(runPlan('decode', config).checked, 8 - left)
  const second = startIntegrityRun('decode', config)
  assert.equal(second.plan.pending, left)
  await second.done
  assert.equal(runPlan('decode', config).pending, 0)
})

test('runs whose checks are all off are refused; costly runs are off until turned on', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  reset()
  await index(await copyTo((await fixtures())!.fake128, env.library, 'fake.flac'))
  const config = await readConfig()
  for (const id of ['spectrum', 'acoustid', 'musicbrainz'] as const) {
    assert.equal(runPlan(id, config).enabled, false, id)
    assert.throws(() => startIntegrityRun(id, config), /Turn on .* in Settings → Tags → Checks first/)
  }
  const off = await withChecks(Object.fromEntries(['decode', 'length_mismatch', 'silent', 'fake_24bit'].map(id => [id, { enabled: false }])))
  assert.throws(() => startIntegrityRun('decode', off), RunRefusedError)
  await withChecks(Object.fromEntries(['decode', 'length_mismatch', 'silent', 'fake_24bit'].map(id => [id, { enabled: true }])))
})

test('fake lossless run: a lossless file from a lossy source is possibly lossy-sourced; AAC in M4A is skipped', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  reset()
  const fake = await copyTo(f.fake128, env.library, 'fake.flac')
  const genuine = await copyTo(f.flac, env.library, 'genuine.flac')
  const aac = await copyTo(f.m4a, env.library, 'aac.m4a')
  const mp3 = await copyTo(f.mp3, env.library, 'lossy.mp3')
  for (const p of [fake, genuine, aac, mp3]) await index(p)
  const config = await withChecks({ fake_lossless: { enabled: true } })
  const plan = runPlan('spectrum', config)
  // FLAC and M4A only; 0.5–1.5 s each
  assert.deepEqual([plan.pending, plan.estimateSec], [3, [2, 5]])
  await startIntegrityRun('spectrum', config).done
  assert.match(issuesOf(fake, config)[0][1]!, /^Possibly lossy-sourced: steep cutoff at 1\d\.\d kHz/)
  assert.deepEqual(issuesOf(genuine, config), [])
  assert.deepEqual(issuesOf(aac, config), [])
  await withChecks({ fake_lossless: { enabled: false } })
})

const REC = '11111111-1111-1111-1111-111111111111'
const OTHER = '22222222-2222-2222-2222-222222222222'

test('AcoustID run: one lookup per tagged track; a mismatch says AcoustID links the audio to a different recording', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  reset()
  const same = await copyTo(f.flac, env.library, 'same.flac')
  const wrong = await copyTo(f.mp3, env.library, 'wrong.mp3')
  const unknown = await copyTo(f.ogg, env.library, 'unknown.ogg')
  const untagged = await copyTo(f.m4a, env.library, 'untagged.m4a')
  await index(same, { MUSICBRAINZ_TRACKID: REC })
  await index(wrong, { musicbrainz_recordingid: REC })
  await index(unknown, { musicbrainz_recordingid: REC })
  await index(untagged)
  const config = await withChecks({ acoustid_recording: { enabled: true } })
  const plan = runPlan('acoustid', config)
  // 3 requests at 3 a second
  assert.deepEqual([plan.pending, plan.requests, plan.service, plan.estimateSec[0]], [3, 3, 'AcoustID', 0])
  assert.equal(runPlan('acoustid', config).cost.tier, 'network')
  const lookups: string[] = []
  const services: RunServices = {
    fingerprint: async p => ({ fingerprint: p, duration: 20 }),
    lookupAcoustID: async fp => {
      lookups.push(fp)
      if (fp === same) return [{ acoustidId: 'a', confidence: 0.9, recordingId: OTHER, recordingIds: [OTHER, REC] }]
      if (fp === wrong) return [{ acoustidId: 'b', confidence: 0.9, recordingId: OTHER, recordingIds: [OTHER] }, { acoustidId: 'c', confidence: 0.2, recordingId: REC, recordingIds: [REC] }]
      return []
    },
    getRelease: async () => { throw new Error('not used') },
  }
  await startIntegrityRun('acoustid', config, services).done
  assert.deepEqual(lookups.sort(), [same, unknown, wrong].sort())
  assert.deepEqual(issuesOf(same, config), [])
  assert.deepEqual(issuesOf(wrong, config), [['acoustid_recording', `AcoustID links this audio to a different recording (${OTHER})`]])
  assert.deepEqual(issuesOf(unknown, config), [])
  // Retagging the file (a new recording ID) makes the old result stale
  getDb().prepare('UPDATE tracks SET tags_json = ? WHERE path = ?').run(JSON.stringify({ musicbrainz_recordingid: OTHER }), wrong)
  assert.deepEqual(issuesOf(wrong, config), [])
  assert.equal(runPlan('acoustid', config).pending, 1)
  await withChecks({ acoustid_recording: { enabled: false } })
})

test('MusicBrainz length run: one request per album; lengths outside max(3 s, 2%) are flagged', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  reset()
  const album = 'aaaaaaaa-0000-0000-0000-000000000001'
  const a1 = await copyTo(f.flac, env.library, 'a1.flac')
  const a2 = await copyTo(f.flac, env.library, 'a2.flac')
  const a3 = await copyTo(f.flac, env.library, 'a3.flac')
  await index(a1, { musicbrainz_releaseid: album, tracknumber: '1' }, '0:20')
  await index(a2, { musicbrainz_releaseid: album, tracknumber: '2' }, '3:20')
  await index(a3, { musicbrainz_releaseid: album, tracknumber: '3' }, '3:00')
  const config = await withChecks({ musicbrainz_length: { enabled: true } })
  const plan = runPlan('musicbrainz', config)
  assert.deepEqual([plan.unit, plan.pending, plan.pendingTracks, plan.requests, plan.service], ['albums', 1, 3, 1, 'MusicBrainz'])
  const track = (position: number, lengthMs: number | null) => ({
    recordingId: `r${position}`, trackId: `t${position}`, title: '', number: String(position), position, discNumber: 1,
    discCount: 1, trackCount: 3, artist: '', artistId: '', lengthMs,
  })
  const requests: string[] = []
  const services: RunServices = {
    fingerprint: async () => { throw new Error('not used') },
    lookupAcoustID: async () => [],
    getRelease: async id => {
      requests.push(id)
      // 3:20 within 3 s (fine); 3:00 against 3:10 is 10 s off, over 3.8 s (2%)
      return { id, tracks: [track(1, 21_000), track(2, 203_000), track(3, 190_000)] } as unknown as MBReleaseDetail
    },
  }
  await startIntegrityRun('musicbrainz', config, services).done
  assert.deepEqual(requests, [album])
  assert.deepEqual(issuesOf(a1, config), [])
  assert.deepEqual(issuesOf(a2, config), [])
  assert.deepEqual(issuesOf(a3, config), [['musicbrainz_length', '3:00 here, 3:10 on MusicBrainz']])
  assert.equal(storedTrackHealth(getTrackByPath(getDb(), a3)!, healthPolicy(config)).issues.find(i => i.key === 'musicbrainz_length')!.severity, 'info')
  await withChecks({ musicbrainz_length: { enabled: false } })
})

test('the run summary goes to Events; the job is listed with its progress', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  reset()
  await index(await copyTo((await fixtures())!.flac, env.library, join('x.flac')))
  const { job } = startIntegrityRun('decode', await readConfig())
  await waitForJob(job.id)
  const info = getJob(job.id)!
  assert.equal(info.label, 'Full decode (1 tracks)')
  assert.deepEqual((info.result as { run: string }).run, 'decode')
  assert.ok(BINS.ffmpeg)
})

test('a decode result marked for a re-check (it read flac\'s ID3v2 warning as an error) is decoded again', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  reset()
  const p = await copyTo(f.flac, env.library, 'recheck.flac')
  await index(p)
  const row = getTrackByPath(getDb(), p)!
  const warning = 'recheck.flac: WARNING, ID3v2 tag found. This is non-standard and strongly discouraged'
  getDb().prepare('UPDATE tracks SET integrity_json = ? WHERE path = ?')
    .run(JSON.stringify({ decode: { size: row.file_size, mtime: row.file_mtime, at: 1, error: warning } }), p)
  const config = await readConfig()
  assert.deepEqual(issuesOf(p, config).map(([k]) => k), ['decode'])
  assert.equal(runPlan('decode', config).pending, 1)
  await startIntegrityRun('decode', config).done
  assert.equal(runPlan('decode', config).pending, 0)
  assert.deepEqual(issuesOf(p, config), [])
})

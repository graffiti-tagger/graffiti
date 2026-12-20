import { test } from 'node:test'
import assert from 'node:assert/strict'
import { durationText, rangeText, estimateLines, etaSeconds, progressText, finishedText, isCostly } from './integrityRuns.js'

test('durationText: seconds, minutes, hours, days', () => {
  assert.equal(durationText(0.4), '1 s')
  assert.equal(durationText(40), '40 s')
  assert.equal(durationText(720), '12 min')
  assert.equal(durationText(50000 / 3), '4 h 38 min')
  assert.equal(durationText(3 * 86400 + 7200), '3 d 2 h')
  assert.equal(rangeText([720, 2880]), 'about 12 min–48 min')
  assert.equal(rangeText([60, 61]), 'about 60 s–61 s')
  assert.equal(rangeText([7200, 7200]), 'about 2 h')
})

test('estimateLines: a CPU run gives the per-track cost; a network run gives the requests at the rate limit', () => {
  const decode = { unit: 'tracks', pending: 3600, checked: 400, pendingTracks: 3600, secPerItem: [0.2, 0.8], estimateSec: [720, 2880] }
  assert.deepEqual(estimateLines(decode), [
    '3,600 tracks to check (400 tracks already checked and unchanged are skipped).',
    '0.2–0.8 s per track, reading every file in full.',
    'Estimated time: about 12 min–48 min.',
  ])
  const acoustid = { unit: 'tracks', pending: 50000, checked: 0, pendingTracks: 50000, service: 'AcoustID', requests: 50000, ratePerSec: 3, estimateSec: [16667, 26667] }
  assert.deepEqual(estimateLines(acoustid), [
    '50,000 tracks to check.',
    '50,000 AcoustID requests at 3 per second.',
    'Estimated time: about 4 h 38 min–7 h 24 min.',
  ])
  const mb = { unit: 'albums', pending: 1, checked: 0, pendingTracks: 12, service: 'MusicBrainz', requests: 1, ratePerSec: 1, estimateSec: [1, 1] }
  assert.equal(estimateLines(mb)[0], '1 album to check, 12 tracks.')
  assert.equal(estimateLines(mb)[1], '1 MusicBrainz request at 1 per second.')
  assert.equal(isCostly(mb), true)
  assert.equal(isCostly(decode), true)
  assert.equal(isCostly({ ...decode, estimateSec: [60, 240] }), false)
})

test('progress: done of total and the time left from the rate so far', () => {
  const job = { status: 'running', unit: 'tracks', done: 0, total: 100, startedAt: 0 }
  assert.equal(etaSeconds(job, 10_000), null)
  assert.equal(progressText(job, 10_000), '0 of 100 tracks · working out the time left')
  // 10 done in 20 s: 90 left at 2 s each
  assert.equal(etaSeconds({ ...job, done: 10 }, 20_000), 180)
  assert.equal(progressText({ ...job, done: 10 }, 20_000), '10 of 100 tracks · about 3 min left')
  assert.equal(progressText({ ...job, done: 10, status: 'cancelling' }, 20_000), '10 of 100 tracks · cancelling')
})

test('finishedText says how a run ended, and that a cancelled one carries on', () => {
  const base = { unit: 'tracks', done: 40, total: 100 }
  assert.equal(finishedText({ ...base, status: 'cancelled' }), 'Cancelled after 40 of 100 tracks. Start it again to carry on.')
  assert.equal(finishedText({ ...base, done: 100, status: 'done', result: { problems: 2, failed: 1 } }), 'Done: 100 tracks checked, 2 problems, 1 not checked.')
  assert.equal(finishedText({ ...base, status: 'failed', error: 'ffmpeg not found' }), 'Stopped: ffmpeg not found')
})

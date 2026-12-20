import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replayGainOutcome, runReplayGainJob } from './replayGainJob.js'

test('runReplayGainJob sends album: true when fixing an album, tagged by its folder', async () => {
  const calls = []
  const client = { run: async (url, body, opts) => { calls.push([url, body, opts.tag]); return undefined } }
  await runReplayGainJob(['/m/A/1.mp3'], { client, album: true })
  await runReplayGainJob(['/m/A/1.mp3'], { client, endpoint: '/api/inbox/replaygain' })
  assert.deepEqual(calls, [
    ['/api/library/replaygain', { paths: ['/m/A/1.mp3'], album: true }, 'replaygain:/m/A'],
    ['/api/inbox/replaygain', { paths: ['/m/A/1.mp3'] }, 'replaygain:/m/A'],
  ])
})

test('replayGainOutcome: success, or the job\'s warning', () => {
  assert.deepEqual(replayGainOutcome(undefined, 2, 'X'), ['ReplayGain written to 2 tracks of X', 'success'])
  assert.deepEqual(replayGainOutcome(undefined, 1), ['ReplayGain written to 1 track', 'success'])
  assert.deepEqual(replayGainOutcome({ warning: 'Album gain still differs.' }, 2, 'X'), ['ReplayGain on X: Album gain still differs.', 'warn'])
})

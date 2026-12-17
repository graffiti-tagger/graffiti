import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sharedSearch } from '../process.js'

test('tracks of one album share a release search', async () => {
  let calls = 0
  const search = sharedSearch(async () => { calls++; return ['release'] })
  await Promise.all([search('Artist', 'Album'), search('artist', 'album')])
  assert.equal(calls, 1)
})

test('a failed release search is tried again for the next track', async () => {
  let calls = 0
  const search = sharedSearch(async () => {
    calls++
    if (calls === 1) throw new Error('MusicBrainz 503')
    return ['release']
  })
  await assert.rejects(search('Artist', 'Album'))
  // Before: the rejected promise stayed cached, so every other track of the
  // album failed with the same error without a new request.
  assert.deepEqual(await search('Artist', 'Album'), ['release'])
  assert.equal(calls, 2)
})

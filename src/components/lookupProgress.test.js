import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lookupStageText } from './lookupProgress.js'

const track = (step, index, name = 'Glass Onion') => ({ stage: 'track', step, index, total: 30, path: `/m/${index}.flac`, name })

test('each track step says which track and what is being done', () => {
  assert.equal(lookupStageText(track('fingerprint', 12), 30), 'Fingerprinting 12 of 30 — Glass Onion')
  assert.equal(lookupStageText(track('acoustid', 12), 30), 'Looking up 12 of 30 on AcoustID — Glass Onion')
  assert.equal(lookupStageText(track('musicbrainz', 12), 30), 'Fetching 12 of 30 from MusicBrainz — Glass Onion')
})

test('the album release lookups count only when there is more than one', () => {
  assert.equal(lookupStageText({ stage: 'releases', index: 1, total: 1 }, 30), 'Fetching the album\'s release from MusicBrainz')
  assert.equal(lookupStageText({ stage: 'releases', index: 2, total: 3 }, 30), 'Fetching the album\'s releases from MusicBrainz (2 of 3)')
})

test('before the first step: how many tracks will be looked up', () => {
  assert.equal(lookupStageText(null, 30), 'Starting the lookup of 30 tracks…')
  assert.equal(lookupStageText(null, 1), 'Starting the lookup of 1 track…')
})

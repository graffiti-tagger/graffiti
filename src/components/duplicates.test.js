import { test } from 'node:test'
import assert from 'node:assert/strict'
import { artText, confirmLabel, destinationText, initialChoices, mergeResults, reasonsText, removalBatches, removalPlan, resultText, sampleText, sizeText } from './duplicates.js'

const sets = [
  { reasons: ['number', 'name'], suggested: '/l/01 S.flac', copies: [{ path: '/l/01 S.flac' }, { path: '/l/01 S (1).flac' }] },
  { reasons: ['number'], suggested: '/l/02 T.flac', copies: [{ path: '/l/02 T.flac' }, { path: '/l/t.mp3' }, { path: '/l/t.m4a' }] },
]

test('the suggested copy is picked to start with; nothing is removed for a set left as it is', () => {
  const choices = initialChoices(sets)
  assert.deepEqual(choices, ['/l/01 S.flac', '/l/02 T.flac'])
  assert.deepEqual(removalPlan(sets, choices), { keep: ['/l/01 S.flac', '/l/02 T.flac'], remove: ['/l/01 S (1).flac', '/l/t.mp3', '/l/t.m4a'] })
  assert.deepEqual(removalPlan(sets, [null, '/l/t.mp3']), { keep: ['/l/t.mp3'], remove: ['/l/02 T.flac', '/l/t.m4a'] })
  assert.deepEqual(removalPlan(sets, [null, null]), { keep: [], remove: [] })
  // A choice that is not one of the set's copies keeps the set as it is
  assert.deepEqual(removalPlan(sets, ['/elsewhere.flac', null]), { keep: [], remove: [] })
  // A possible set (no suggestion) starts with nothing picked
  assert.deepEqual(initialChoices([{ possible: true, suggested: null, copies: [{ path: '/a/1.flac' }, { path: '/b/1.flac' }] }]), [null])
})

test('the plan goes as one request per set acted on; the answers add up', () => {
  assert.deepEqual(removalBatches(sets, ['/l/01 S.flac', null]), [{ keep: ['/l/01 S.flac'], remove: ['/l/01 S (1).flac'] }])
  assert.deepEqual(removalBatches(sets, initialChoices(sets)).map(b => b.remove.length), [1, 2])
  assert.deepEqual(mergeResults([{ moved: [1], deleted: [], errors: [] }, { moved: [2], deleted: [3], errors: [4] }]), { moved: [1, 2], deleted: [3], errors: [4] })
})

test('the confirmation says where each file goes, and how many', () => {
  assert.equal(destinationText('Band/Rec/01 S (1).flac', 'move', '.graffiti-duplicates'), '.graffiti-duplicates/Band/Rec/01 S (1).flac')
  assert.equal(destinationText('Band/Rec/01 S (1).flac', 'delete', '.graffiti-duplicates'), 'deleted')
  assert.equal(confirmLabel('move', 3, '.graffiti-duplicates'), 'Move 3 files to .graffiti-duplicates')
  assert.equal(confirmLabel('delete', 1, '.graffiti-duplicates'), 'Delete 1 file')
})

test('copies are described in short words', () => {
  assert.equal(reasonsText(['number', 'audio']), 'same disc, track number and title; same audio fingerprint')
  assert.equal(sizeText(31_400_000), '31.4 MB')
  assert.equal(sizeText(null), '—')
  assert.equal(sampleText({ sampleRate: 44100, bitDepth: 16 }), '16-bit / 44.1 kHz')
  assert.equal(sampleText({ sampleRate: 48000, bitDepth: null }), '48 kHz')
  assert.equal(artText([3, 4]), 'front, back')
  assert.equal(artText([]), 'none')
  assert.equal(artText(null), 'not read')
  assert.equal(resultText({ moved: [{}], deleted: [], errors: [{ error: 'busy' }] }), '1 moved to the holding folder; 1 not removed: busy')
})

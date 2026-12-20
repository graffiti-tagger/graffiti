import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cellText, splitChanges, bulkChanges, mergePending, pendingValue, writesByTrack, reviewRows } from './edits.js'

const tracks = [
  { id: 1, path: '/m/a/1.flac', title: 'One', albumartist: 'Dov Arkdy', genre: '' },
  { id: 2, path: '/m/a/2.flac', title: 'Two', albumartist: 'Dov Arkady', genre: '  ' },
  { id: 3, path: '/m/a/3.flac', title: '', performer: ['A', 'B'] },
]
const byId = new Map(tracks.map(t => [t.id, t]))

test('cells show lists joined, blanks as empty text', () => {
  assert.equal(cellText(tracks[2], 'performer'), 'A, B')
  assert.equal(cellText(tracks[2], 'missing'), '')
  assert.equal(cellText({ n: 5 }, 'n'), '5')
})

test('filling an empty tag writes now; replacing a value waits for review; no change is dropped', () => {
  const { direct, review } = splitChanges([
    { id: 1, key: 'genre', value: 'Folk' },
    { id: 2, key: 'genre', value: 'Folk' },
    { id: 1, key: 'albumartist', value: 'Dov Arkady' },
    { id: 2, key: 'albumartist', value: 'Dov Arkady' },
    { id: 3, key: 'title', value: '' },
    { id: 3, key: 'performer', value: '' },
  ], byId)
  assert.deepEqual(direct, [{ id: 1, key: 'genre', value: 'Folk' }, { id: 2, key: 'genre', value: 'Folk' }])
  assert.deepEqual(review, [{ id: 1, key: 'albumartist', value: 'Dov Arkady' }, { id: 3, key: 'performer', value: '' }])
})

test('a bulk edit is one change per selected track', () => {
  assert.deepEqual(bulkChanges([1, 2, 9], 'genre', 'Folk', byId), [
    { id: 1, key: 'genre', value: 'Folk' }, { id: 2, key: 'genre', value: 'Folk' },
  ])
})

test('pending changes: a later edit of the same cell wins; editing back to the value drops it', () => {
  let pending = mergePending([], [{ id: 1, key: 'albumartist', value: 'X' }], byId)
  pending = mergePending(pending, [{ id: 1, key: 'albumartist', value: 'Dov Arkady' }], byId)
  assert.deepEqual(pending, [{ id: 1, key: 'albumartist', value: 'Dov Arkady' }])
  assert.equal(pendingValue(pending, 1, 'albumartist'), 'Dov Arkady')
  assert.equal(pendingValue(pending, 1, 'title'), undefined)
  assert.deepEqual(mergePending(pending, [{ id: 1, key: 'albumartist', value: 'Dov Arkdy' }], byId), [])
})

test('writes are grouped per file', () => {
  assert.deepEqual(writesByTrack([
    { id: 1, key: 'genre', value: 'Folk' }, { id: 2, key: 'genre', value: 'Folk' }, { id: 1, key: 'date', value: '2021' },
  ], byId), [
    { id: 1, path: '/m/a/1.flac', tags: { genre: 'Folk', date: '2021' } },
    { id: 2, path: '/m/a/2.flac', tags: { genre: 'Folk' } },
  ])
})

test('the review lists each file with the tag, its value now and after', () => {
  const rows = reviewRows([{ id: 1, key: 'albumartist', value: 'Dov Arkady' }], byId, k => (k === 'albumartist' ? 'Album Artist' : k))
  assert.deepEqual(rows, [{ id: 1, key: 'albumartist', track: 'One', path: '/m/a/1.flac', tag: 'Album Artist', from: 'Dov Arkdy', to: 'Dov Arkady' }])
  // A track with no title is named by its file
  assert.equal(reviewRows([{ id: 3, key: 'performer', value: '' }], byId, k => k)[0].track, '3.flac')
})

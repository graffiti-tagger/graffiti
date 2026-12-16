import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findSelectedTrack, isMultiDisc, trackLabel } from './libraryTracks.js'

const tracks = [
  { path: '/a/1-01.flac', disc: 1, n: 1, title: 'One' },
  { path: '/a/1-02.flac', disc: 1, n: 2, title: 'Two' },
  { path: '/a/2-01.flac', disc: 2, n: 1, title: 'Other one' },
]

test('findSelectedTrack prefers the path, so tracks sharing a number on different discs are distinct', () => {
  assert.equal(findSelectedTrack(tracks, { path: '/a/2-01.flac', n: 1 }).title, 'Other one')
  assert.equal(findSelectedTrack(tracks, { path: '/gone.flac', n: 1 }), undefined)
})

test('findSelectedTrack falls back to the track number for selections without a path', () => {
  assert.equal(findSelectedTrack(tracks, { n: 2 }).title, 'Two')
  assert.equal(findSelectedTrack(tracks, {}), undefined)
  assert.equal(findSelectedTrack(undefined, { n: 1 }), undefined)
})

test('isMultiDisc and trackLabel', () => {
  assert.equal(isMultiDisc(tracks), true)
  assert.equal(isMultiDisc(tracks.slice(0, 2)), false)
  assert.equal(isMultiDisc([]), false)
  assert.equal(trackLabel(tracks[2], true), '2-01')
  assert.equal(trackLabel(tracks[2], false), '01')
  assert.equal(trackLabel({ n: 3 }, true), '1-03')
})

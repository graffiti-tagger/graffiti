import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { relativeTo, pathDiff, pathChanges, initialSelection, libraryRootOf } from './pathReview.js'

const root = '/music'

test('paths are shown relative to the library root', () => {
  assert.equal(relativeTo(root, '/music/A/B/01.flac'), 'A/B/01.flac')
  assert.equal(relativeTo('/music/', '/music/A/01.flac'), 'A/01.flac')
  // Outside the root (should not happen): left whole
  assert.equal(relativeTo(root, '/elsewhere/01.flac'), '/elsewhere/01.flac')
  assert.equal(relativeTo(root, '/musicbox/01.flac'), '/musicbox/01.flac')
  assert.equal(relativeTo(null, '/music/A/01.flac'), '/music/A/01.flac')
})

test('the diff splits off what both paths share', () => {
  assert.deepEqual(pathDiff('Artist/Album/1 - Song.flac', 'Artist/Album/01 - Song.flac'),
    { prefix: 'Artist/Album/', removed: '', added: '0', suffix: '1 - Song.flac' })
  assert.deepEqual(pathDiff('Artist/Album/01 - Song.flac', 'Artist/Album (Deluxe)/01 - Song.flac'),
    { prefix: 'Artist/Album', removed: '', added: ' (Deluxe)', suffix: '/01 - Song.flac' })
  assert.deepEqual(pathDiff('A/x.FLAC', 'A/x.flac'), { prefix: 'A/x.', removed: 'FLAC', added: 'flac', suffix: '' })
})

test('the diff never lets prefix and suffix overlap', () => {
  const d = pathDiff('aa', 'aaa')
  assert.equal(d.prefix + d.removed + d.suffix, 'aa')
  assert.equal(d.prefix + d.added + d.suffix, 'aaa')
})

test('a path that differs only in Unicode normalization does not visibly change', () => {
  const nfd = 'Björk/Debut/01.flac'
  const nfc = 'Björk/Debut/01.flac'
  assert.equal(pathChanges(nfd, nfc), false)
  assert.equal(pathChanges('A/1.flac', 'A/01.flac'), true)
  assert.equal(pathChanges('A/x.FLAC', 'A/x.flac'), true)
  assert.equal(pathChanges('A/1.flac', 'A/1.flac'), false)
})

test('only moves that visibly change the path start ticked', () => {
  const results = [
    { path: '/music/A/1.flac', destination: '/music/A/01.flac' },
    { path: '/music/Björk/01.flac', destination: '/music/Björk/01.flac' },
    { path: '/music/C/01.flac', error: 'Invalid stored tags' },
  ]
  assert.deepEqual(initialSelection(results), { '/music/A/1.flac': true })
})

test('the library root comes from the server, or else the folder all paths share', () => {
  assert.equal(libraryRootOf('/music', []), '/music')
  assert.equal(libraryRootOf(undefined, [
    { path: '/srv/music/A/1.flac', destination: '/srv/music/A/01.flac' },
    { path: '/srv/music/B/x/2.flac', destination: '/srv/music/B/x/02.flac' },
  ]), '/srv/music')
  assert.equal(libraryRootOf(undefined, []), null)
})

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { promoteOutcome } from './promoteOutcome.js'

const paths = ['/inbox/A/01.flac', '/inbox/A/02.flac']

test('a promote where every file failed is reported as failed', () => {
  // What /api/inbox/promote answers when nothing moved: 500, no "promoted" key
  const data = { error: 'A file already exists at /music/A/01.flac', errors: [
    { path: paths[0], error: 'A file already exists at /music/A/01.flac' },
    { path: paths[1], error: 'A file already exists at /music/A/02.flac' },
  ] }
  const outcome = promoteOutcome(false, data, paths)
  assert.deepEqual(outcome.promoted, [])
  assert.deepEqual(outcome.failed.map(f => f.path), paths)
  assert.match(outcome.message, /2 files were not moved to the library: A file already exists at \/music\/A\/01\.flac/)
})

test('a partly failed promote marks only the moved files as promoted', () => {
  const data = { promoted: ['/music/A/01.flac'], errors: [{ path: paths[1], error: '2 files in this batch would be saved as /music/A/02.flac' }] }
  const outcome = promoteOutcome(true, data, paths)
  assert.deepEqual(outcome.promoted, [paths[0]])
  assert.deepEqual(outcome.failed, [{ path: paths[1], error: '2 files in this batch would be saved as /music/A/02.flac' }])
  assert.match(outcome.message, /1 file was not moved to the library/)
})

test('a failed request without per-file errors fails every file', () => {
  const outcome = promoteOutcome(false, { error: 'libraryPath not configured' }, paths)
  assert.deepEqual(outcome.promoted, [])
  assert.deepEqual(outcome.failed, paths.map(path => ({ path, error: 'libraryPath not configured' })))
})

test('a clean promote has no message', () => {
  const outcome = promoteOutcome(true, { promoted: ['/music/A/01.flac', '/music/A/02.flac'], errors: [] }, paths)
  assert.deepEqual(outcome.promoted, paths)
  assert.deepEqual(outcome.failed, [])
  assert.equal(outcome.message, null)
})

test('a file moved to the library whose original stayed behind counts as promoted, with an FYI', () => {
  const warning = 'Moved to /music/A/01.flac, but the original could not be removed from the inbox: EACCES: permission denied'
  const data = { promoted: ['/music/A/01.flac', '/music/A/02.flac'], errors: [], warnings: [{ path: paths[0], warning }] }
  const outcome = promoteOutcome(true, data, paths)
  assert.deepEqual(outcome.promoted, paths)
  assert.deepEqual(outcome.failed, [])
  assert.deepEqual(outcome.leftBehind, [{ path: paths[0], warning }])
  assert.equal(outcome.message, null)
  assert.match(outcome.notice, /1 file is in the library, but its original could not be removed from the inbox: EACCES/)
})

test('a clean promote has no FYI', () => {
  const outcome = promoteOutcome(true, { promoted: ['/music/A/01.flac'], errors: [], warnings: [] }, [paths[0]])
  assert.deepEqual(outcome.leftBehind, [])
  assert.equal(outcome.notice, null)
})

test('folder images left in the inbox are reported, except while the album is still there', () => {
  const data = { promoted: ['/music/A/01.flac', '/music/A/02.flac'], errors: [], folderImages: { moved: ['/music/A/front.jpg'], left: [
    { path: '/inbox/A/cover.jpg', reason: 'cover.jpg already exists in /music/A; the inbox copy was left' },
  ] } }
  const outcome = promoteOutcome(true, data, paths)
  assert.match(outcome.imagesNotice, /cover\.jpg already exists in \/music\/A; the inbox copy was left/)
  const partial = promoteOutcome(true, { promoted: ['/music/A/01.flac'], folderImages: { moved: [], left: [
    { path: '/inbox/A/cover.jpg', reason: 'Some of the album is still in the inbox' },
  ] } }, paths)
  assert.equal(partial.imagesNotice, null)
  assert.equal(promoteOutcome(true, { promoted: [] }, paths).imagesNotice, null)
})

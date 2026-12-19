import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { deleteOutcome } from './deleteOutcome.js'

const paths = ['/m/a.flac', '/m/b.flac', '/m/c.flac']

test('every file deleted', () => {
  const o = deleteOutcome({ deleted: paths, errors: [] }, paths)
  assert.equal(o.allDeleted, true)
  assert.equal(o.deletedCount, 3)
  assert.deepEqual(o.failed, [])
})

test('a 200 with per-file errors is a partial delete', () => {
  const o = deleteOutcome({ deleted: ['/m/a.flac'], errors: [{ path: '/m/b.flac', error: 'EACCES' }, { path: '/m/c.flac', error: 'EBUSY' }] }, paths)
  assert.equal(o.allDeleted, false)
  assert.equal(o.deletedCount, 1)
  assert.deepEqual(o.failed, [{ path: '/m/b.flac', error: 'EACCES' }, { path: '/m/c.flac', error: 'EBUSY' }])
  assert.equal(o.message, '1 deleted, 2 failed')
})

test('a body without deleted/errors counts as all deleted (older backend)', () => {
  const o = deleteOutcome({}, paths)
  assert.equal(o.allDeleted, true)
  assert.equal(o.deletedCount, 3)
})

test('null body counts as all deleted', () => {
  assert.equal(deleteOutcome(null, paths).allDeleted, true)
})

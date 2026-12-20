import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { initialDryRun, albumStatusLabel, isResolved } from './batchRefetch.js'

test('a new refetch run starts as a preview', () => {
  assert.equal(initialDryRun(null), true)
  assert.equal(initialDryRun(undefined), true)
})

test('a saved run keeps the mode it was started in', () => {
  assert.equal(initialDryRun({ dryRun: false }), false)
  assert.equal(initialDryRun({ dryRun: true }), true)
})

test('an album label shows a failed or partly written apply, not "preview"', () => {
  assert.equal(albumStatusLabel({ status: 'done', previewed: true }), 'preview')
  assert.equal(albumStatusLabel({ status: 'done', previewed: false }), 'done')
  assert.equal(albumStatusLabel({ status: 'error', previewed: true }), 'error')
  assert.equal(albumStatusLabel({ status: 'warn', previewed: false }), 'partly written')
  assert.equal(albumStatusLabel({ status: 'skipped' }), 'skipped')
})

test('partly written and failed albums are retried on resume', () => {
  assert.equal(isResolved('done'), true)
  assert.equal(isResolved('skipped'), true)
  assert.equal(isResolved('warn'), false)
  assert.equal(isResolved('error'), false)
})

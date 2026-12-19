import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { initialDryRun } from './batchRefetch.js'

test('a new refetch run starts as a preview', () => {
  assert.equal(initialDryRun(null), true)
  assert.equal(initialDryRun(undefined), true)
})

test('a saved run keeps the mode it was started in', () => {
  assert.equal(initialDryRun({ dryRun: false }), false)
  assert.equal(initialDryRun({ dryRun: true }), true)
})

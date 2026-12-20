import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cancelledText, isRunningJob } from './jobs.js'

test('cancelledText says how far the job got, with its unit', () => {
  assert.equal(cancelledText({ done: 3, total: 10, unit: 'files' }), 'Cancelled after 3 of 10 files')
  assert.equal(cancelledText({ done: 1, total: 4, unit: 'albums' }), 'Cancelled after 1 of 4 albums')
  assert.equal(cancelledText({ done: 0, total: 2, unit: 'items' }), 'Cancelled after 0 of 2')
  assert.equal(cancelledText({ done: 2, total: 5 }, 'folders'), 'Cancelled after 2 of 5 folders')
  assert.equal(cancelledText(null), 'Cancelled after 0 of 0')
})

test('a job is running until it has stopped', () => {
  assert.equal(isRunningJob({ status: 'running' }), true)
  assert.equal(isRunningJob({ status: 'cancelling' }), true)
  for (const status of ['cancelled', 'done', 'failed']) assert.equal(isRunningJob({ status }), false)
  assert.equal(isRunningJob(undefined), false)
})

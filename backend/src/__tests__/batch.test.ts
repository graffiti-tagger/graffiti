import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig } from '../config.js'
import { startBatchJob, waitForBatchJob } from '../batch.js'

test('a file already in a running job is skipped by a second job, not processed twice', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-batch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  const shared = join(dir, 'shared.flac')
  const other = join(dir, 'other.flac')
  await writeFile(shared, 'not really audio')
  await writeFile(other, 'not really audio')
  const config = { ...await readConfig(), inboxPath: dir }

  const first = startBatchJob([shared], config, { replaygain: false, promote: false })
  const second = startBatchJob([shared, other], config, { replaygain: false, promote: false })
  await Promise.all([waitForBatchJob(first.id), waitForBatchJob(second.id)])

  assert.deepEqual(second.skipped, [shared])
  assert.equal(second.total, 1)
  assert.equal(second.processed, 1, 'only the file no other job had')

  // Once the first job has finished, the file can be processed again.
  const third = startBatchJob([shared], config, { replaygain: false, promote: false })
  await waitForBatchJob(third.id)
  assert.deepEqual(third.skipped, [])
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFiles } from './writeTags.js'

test('each file is written once; failures are reported per file and the rest still write', async () => {
  const calls = []
  const put = async (path, tags) => {
    calls.push([path, tags])
    if (path === '/bad.flac') throw new Error('read-only')
  }
  const result = await writeFiles([
    { id: 1, path: '/a.flac', tags: { genre: 'Folk' } },
    { id: 2, path: '/bad.flac', tags: { genre: 'Folk' } },
    { id: 3, path: '/c.flac', tags: { genre: 'Folk', date: '2001' } },
  ], put, 2)
  assert.equal(calls.length, 3)
  assert.deepEqual(result.written, [1, 3])
  assert.deepEqual(result.failed, [{ id: 2, path: '/bad.flac', error: 'read-only' }])
})

test('no more than the limit run at once', async () => {
  let running = 0
  let most = 0
  const put = async () => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 5)); running-- }
  await writeFiles(Array.from({ length: 10 }, (_, i) => ({ id: i, path: `/${i}`, tags: {} })), put, 3)
  assert.equal(most, 3)
})

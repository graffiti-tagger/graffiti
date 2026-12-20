import { test } from 'node:test'
import assert from 'node:assert/strict'
import { treeUrl, writeTags } from './libraryApi.js'

test('tree URLs encode names', () => {
  assert.equal(treeUrl.artists(), '/api/library/tree')
  assert.equal(treeUrl.albums('AC/DC & co'), '/api/library/tree/albums?artist=AC%2FDC+%26+co')
  assert.equal(treeUrl.tracks('A', 'B?'), '/api/library/tree/tracks?artist=A&album=B%3F')
  assert.equal(treeUrl.paths('A'), '/api/library/tree/paths?artist=A')
  assert.equal(treeUrl.search('ros é'), '/api/library/tree/search?q=ros+%C3%A9')
})

test('writeTags writes each file and reports the ones that failed', async () => {
  const calls = []
  const put = async (path, tags) => { calls.push([path, tags]); if (path === '/bad') throw new Error('read-only') }
  const r = await writeTags([{ path: '/ok', tags: { genre: 'x' } }, { path: '/bad', tags: { genre: 'x' } }], put)
  assert.deepEqual(calls, [['/ok', { genre: 'x' }], ['/bad', { genre: 'x' }]])
  assert.deepEqual(r, { written: ['/ok'], failed: [{ path: '/bad', error: 'read-only' }] })
})

test('writeTags reports progress, and a cancel stops before the next file', async () => {
  const seen = []
  const cancel = new AbortController()
  const put = async path => { if (path === '/2') cancel.abort() }
  const writes = ['/1', '/2', '/3', '/4'].map(path => ({ path, tags: { genre: 'x' } }))
  const r = await writeTags(writes, put, { parallel: 1, signal: cancel.signal, onProgress: (done, total) => seen.push(`${done}/${total}`) })
  assert.deepEqual(seen, ['0/4', '1/4', '2/4'])
  assert.deepEqual(r.written, ['/1', '/2'])
  assert.deepEqual(r.failed.map(f => f.path), ['/3', '/4'])
  assert.match(r.failed[0].error, /Cancelled/)
})

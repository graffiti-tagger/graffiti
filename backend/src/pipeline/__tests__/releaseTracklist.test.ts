import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchReleaseTracklist } from '../musicbrainz.js'

test('fetchReleaseTracklist keeps per-track artist credits with join phrases', async () => {
  const originalFetch = globalThis.fetch
  const order: string[] = []
  globalThis.fetch = async () => {
    order.push('fetch')
    return Response.json({
      id: 'rel', title: 'Joe Strummer 003', date: '2026-11-20',
      'artist-credit': [{ name: 'Joe Strummer', artist: { id: 'joe', name: 'Joe Strummer' } }],
      'release-group': { id: 'rg' },
      media: [
        { position: 1, tracks: [{ id: 't1', number: '1', position: 1, title: 'Surf City',
          'artist-credit': [{ name: 'The 101ers', artist: { id: '101ers', name: 'The 101ers' } }],
          recording: { id: 'r1' } }] },
        { position: 3, tracks: [{ id: 't2', number: '6', position: 6, title: 'Motor Boys Motor',
          'artist-credit': [
            { name: 'Joe Strummer', joinphrase: ' & ', artist: { id: 'joe', name: 'Joe Strummer' } },
            { name: 'The 101ers', artist: { id: '101ers', name: 'The 101ers' } },
          ],
          recording: { id: 'r2' } }] },
      ],
    })
  }
  try {
    const rel = await fetchReleaseTracklist('rel', undefined, async () => { order.push('limit') })
    assert.deepEqual(order, ['limit', 'fetch'])
    assert.equal(rel.artist, 'Joe Strummer')
    assert.equal(rel.releaseGroupId, 'rg')
    assert.deepEqual(rel.tracks.map(t => [t.artist, t.artistId, t.discNumber, t.position, t.recordingId]), [
      ['The 101ers', '101ers', 1, 1, 'r1'],
      ['Joe Strummer & The 101ers', 'joe', 3, 6, 'r2'],
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

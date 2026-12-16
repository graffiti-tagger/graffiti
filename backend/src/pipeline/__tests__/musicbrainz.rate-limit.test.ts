import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lookupReleasesText } from '../musicbrainz.js'

test('MusicBrainz release search acquires its limiter before fetch', async () => {
  const originalFetch = globalThis.fetch
  const order: string[] = []
  globalThis.fetch = async () => {
    order.push('fetch')
    return new Response(JSON.stringify({ releases: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })

  }
  try {
    await lookupReleasesText('Artist', 'Album', undefined, 10, async () => { order.push('limit') })
    assert.deepEqual(order, ['limit', 'fetch'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('release search uses credited artist names and join phrases', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ releases: [{
    id: 'release', title: 'Album', score: 100,
    'artist-credit': [
      { name: 'Artist Alias', joinphrase: ' & ', artist: { name: 'Canonical Artist' } },
      { artist: { name: 'Guest' } },
    ],
  }] })
  try {
    const [release] = await lookupReleasesText('Artist Alias & Guest', 'Album')
    assert.equal(release.artist, 'Artist Alias & Guest')
  } finally {
    globalThis.fetch = originalFetch
  }
})

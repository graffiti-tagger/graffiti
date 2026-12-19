import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { findExactReleaseCandidate, findConfidentReleaseCandidate, explainReleaseRejection, preserveMorePreciseDate, groupByAlbum } from '../refetchAlbums.js'
import { lookupReleasesTextWithRetry } from '../musicbrainz.js'
import type { MBReleaseCandidate } from '../musicbrainz.js'

function candidate(overrides: Partial<MBReleaseCandidate> = {}): MBReleaseCandidate {
  return {
    id: 'release-id',
    title: 'Album Title',
    artist: 'Artist Name',
    date: '2000',
    country: null,
    format: null,
    totalTracks: 10,
    status: 'Official',
    score: 100,
    disambiguation: null,
    ...overrides,
  }
}

describe('album refetch candidate selection', () => {
  test('selects an exact normalized artist and album instead of a high-scoring near match', () => {
    const nearMatch = candidate({ id: 'wrong-artist', artist: 'Other Artist', score: 100 })
    const exactMatch = candidate({ id: 'exact', artist: 'Artíst Name', title: 'Album: Title', score: 90 })
    assert.equal(findExactReleaseCandidate([nearMatch, exactMatch], 'Artist Name', 'Album Title')?.id, 'exact')
  })

  test('rejects candidates that differ in album or artist', () => {
    assert.equal(findExactReleaseCandidate([
      candidate({ title: 'Album Title (Deluxe)' }),
      candidate({ artist: 'Different Artist' }),
    ], 'Artist Name', 'Album Title'), undefined)
  })

  test('selects the single highest-scoring exact match with the complete track count above the threshold', () => {
    const find = (candidates: MBReleaseCandidate[]) => findConfidentReleaseCandidate(candidates, 'Artist Name', 'Album Title', 10, 90)
    assert.equal(find([candidate({ score: 90 })]), undefined)
    assert.equal(find([candidate({ totalTracks: 11 })]), undefined)
    assert.equal(find([candidate({ artist: 'Other' })]), undefined)
    assert.equal(find([candidate({ id: 'a' }), candidate({ id: 'b', score: 95 })])?.id, 'a')
    assert.equal(find([candidate({ id: 'wrong', totalTracks: 11 }), candidate({ id: 'right', score: 95 })])?.id, 'right')
  })

  test('explains which automatic matching safeguard rejected the results', () => {
    const explain = (candidates: MBReleaseCandidate[]) => explainReleaseRejection(candidates, 'Artist Name', 'Album Title', 10, 95)
    assert.match(explain([]), /No MusicBrainz search results/)
    assert.match(explain([candidate({ score: 95 })]), /above 95%/)
    assert.match(explain([candidate({ artist: 'Other' })]), /exact artist and album/)
    assert.match(explain([candidate({ totalTracks: 11 })]), /10 tracks/)
  })
})

describe('album refetch search retries', () => {
  for (const scenario of [
    { name: 'succeeds on the final retry', statuses: [503, 503, 503, 200], delays: [1000, 3000, 5000], error: undefined },
    { name: 'skips after three retries', statuses: [503, 503, 503, 503], delays: [1000, 3000, 5000], error: /MusicBrainz search HTTP 503/ },
    { name: 'stops retrying after success', statuses: [503, 200], delays: [1000], error: undefined },
    { name: 'does not retry other HTTP errors', statuses: [404], delays: [], error: /MusicBrainz search HTTP 404/ },
  ]) {
    test(scenario.name, async t => {
      const delays: number[] = []
      const order: string[] = []
      t.mock.method(globalThis, 'setTimeout', ((callback: () => void, delay: number) => {
        delays.push(delay)
        queueMicrotask(callback)
        return 0
      }) as typeof setTimeout)
      let calls = 0
      t.mock.method(globalThis, 'fetch', async () => {
        order.push('fetch')
        const status = scenario.statuses[calls++]
        return status === 200 ? Response.json({ releases: [] }) : new Response(null, { status })
      })
      const search = () => lookupReleasesTextWithRetry('Artist', 'Album', undefined, 100, async () => { order.push('limit') })
      if (scenario.error) await assert.rejects(search, scenario.error)
      else assert.deepEqual(await search(), [])
      assert.equal(calls, scenario.statuses.length)
      assert.deepEqual(delays, scenario.delays)
      assert.deepEqual(order, Array.from({ length: calls }, () => ['limit', 'fetch']).flat())
    })
  }
})

describe('album refetch date precision', () => {
  test('does not replace a full existing date with a year-only MusicBrainz date', () => {
    assert.equal(preserveMorePreciseDate('1998-05-12', '1998'), '1998-05-12')
  })

  test('uses a more precise MusicBrainz date and fills a missing date', () => {
    assert.equal(preserveMorePreciseDate('1998', '1998-05-12'), '1998-05-12')
    assert.equal(preserveMorePreciseDate(undefined, '1998'), '1998')
  })
})

describe('album refetch grouping', () => {
  function track(overrides: Partial<import('../db.js').TrackRow> = {}): import('../db.js').TrackRow {
    return {
      id: 1,
      path: '/music/album/track.flac',
      format: 'flac',
      file_size: 1000,
      file_mtime: 1000,
      file_birthtime: 1000,
      title: 'Track',
      artist: 'Artist',
      albumartist: 'Artist',
      album: 'Album',
      tracknumber: '1',
      discnumber: null,
      date: '2000',
      genre: null,
      duration: '3:00',
      tags_json: '{}',
      scanned_at: 1000,
      ...overrides,
    }
  }

  test('groups tracks with the same albumartist+album but different release IDs into one group', () => {
    const groups = groupByAlbum([
      track({ path: '/a/1.flac', tags_json: JSON.stringify({ musicbrainz_releaseid: 'release-a' }) }),
      track({ path: '/a/2.flac', tags_json: JSON.stringify({ musicbrainz_releaseid: 'release-b' }) }),
      track({ path: '/a/3.flac', tags_json: '{}' }),
    ])
    assert.equal(groups.length, 1)
    assert.equal(groups[0].paths.length, 3)
    assert.equal(groups[0].releaseId, 'release-a')
    assert.deepEqual(groups[0].releaseIds, ['release-a', 'release-b'])
  })

  test('keeps separate groups for different album/artist names', () => {
    const groups = groupByAlbum([
      track({ path: '/a/1.flac', albumartist: 'A', album: 'Album 1' }),
      track({ path: '/b/1.flac', albumartist: 'A', album: 'Album 2' }),
    ])
    assert.equal(groups.length, 2)
    assert.equal(groups[0].album, 'Album 1')
    assert.equal(groups[1].album, 'Album 2')
  })
})

describe('automatic refetch never guesses between equally good releases', () => {
  const find = (candidates: MBReleaseCandidate[]) => findConfidentReleaseCandidate(candidates, 'Artist Name', 'Album Title', 10, 90)

  test('a tie at the top score selects nothing', () => {
    // e.g. the CD, remaster and vinyl pressings all scoring 100
    assert.equal(find([candidate({ id: 'cd' }), candidate({ id: 'vinyl' })]), undefined)
    assert.equal(find([candidate({ id: 'a', score: 95 }), candidate({ id: 'b' }), candidate({ id: 'c' })]), undefined)
  })

  test('the skip reason says the releases were tied', () => {
    const why = explainReleaseRejection([candidate({ id: 'cd' }), candidate({ id: 'vinyl' })], 'Artist Name', 'Album Title', 10, 90)
    assert.match(why, /2 equally good releases/)
  })
})

describe('groupByAlbum keeps separate folders apart', () => {
  test('two copies of an album in different folders are different groups', () => {
    const row = (path: string) => ({ path, albumartist: 'Weezer', artist: 'Weezer', album: 'Weezer', tags_json: '{}' }) as never
    const groups = groupByAlbum([row('/music/Weezer/Weezer (1994)/01.flac'), row('/music/Weezer/Weezer (2001)/01.flac'), row('/music/Weezer/Weezer (1994)/02.flac')])
    assert.deepEqual(groups.map(g => g.paths.length).sort(), [1, 2])
  })
})

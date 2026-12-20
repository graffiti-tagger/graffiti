import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { findExactReleaseCandidate, findConfidentReleaseCandidate, explainReleaseRejection, explainExactRejection, preserveMorePreciseDate, groupByAlbum } from '../refetchAlbums.js'
import type { MBReleaseCandidate } from '../../musicbrainz/client.js'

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
    assert.equal(findExactReleaseCandidate([nearMatch, exactMatch], 'Artist Name', 'Album Title', 10)?.id, 'exact')
  })

  test('rejects candidates that differ in album or artist', () => {
    assert.equal(findExactReleaseCandidate([
      candidate({ title: 'Album Title (Deluxe)' }),
      candidate({ artist: 'Different Artist' }),
    ], 'Artist Name', 'Album Title', 10), undefined)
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

// Search retries on 503 are tested with the client (musicbrainz/__tests__/client.test.ts).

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

describe('manual refetch checks track count and ties', () => {
  const find = (candidates: MBReleaseCandidate[], groups: string[] = []) =>
    findExactReleaseCandidate(candidates, 'Artist Name', 'Album Title', 10, groups)
  const explain = (candidates: MBReleaseCandidate[], groups: string[] = []) =>
    explainExactRejection(candidates, 'Artist Name', 'Album Title', 10, groups)

  test('skips an edition with a different track count, even when it is listed first', () => {
    assert.equal(find([candidate({ id: 'deluxe', totalTracks: 14 }), candidate({ id: 'standard', score: 80 })])?.id, 'standard')
    assert.equal(find([candidate({ totalTracks: 14 })]), undefined)
    assert.match(explain([candidate({ totalTracks: 14 })]), /No exact match with 10 tracks/)
  })

  test('takes the higher score among complete exact matches', () => {
    assert.equal(find([candidate({ id: 'low', score: 80 }), candidate({ id: 'high', score: 95 })])?.id, 'high')
  })

  test('a tie picks nothing and says a choice is needed', () => {
    assert.equal(find([candidate({ id: 'cd' }), candidate({ id: 'vinyl' })]), undefined)
    assert.match(explain([candidate({ id: 'cd' }), candidate({ id: 'vinyl' })]), /2 equally good releases; choose the release manually/)
  })

  test('has no score threshold', () => {
    assert.equal(find([candidate({ id: 'only', score: 20 })])?.id, 'only')
    assert.doesNotMatch(explain([candidate({ artist: 'Other' })]), /threshold/)
  })

  test('the release group the files are tagged with decides between tied releases', () => {
    const tied = [candidate({ id: 'a', releaseGroupId: 'rg-a' }), candidate({ id: 'b', releaseGroupId: 'rg-b' })]
    assert.equal(find(tied, ['rg-b'])?.id, 'b')
  })

  test('a release outside the files\' release group is not taken', () => {
    assert.equal(find([candidate({ id: 'a', releaseGroupId: 'rg-a' })], ['rg-b']), undefined)
    assert.match(explain([candidate({ id: 'a', releaseGroupId: 'rg-a' })], ['rg-b']), /release group rg-b/)
  })
})

describe('groupByAlbum reads MusicBrainz IDs through the canonical keys', () => {
  const row = (path: string, tags: Record<string, unknown>) =>
    ({ path, albumartist: 'A', artist: 'A', album: 'B', tags_json: JSON.stringify(tags) }) as never

  test('release and release group IDs from Picard names', () => {
    const [group] = groupByAlbum([
      row('/m/1.flac', { MUSICBRAINZ_ALBUMID: 'rel-1', MUSICBRAINZ_RELEASEGROUPID: 'rg-1' }),
      row('/m/2.flac', { musicbrainz_releasegroupid: 'rg-2', musicbrainz_releaseid: 'rel-1' }),
    ])
    assert.deepEqual(group.releaseIds, ['rel-1'])
    assert.deepEqual(group.releaseGroupIds, ['rg-1', 'rg-2'])
  })
})

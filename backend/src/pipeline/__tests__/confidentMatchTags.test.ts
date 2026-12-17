import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { confidentMatchTags, shouldFetchCoverArt } from '../process.js'
import type { MBRecording, MBRelease } from '../musicbrainz.js'

const rel: MBRelease = {
  id: 'rel', title: 'Revolver', date: '2009-09-09', status: 'Official', trackNumber: 'A1', trackCount: 14,
  discNumber: '1', discCount: 1, totalTracks: 14, labelName: null, labelCatalogNo: null, country: null,
  format: null, disambiguation: null, releaseGroupId: 'rg', releaseTrackId: 'rt', albumArtist: 'The Beatles',
}
const match: MBRecording = {
  id: 'rec', title: 'Taxman', artist: 'The Beatles', artistId: 'art', durationMs: null, genres: ['rock'], releases: [rel],
}

describe('a confident match fills gaps and never overwrites curated tags', () => {
  test('existing values are kept, including the full date and track numbers', () => {
    const existing = {
      title: 'Taxman (2009 Remaster)', artist: 'Beatles, The', albumartist: 'Beatles, The', album: 'Revolver [Remastered]',
      date: '1966-08-05', tracknumber: '1', tracktotal: '14', genre: 'Pop',
    }
    const writes = confidentMatchTags(existing, match, rel, 'aid')
    for (const key of Object.keys(existing)) {
      assert.ok(!(key in writes) || writes[key] === existing[key as keyof typeof existing], `${key} must not be overwritten`)
    }
  })

  test('empty tags are filled, without cutting the date to a year', () => {
    const writes = confidentMatchTags({ title: '', album: '  ' }, match, rel, 'aid')
    assert.equal(writes.title, 'Taxman')
    assert.equal(writes.album, 'Revolver')
    assert.equal(writes.albumartist, 'The Beatles')
    assert.equal(writes.date, '2009-09-09')
    assert.equal(writes.tracknumber, 'A1')
    assert.equal(writes.genre, 'rock')
  })

  test('identifier tags are always written', () => {
    const writes = confidentMatchTags({ title: 'x' }, match, rel, 'aid')
    assert.equal(writes.musicbrainz_recordingid, 'rec')
    assert.equal(writes.musicbrainz_releaseid, 'rel')
    assert.equal(writes.acoustid_id, 'aid')
  })
})

describe('cover art is only fetched for a match that would be written without review', () => {
  const base = { bestMatch: match, albumMismatch: false, confidence: 0.95, isDuplicate: false }
  test('confident, agreeing, not a duplicate: fetch', () => {
    assert.equal(shouldFetchCoverArt(base, 0.85), true)
  })
  test('low confidence, album mismatch or duplicate: leave the file alone until review', () => {
    assert.equal(shouldFetchCoverArt({ ...base, confidence: 0.5 }, 0.85), false)
    assert.equal(shouldFetchCoverArt({ ...base, albumMismatch: true }, 0.85), false)
    assert.equal(shouldFetchCoverArt({ ...base, isDuplicate: true }, 0.85), false)
    assert.equal(shouldFetchCoverArt({ ...base, bestMatch: null }, 0.85), false)
  })
})

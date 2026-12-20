import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { confidentMatchTags, identifierConflicts, shouldFetchCoverArt } from '../process.js'
import type { MBRecording, MBRelease } from '../../musicbrainz/client.js'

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

  test('empty identifier tags are filled', () => {
    const writes = confidentMatchTags({ title: 'x', musicbrainz_releaseid: '' }, match, rel, 'aid')
    assert.equal(writes.musicbrainz_recordingid, 'rec')
    assert.equal(writes.musicbrainz_releaseid, 'rel')
    assert.equal(writes.musicbrainz_artistid, 'art')
    assert.equal(writes.musicbrainz_releasegroupid, 'rg')
    assert.equal(writes.musicbrainz_releasetrackid, 'rt')
    assert.equal(writes.acoustid_id, 'aid')
  })

  test('identifier tags the file already has are kept, including under another name', () => {
    const existing = {
      musicbrainz_recordingid: 'mine-rec', acoustid_id: 'mine-aid', musicbrainz_albumid: 'mine-rel',
      musicbrainz_releasetrackid: 'mine-rt',
    }
    const writes = confidentMatchTags(existing, match, rel, 'aid')
    for (const key of ['musicbrainz_recordingid', 'acoustid_id', 'musicbrainz_releaseid', 'musicbrainz_albumid',
      'musicbrainz_releasetrackid', 'musicbrainz_trackid']) {
      assert.ok(!(key in writes), `${key} must not be written`)
    }
    // Identifiers the file lacks are still filled
    assert.equal(writes.musicbrainz_releasegroupid, 'rg')
  })
})

describe('Picard\'s MUSICBRAINZ_TRACKID', () => {
  test('counts as the recording ID, not the release track ID', () => {
    const writes = confidentMatchTags({ musicbrainz_trackid: 'mine-rec' }, match, rel, 'aid')
    assert.ok(!('musicbrainz_recordingid' in writes), 'no second recording ID')
    assert.equal(writes.musicbrainz_releasetrackid, 'rt')
    assert.deepEqual(identifierConflicts({ musicbrainz_trackid: 'mine-rec' }, match, rel, 'aid'),
      [{ key: 'musicbrainz_recordingid', file: 'mine-rec', match: 'rec' }])
  })
})

describe('identifiers in the file that disagree with the match are reported', () => {
  test('a different id is a conflict; the same id or an empty tag is not', () => {
    const conflicts = identifierConflicts({
      musicbrainz_recordingid: 'mine-rec', acoustid_id: 'aid', musicbrainz_releaseid: '', musicbrainz_albumid: 'mine-rel',
    }, match, rel, 'aid')
    assert.deepEqual(conflicts, [
      { key: 'musicbrainz_recordingid', file: 'mine-rec', match: 'rec' },
      { key: 'musicbrainz_releaseid', file: 'mine-rel', match: 'rel' },
    ])
  })

  test('no conflicts when the file has no identifiers', () => {
    assert.deepEqual(identifierConflicts({ title: 'Taxman' }, match, rel, 'aid'), [])
  })

  test('a multi-value tag agrees when one of its values matches', () => {
    assert.deepEqual(identifierConflicts({ musicbrainz_artistid: ['other', 'art'] }, match, rel, undefined), [])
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

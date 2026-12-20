import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { fingerprintReleases, rankReleaseCandidates, proposedRelease, normalizeText } from './releaseCandidates.js'

const elginUS = { id: 'elgin-us', title: 'Elgin Avenue Breakdown Revisited', albumArtist: 'The 101ers', date: '2005', country: 'US', totalTracks: 20, releaseGroupId: 'elgin' }
const elginUK = { id: 'elgin-uk', title: 'Elgin Avenue Breakdown Revisited', albumArtist: 'The 101ers', date: '2005', country: 'GB', totalTracks: 20, releaseGroupId: 'elgin' }
const strummer003 = { id: 'js003', title: 'Joe Strummer 003: The 101’ers Years', artist: 'Joe Strummer', date: '2026-11-20', totalTracks: 48, score: 100, releaseGroupId: 'js003-group' }

const fp = (paths, releases) => fingerprintReleases(paths.map(path => ({ path, releases })))

test('normalizeText ignores case, accents and punctuation', () => {
  assert.equal(normalizeText('Joe Strummer 003: The 101’ers Years'), normalizeText('joe strummer 003 the 101 ers years'))
})

test('fingerprintReleases counts how many files point at each release', () => {
  const fps = fingerprintReleases([
    { path: 'a', releases: [elginUS, elginUK] },
    { path: 'b', releases: [elginUS] },
    { path: 'c', releases: [] },
    { path: 'd' },
  ])
  assert.deepEqual(fps.map(f => [f.release.id, f.paths.size]), [['elgin-us', 2], ['elgin-uk', 1]])
})

test('the album named by the tags beats a release a few fingerprints point at', () => {
  // 3 of 48 files fingerprinted to recordings on the 2005 release; the tags and
  // the album search name the 48-track 2026 release.
  const ranked = rankReleaseCandidates({
    fingerprint: fp(['a', 'b', 'c'], [elginUS, elginUK]), search: [strummer003],
    album: 'Joe Strummer 003: The 101’ers Years', albumArtist: 'Joe Strummer', fileCount: 48,
  })
  assert.equal(ranked[0].id, 'js003')
  assert.equal(ranked[0].titleMatch, true)
  assert.equal(ranked[0].trackCountMatch, true)
  assert.deepEqual(ranked.slice(1).map(r => [r.id, r.support]), [['elgin-us', 3], ['elgin-uk', 3]])
  assert.equal(proposedRelease(ranked)?.id, 'js003')
})

test('order: own release, then release group, then track count, then title and artist', () => {
  const own = { id: 'own', title: 'Other title', artist: 'X', totalTracks: 9, releaseGroupId: 'g2', score: 50 }
  const group = { id: 'group', title: 'Other title', artist: 'X', totalTracks: 9, releaseGroupId: 'g1', score: 60 }
  const count = { id: 'count', title: 'Other title', artist: 'X', totalTracks: 12, releaseGroupId: 'g3', score: 70 }
  const title = { id: 'title', title: 'The Album', artist: 'The Artist', totalTracks: 10, releaseGroupId: 'g4', score: 100 }
  const artist = { id: 'artist', title: 'Nope', artist: 'The Artist', totalTracks: 10, releaseGroupId: 'g5', score: 100 }
  const ranked = rankReleaseCandidates({
    search: [artist, title, count, group, own],
    album: 'The Album', albumArtist: 'The Artist', fileCount: 12,
    fileReleaseIds: ['own'], fileReleaseGroupIds: ['g1'],
  })
  assert.deepEqual(ranked.map(r => r.id), ['own', 'group', 'count', 'title', 'artist'])
  assert.equal(ranked[0].isCurrent, true)
  assert.equal(ranked[1].sameGroup, true)
})

test('equally good releases are a tie: listed, marked, and none is proposed', () => {
  const ranked = rankReleaseCandidates({
    search: [{ ...elginUS, artist: 'The 101ers', score: 100 }, { ...elginUK, artist: 'The 101ers', score: 100 }],
    album: 'Elgin Avenue Breakdown Revisited', albumArtist: 'The 101ers', fileCount: 20,
  })
  assert.equal(ranked.length, 2)
  assert.deepEqual(ranked.map(r => r.tiedTop), [true, true])
  assert.equal(proposedRelease(ranked), null)
})

test('fingerprint support and search score order a tie but never break it', () => {
  const ranked = rankReleaseCandidates({
    fingerprint: fp(['a', 'b'], [elginUS]),
    search: [{ ...elginUK, artist: 'The 101ers', score: 100 }, { ...elginUS, artist: 'The 101ers', score: 90 }],
    album: 'Elgin Avenue Breakdown Revisited', albumArtist: 'The 101ers', fileCount: 20,
  })
  assert.equal(ranked[0].id, 'elgin-us')
  assert.equal(proposedRelease(ranked), null)
})

test('with untagged files, the release most fingerprints agree on is listed first but not proposed', () => {
  const other = { id: 'comp', title: 'Some Compilation', totalTracks: 30 }
  const fingerprint = fingerprintReleases([
    { path: 'a', releases: [elginUS, other] },
    { path: 'b', releases: [elginUS] },
  ])
  const ranked = rankReleaseCandidates({ fingerprint, fileCount: 20 })
  assert.equal(ranked[0].id, 'elgin-us')
  // Nothing about the files points at it except the fingerprint: the user picks
  assert.equal(proposedRelease(ranked), null)
})

test('a release found by both fingerprint and search is listed once, with the search counts', () => {
  const partial = { ...strummer003, totalTracks: 24 } // the recording lookup lists one disc
  const ranked = rankReleaseCandidates({ fingerprint: fp(['a'], [partial]), search: [strummer003], fileCount: 48 })
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].support, 1)
  assert.equal(ranked[0].searchScore, 100)
  assert.equal(ranked[0].totalTracks, 48)
  assert.equal(ranked[0].partial, false)
})

test('track counts from a recording lookup are partial and never count as a match', () => {
  // Disc 1 of a 2-disc release, 12 tracks on that disc; the album has 12 files
  const disc1 = { id: 'two-disc', title: 'Double', albumArtist: 'A', totalTracks: 12 }
  const ranked = rankReleaseCandidates({ fingerprint: fp(['a'], [disc1]), album: 'Double', albumArtist: 'A', fileCount: 12 })
  assert.equal(ranked[0].partial, true)
  assert.equal(ranked[0].trackCountMatch, false)
})

test('full release details replace partial counts', () => {
  const disc1 = { id: 'two-disc', title: 'Double', albumArtist: 'A', totalTracks: 12 }
  const ranked = rankReleaseCandidates({
    fingerprint: fp(['a'], [disc1]),
    details: [{ id: 'two-disc', title: 'Double', artist: 'A', totalTracks: 24, discCount: 2 }],
    fileCount: 24,
  })
  assert.equal(ranked[0].partial, false)
  assert.equal(ranked[0].totalTracks, 24)
  assert.equal(ranked[0].discCount, 2)
  assert.equal(ranked[0].trackCountMatch, true)
})

test('the release the files are tagged with ranks first, is marked current and is proposed', () => {
  const ranked = rankReleaseCandidates({
    fingerprint: fp(['a', 'b'], [elginUS, elginUK]), search: [strummer003],
    album: 'Joe Strummer 003: The 101’ers Years', albumArtist: 'Joe Strummer', fileCount: 48,
    fileReleaseIds: ['elgin-uk'],
  })
  assert.equal(ranked[0].id, 'elgin-uk')
  assert.equal(ranked[0].isCurrent, true)
  assert.equal(ranked.find(c => c.id === 'js003').isCurrent, false)
  assert.equal(proposedRelease(ranked)?.id, 'elgin-uk')
})

test('files tagged with two different releases: both are current, neither is proposed', () => {
  const ranked = rankReleaseCandidates({
    fingerprint: fp(['a', 'b'], [elginUS, elginUK]), fileCount: 20,
    fileReleaseIds: ['elgin-uk', 'elgin-us'],
  })
  assert.deepEqual(ranked.map(r => r.isCurrent), [true, true])
  assert.equal(proposedRelease(ranked), null)
})

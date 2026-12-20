import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { fingerprintReleases, rankReleaseCandidates, normalizeText } from './releaseCandidates.js'

const elginUS = { id: 'elgin-us', title: 'Elgin Avenue Breakdown Revisited', albumArtist: 'The 101ers', date: '2005', country: 'US', totalTracks: 20 }
const elginUK = { id: 'elgin-uk', title: 'Elgin Avenue Breakdown Revisited', albumArtist: 'The 101ers', date: '2005', country: 'GB', totalTracks: 20 }
const strummer003 = { id: 'js003', title: 'Joe Strummer 003: The 101’ers Years', artist: 'Joe Strummer', date: '2026-11-20', totalTracks: 48, score: 100 }

test('normalizeText ignores case, accents and punctuation', () => {
  assert.equal(normalizeText('Joe Strummer 003: The 101’ers Years'), normalizeText('joe strummer 003 the 101 ers years'))
})

test('fingerprintReleases counts how many files point at each release', () => {
  const fps = fingerprintReleases([
    { path: 'a', result: { bestMatch: { releases: [elginUS, elginUK] } } },
    { path: 'b', result: { bestMatch: { releases: [elginUS] } } },
    { path: 'c', result: { bestMatch: null } },
  ])
  assert.deepEqual(fps.map(f => [f.release.id, f.paths.size]), [['elgin-us', 2], ['elgin-uk', 1]])
})

test('the album named by the tags beats a release a few fingerprints point at', () => {
  // 3 of 48 files fingerprinted to recordings on the 2005 release; the tags and
  // the album search name the 48-track 2026 release.
  const fingerprint = fingerprintReleases(['a', 'b', 'c'].map(path => ({ path, result: { bestMatch: { releases: [elginUS, elginUK] } } })))
  const ranked = rankReleaseCandidates({
    fingerprint, search: [strummer003],
    album: 'Joe Strummer 003: The 101’ers Years', albumArtist: 'Joe Strummer', fileCount: 48,
  })
  assert.equal(ranked[0].id, 'js003')
  assert.equal(ranked[0].titleMatch, true)
  assert.equal(ranked[0].trackCountMatch, true)
  assert.deepEqual(ranked.slice(1).map(r => [r.id, r.support]), [['elgin-us', 3], ['elgin-uk', 3]])
})

test('with untagged files, the release most fingerprints agree on wins', () => {
  const other = { id: 'comp', title: 'Some Compilation', totalTracks: 30 }
  const fingerprint = fingerprintReleases([
    { path: 'a', result: { bestMatch: { releases: [elginUS, other] } } },
    { path: 'b', result: { bestMatch: { releases: [elginUS] } } },
  ])
  const ranked = rankReleaseCandidates({ fingerprint, fileCount: 20 })
  assert.equal(ranked[0].id, 'elgin-us')
})

test('a release found by both fingerprint and search is listed once', () => {
  const fingerprint = fingerprintReleases([{ path: 'a', result: { bestMatch: { releases: [strummer003] } } }])
  const ranked = rankReleaseCandidates({ fingerprint, search: [strummer003], fileCount: 48 })
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].support, 1)
  assert.equal(ranked[0].searchScore, 100)
})

test('the release the files are tagged with ranks first and is marked current', () => {
  const fingerprint = fingerprintReleases(['a', 'b'].map(path => ({ path, result: { bestMatch: { releases: [elginUS, elginUK] } } })))
  const ranked = rankReleaseCandidates({
    fingerprint, search: [strummer003],
    album: 'Joe Strummer 003: The 101’ers Years', albumArtist: 'Joe Strummer', fileCount: 48,
    fileReleaseIds: ['elgin-uk'],
  })
  assert.equal(ranked[0].id, 'elgin-uk')
  assert.equal(ranked[0].isCurrent, true)
  assert.equal(ranked.find(c => c.id === 'js003').isCurrent, false)
})

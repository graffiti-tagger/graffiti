import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { gatherCandidates, pickBest, artWarnings, candidateDetail } from './artCandidates.js'
import { acceptedArtMessage, ITUNES_COUNTRIES } from './coverArt.js'

const RID = 'r-1', GID = 'g-1', OTHER = 'r-2', FOUND = 'r-3'
const img = (imageId, types = ['Front'], pictureType = 3) => ({ imageId, types, front: types.includes('Front'), comment: '', pictureType, thumbUrl: `/thumb/${imageId}` })
const ids = { releaseId: RID, releaseGroupId: GID }
const archive = {
  release: { releaseId: RID, images: [img('2', ['Back'], 4), img('1')] },
  releaseGroup: { releaseId: OTHER, images: [img('9')] },
}
const search = { releases: [{ id: FOUND, title: 'Album', artist: 'Artist', date: '2001-02-03', country: 'GB', format: 'CD', totalTracks: 12, imageReleaseId: FOUND, images: [img('5')] }] }
const album = (collectionId, match, over = {}) => ({
  collectionId, title: 'Album', artist: 'Artist', year: '2002', trackCount: 12, country: 'USA', match, exact: match === 'upc',
  artworkUrl100: `https://is1-ssl.mzstatic.com/${collectionId}/100x100bb.jpg`, thumbUrl: `/it/${collectionId}`, ...over,
})
const itunes = { enabled: true, albums: [album(7, 'upc'), album(8, 'keyword', { title: 'Album (Deluxe)', year: '2010' })] }

test('candidates from every source, in source order, each with where it came from', () => {
  const all = gatherCandidates({ archive, ids, search, itunes })
  assert.deepEqual(all.map(c => [c.key, c.source, c.match, c.exact]), [
    [`${RID}/2`, 'caa', 'release-id', true],
    [`${RID}/1`, 'caa', 'release-id', true],
    [`${OTHER}/9`, 'caa', 'release-group', false],
    [`${FOUND}/5`, 'caa', 'keyword', false],
    ['itunes/7', 'itunes', 'upc', true],
    ['itunes/8', 'itunes', 'keyword', false],
  ])
  assert.equal(all[3].release.country, 'GB')
  assert.equal(all[5].album.year, '2010')
})

test('the same archive image found twice is listed once, under the better source', () => {
  const twice = { releases: [{ ...search.releases[0], id: RID, imageReleaseId: RID, images: [img('1')] }] }
  const all = gatherCandidates({ archive, ids, search: twice, itunes: null })
  assert.equal(all.filter(c => c.key === `${RID}/1`).length, 1)
  assert.equal(all.find(c => c.key === `${RID}/1`).match, 'release-id')
})

test('iTunes only offers front covers: other picture types leave it out', () => {
  const backs = gatherCandidates({ archive, ids, search, itunes, pictureType: 4 })
  assert.ok(!backs.some(c => c.source === 'itunes'))
})

test('the best match: the release\'s own front cover first', () => {
  assert.equal(pickBest(gatherCandidates({ archive, ids, search, itunes })).key, `${RID}/1`)
})

test('then the iTunes barcode match', () => {
  const noRelease = { release: null, releaseGroup: archive.releaseGroup }
  assert.equal(pickBest(gatherCandidates({ archive: noRelease, ids, search, itunes })).key, 'itunes/7')
})

test('then the release group\'s front, then the top keyword match (the archive\'s before iTunes\')', () => {
  const keywordOnly = { enabled: true, albums: [album(8, 'keyword')] }
  assert.equal(pickBest(gatherCandidates({ archive: { release: null, releaseGroup: archive.releaseGroup }, ids, search, itunes: keywordOnly })).key, `${OTHER}/9`)
  assert.equal(pickBest(gatherCandidates({ archive: null, ids: {}, search, itunes: keywordOnly })).key, `${FOUND}/5`)
  assert.equal(pickBest(gatherCandidates({ archive: null, ids: {}, search: null, itunes: keywordOnly })).key, 'itunes/8')
  assert.equal(pickBest(gatherCandidates({ archive: null, ids: {}, search: null, itunes: null })), null)
})

test('the best match is of the wanted picture type', () => {
  const all = gatherCandidates({ archive, ids, search, itunes, pictureType: 4 })
  assert.equal(pickBest(all, 4).key, `${RID}/2`)
  assert.equal(pickBest(gatherCandidates({ archive: null, ids: {}, search, itunes, pictureType: 4 }), 4), null)
})

test('warnings: not square, or smaller than the cover art size setting', () => {
  assert.deepEqual(artWarnings({ width: 1200, height: 1200 }, '1200'), [])
  assert.deepEqual(artWarnings({ width: 1200, height: 1100 }, '1200'), ['Not square (1200×1100)'])
  assert.deepEqual(artWarnings({ width: 600, height: 600 }, '1200'), ['Smaller than 1200 px, the cover art size in Settings'])
  assert.deepEqual(artWarnings({ width: 600, height: 600 }, '500'), [])
  assert.deepEqual(artWarnings({ width: 600, height: 600 }, 'original'), ['Smaller than 1200 px, the cover art size in Settings'])
  assert.deepEqual(artWarnings({}, '1200'), [])
})

test('candidateDetail: the release, year and country where known', () => {
  const all = gatherCandidates({ archive, ids, search, itunes })
  assert.equal(candidateDetail(all[3]), 'Album · Artist · 2001 · GB · CD · 12 tracks')
  assert.equal(candidateDetail(all[4]), 'Album · Artist · 2002 · USA · 12 tracks')
})

test('the accepted-match message names Apple iTunes', () => {
  assert.equal(acceptedArtMessage({ added: ['/a'], source: 'itunes' }), 'Cover art added to 1 track (from Apple iTunes, matched by barcode)')
})

test('the iTunes store list: two-letter codes, US first, no repeats', () => {
  assert.equal(ITUNES_COUNTRIES[0][0], 'US')
  assert.ok(ITUNES_COUNTRIES.every(([code]) => /^[A-Z]{2}$/.test(code)))
  assert.equal(new Set(ITUNES_COUNTRIES.map(([c]) => c)).size, ITUNES_COUNTRIES.length)
})

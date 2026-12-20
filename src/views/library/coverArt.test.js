import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  planArtApply, releaseIdsFrom, archiveSections, sortCandidates, artTargets, describeImage, acceptedArtMessage, FOLDER_ART_NAMES,
} from './coverArt.js'

const tracks = [
  { path: '/a/01.flac', has: true, image: 'red' },
  { path: '/a/02.flac', has: true, image: 'blue' },
  { path: '/a/03.flac', has: false, image: null },
  { path: '/a/04.flac', has: true, image: 'red' },
]

test('filling the missing tracks never replaces art', () => {
  assert.deepEqual(planArtApply(tracks, 'red', 'missing'), { add: ['/a/03.flac'], replace: [], same: [] })
  assert.deepEqual(planArtApply(tracks, null, 'missing'), { add: ['/a/03.flac'], replace: [], same: [] })
})

test('using an image on every track lists the tracks whose art it replaces, for review', () => {
  assert.deepEqual(planArtApply(tracks, 'red', 'all'), { add: ['/a/03.flac'], replace: ['/a/02.flac'], same: ['/a/01.flac', '/a/04.flac'] })
  // A new image (upload, archive): every track with art is replaced
  assert.deepEqual(planArtApply(tracks, null, 'all'), { add: ['/a/03.flac'], replace: ['/a/01.flac', '/a/02.flac', '/a/04.flac'], same: [] })
})

test('the release and release group come from the first track that has them', () => {
  assert.deepEqual(releaseIdsFrom([{}, { musicbrainz_releaseid: ['R1'] }, { musicbrainz_releaseid: 'R2', musicbrainz_releasegroupid: 'G2' }]), { releaseId: 'R1', releaseGroupId: 'G2' })
  assert.deepEqual(releaseIdsFrom([{}, { musicbrainz_releaseid: '' }]), { releaseId: '', releaseGroupId: '' })
})

test('the archive sections say when the release has no art and offer the release group', () => {
  const img = id => ({ imageId: id, types: ['Front'], pictureType: 3, thumbUrl: `/t/${id}` })
  assert.deepEqual(archiveSections({ release: { releaseId: 'R', images: [img('1')] }, releaseGroup: null }, { releaseId: 'R' }).map(s => [s.kind, s.note ?? null]),
    [['release', null]])
  const none = archiveSections({ release: null, releaseGroup: { releaseId: 'R9', images: [img('7')] } }, { releaseId: 'R', releaseGroupId: 'G' })
  assert.deepEqual(none.map(s => s.kind), ['release-missing', 'release-group'])
  assert.match(none[0].note, /no art for this release/)
  assert.match(none[1].note, /another release in the same release group/)
  const nothing = archiveSections({ release: null, releaseGroup: null }, { releaseId: 'R', releaseGroupId: 'G' })
  assert.match(nothing.map(s => s.note).join(' '), /no art for this release.*nor for its release group/)
  assert.match(archiveSections(null, { releaseId: '', releaseGroupId: '' })[0].note, /no MusicBrainz release ID/)
})

test('candidates of the wanted picture type come first', () => {
  const imgs = [{ imageId: '1', pictureType: 4 }, { imageId: '2', pictureType: 3 }, { imageId: '3', pictureType: 0 }]
  assert.deepEqual(sortCandidates(imgs, 3).map(i => i.imageId), ['2', '1', '3'])
  assert.deepEqual(sortCandidates(imgs, 4).map(i => i.imageId), ['1', '2', '3'])
})

test('missing art issues become art targets with their picture type', () => {
  const issues = [
    { kind: 'missing_tag', key: 'album' },
    { kind: 'missing_art', key: 'cover_art', label: 'Front cover', pictureType: 3, missing: 2, total: 9 },
    { kind: 'missing_art', key: 'art_back', label: 'Back cover', pictureType: 4, missing: 9, total: 9 },
  ]
  assert.deepEqual(artTargets(issues), [
    { key: 'cover_art', label: 'Front cover', pictureType: 3, missing: 2, total: 9 },
    { key: 'art_back', label: 'Back cover', pictureType: 4, missing: 9, total: 9 },
  ])
})

test('an image is described by its pixel size, bytes and format', () => {
  assert.equal(describeImage({ width: 1200, height: 1190, size: 250_880, mimeType: 'image/jpeg' }), '1200×1190 · 245 KB · JPEG')
  assert.equal(describeImage({ size: 2_500_000, mimeType: 'image/png' }), '2.4 MB · PNG')
})

test('accepting a match says what happened to the art', () => {
  assert.equal(acceptedArtMessage({ added: ['a', 'b'], had: [], notFound: false, source: 'release' }), 'Cover art added to 2 tracks')
  assert.equal(acceptedArtMessage({ added: ['a'], had: [], notFound: false, source: 'release-group' }), 'Cover art added to 1 track (from the release group)')
  assert.equal(acceptedArtMessage({ added: [], had: ['a'], notFound: false }), null)
  assert.match(acceptedArtMessage({ added: [], had: [], notFound: true }), /no art for this release.*Cover art…/)
})

test('the folder image names offered in Settings', () => {
  assert.deepEqual(FOLDER_ART_NAMES, ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg'])
})

test('art for an accepted release: asks for the release and its group; nothing without a release', async () => {
  const { addArtForAcceptedRelease } = await import('./coverArt.js')
  const calls = []
  const send = async (url, method, body) => { calls.push([url, method, body]); return { added: ['a'], had: [], notFound: false } }
  assert.deepEqual(await addArtForAcceptedRelease(send, ['a'], { id: 'R', releaseGroupId: 'G' }), { added: ['a'], had: [], notFound: false })
  assert.deepEqual(calls, [['/api/art/fetch-missing', 'POST', { trackPaths: ['a'], releaseId: 'R', releaseGroupId: 'G' }]])
  assert.equal(await addArtForAcceptedRelease(send, ['a'], null), null)
  assert.equal(calls.length, 1)
})

test('planArtApply leaves tracks whose pictures could not be read out of every plan', () => {
  const tracks = [
    { path: 'a', has: true, image: 'k1' },
    { path: 'b', has: null, image: null, unreadable: true },
    { path: 'c', has: false, image: null },
  ]
  assert.deepEqual(planArtApply(tracks, 'k1', 'missing'), { add: ['c'], replace: [], same: [] })
  assert.deepEqual(planArtApply(tracks, null, 'all'), { add: ['c'], replace: ['a'], same: [] })
})

test('acceptedArtMessage says when tracks were left alone because their pictures could not be read', () => {
  const unreadable = [{ path: '/m/a.ogg', error: 'Could not read the pictures in a.ogg, so it was left alone: bad' }]
  assert.equal(acceptedArtMessage({ added: ['/m/b.flac'], had: [], source: 'release', unreadable }),
    'Cover art added to 1 track · 1 track left alone: its pictures could not be read')
  assert.equal(acceptedArtMessage({ added: [], had: [], source: null, unreadable }),
    '1 track left alone: its pictures could not be read')
})

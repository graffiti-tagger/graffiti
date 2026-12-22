import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  planArtApply, releaseIdsFrom, archiveSections, sortCandidates, artTargets, describeImage, acceptedArtMessage, FOLDER_ART_NAMES,
  releaseIdStatus, releaseFixReason, embedJobBody, runArtJob, applySummary, searchedReleaseLabel, releaseIdTags, artActions,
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
  // Small images in bytes, not "0 KB"
  assert.equal(describeImage({ width: 8, height: 8, size: 79, mimeType: 'image/png' }), '8×8 · 79 B · PNG')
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

const R1 = '11111111-1111-1111-1111-111111111111'
const R2 = '22222222-2222-2222-2222-222222222222'
const G1 = '33333333-3333-3333-3333-333333333333'

test('releaseIdStatus: the release most tracks carry, and whether the tracks agree', () => {
  assert.deepEqual(releaseIdStatus([{}, {}]), { releaseId: '', releaseGroupId: '', withId: 0, total: 2, distinct: 0 })
  const tags = [{ musicbrainz_releaseid: R2 }, { musicbrainz_releaseid: [R1], musicbrainz_releasegroupid: G1 }, { musicbrainz_releaseid: R1 }, {}]
  assert.deepEqual(releaseIdStatus(tags), { releaseId: R1, releaseGroupId: G1, withId: 3, total: 4, distinct: 2 })
})

test('releaseFixReason says which release ID problem stops the archive search', () => {
  const st = tags => releaseIdStatus(tags)
  assert.equal(releaseFixReason(st([{}, {}]), null).kind, 'missing')
  assert.match(releaseFixReason(st([{}, {}]), null).note, /no MusicBrainz release ID/)
  const partial = releaseFixReason(st([{ musicbrainz_releaseid: R1 }, {}]), null)
  assert.equal(partial.kind, 'partial')
  assert.match(partial.note, /1 of 2 tracks have no MusicBrainz release ID/)
  const differ = releaseFixReason(st([{ musicbrainz_releaseid: R1 }, { musicbrainz_releaseid: R2 }]), null)
  assert.equal(differ.kind, 'differ')
  assert.match(differ.note, /2 different MusicBrainz releases/)
  const same = st([{ musicbrainz_releaseid: R1 }, { musicbrainz_releaseid: R1 }])
  // Not known until the archive answers
  assert.equal(releaseFixReason(same, null), null)
  assert.equal(releaseFixReason(same, { release: { images: [{}] }, releaseGroup: null }), null)
  const noArt = releaseFixReason(same, { release: null, releaseGroup: null })
  assert.equal(noArt.kind, 'no-art')
  assert.match(noArt.note, /Cover Art Archive has nothing for/)
  assert.equal(releaseFixReason(same, { release: null, releaseGroup: { images: [{}] } }).kind, 'no-art')
})

test('embedJobBody: one request for every track; onlyMissing for the tracks without art, replace for the reviewed ones', () => {
  assert.deepEqual(embedJobBody({ add: ['/a/1', '/a/2'], replace: [], data: 'data:x', mimeType: 'image/jpeg', pictureType: 3 }),
    { trackPaths: ['/a/1', '/a/2'], data: 'data:x', mimeType: 'image/jpeg', pictureType: 3, onlyMissing: true })
  assert.deepEqual(embedJobBody({ add: ['/a/1'], replace: ['/a/3'], data: 'data:x', mimeType: 'image/png', pictureType: 4, source: { kind: 'caa' } }),
    { trackPaths: ['/a/1', '/a/3'], data: 'data:x', mimeType: 'image/png', pictureType: 4, onlyMissing: true, replace: ['/a/3'], source: { kind: 'caa' } })
  // A folder image is read on the server: nothing to upload
  assert.deepEqual(embedJobBody({ add: ['/a/1'], fromFilePath: '/a/cover.jpg', mimeType: 'image/jpeg', pictureType: 3 }),
    { trackPaths: ['/a/1'], fromFilePath: '/a/cover.jpg', mimeType: 'image/jpeg', pictureType: 3, onlyMissing: true })
})

test('runArtJob sends one request and takes n of N and the file from the job\'s events', async () => {
  const calls = []
  const progress = []
  const started = []
  const run = async (url, body, { onEvent, onStart }) => {
    calls.push([url, body])
    onStart({ id: 'j1' })
    for (const [i, p] of body.trackPaths.entries()) {
      onEvent({ type: 'file', path: p, index: i })
      onEvent({ type: 'result', path: p, outcome: i === 1 ? 'skipped' : 'embedded' })
    }
    return { embedded: ['/a/1', '/a/3'], skipped: ['/a/2'], unreadable: [], failed: [] }
  }
  const body = { trackPaths: ['/a/1', '/a/2', '/a/3'], data: 'x', mimeType: 'image/png', onlyMissing: true }
  const res = await runArtJob(run, '/api/art/embed-job', body, { onStart: job => started.push(job.id), onProgress: (done, total, p) => progress.push(`${done}/${total} ${p}`) })
  assert.equal(calls.length, 1, 'the image goes up once')
  assert.deepEqual(calls[0], ['/api/art/embed-job', body])
  assert.deepEqual(started, ['j1'])
  assert.deepEqual(progress, ['0/3 /a/1', '0/3 /a/1', '1/3 /a/2', '2/3 /a/3'])
  assert.deepEqual(res, { embedded: ['/a/1', '/a/3'], skipped: ['/a/2'], unreadable: [], failed: [], done: 3, total: 3, stopped: false })
})

test('runArtJob: a cancelled job keeps what it did; removal results count as embedded; other errors are thrown', async () => {
  const cancelled = async () => { throw Object.assign(new Error('Cancelled after 1 of 3 files'), { cancelled: true, job: { done: 1, total: 3, result: { embedded: ['/a/1'], skipped: [], unreadable: [], failed: [] } } }) }
  const body = { trackPaths: ['/a/1', '/a/2', '/a/3'] }
  assert.deepEqual(await runArtJob(cancelled, '/api/art/embed-job', body), { embedded: ['/a/1'], skipped: [], unreadable: [], failed: [], done: 1, total: 3, stopped: true })
  const removed = async () => ({ removed: ['/a/1'], failed: [{ path: '/a/2', error: 'disk full' }] })
  assert.deepEqual(await runArtJob(removed, '/api/art/remove-job', { trackPaths: ['/a/1', '/a/2'] }),
    { embedded: ['/a/1'], skipped: [], unreadable: [], failed: [{ path: '/a/2', error: 'disk full' }], done: 2, total: 2, stopped: false })
  await assert.rejects(runArtJob(async () => { throw Object.assign(new Error('busy'), { status: 409 }) }, '/api/art/embed-job', body), /busy/)
})

test('applySummary says what was embedded, what was left, and when it stopped early', () => {
  const r = { embedded: ['a', 'b'], skipped: [], unreadable: [], failed: [], done: 2, total: 2, stopped: false }
  assert.equal(applySummary('Front cover', r), 'Front cover added to 2 tracks')
  assert.equal(applySummary('Front cover', { ...r, embedded: ['a'], skipped: ['b'] }, 'cover.jpg'), 'Front cover added to 1 track · 1 already had one · saved as cover.jpg')
  assert.equal(applySummary('Front cover', { ...r, done: 1, total: 3, stopped: true, embedded: ['a'] }), 'Stopped after 1 of 3 · Front cover added to 1 track')
  assert.equal(applySummary('Front cover', { ...r, embedded: [], failed: [{ path: '/x/b.mp3', error: 'disk full' }] }), 'Front cover added to 0 tracks · 1 failed: disk full')
})

test('a release found by search is labelled as possibly another edition', () => {
  assert.equal(searchedReleaseLabel({ title: 'Stockyard Stoics', country: 'US', date: '2002-05-01', format: 'CD' }),
    'Found by search: Stockyard Stoics, US, 2002, CD. May be a different edition.')
  assert.equal(searchedReleaseLabel({ title: 'X', country: null, date: '', format: null }), 'Found by search: X. May be a different edition.')
  assert.equal(searchedReleaseLabel({ title: 'X', country: 'GB', date: '1999', format: null, artFrom: 'release-group' }),
    'Found by search: X, GB, 1999. Art from another release in its release group. May be a different edition.')
})

test('releaseIdTags: only the release and release group IDs', () => {
  assert.deepEqual(releaseIdTags({ id: R1, releaseGroupId: G1 }), { musicbrainz_releaseid: R1, musicbrainz_releasegroupid: G1 })
  assert.deepEqual(releaseIdTags({ id: R1, releaseGroupId: null }), { musicbrainz_releaseid: R1 })
})

test('artActions never offers an action that would change 0 tracks', () => {
  assert.deepEqual(artActions(0, { add: [], replace: [] }), { add: 0, every: false })
  assert.deepEqual(artActions(3, { add: ['a', 'b', 'c'], replace: [] }), { add: 3, every: false })
  assert.deepEqual(artActions(0, { add: [], replace: ['a'] }), { add: 0, every: true })
  assert.deepEqual(artActions(2, { add: ['a', 'b'], replace: ['c'] }), { add: 2, every: true })
  assert.deepEqual(artActions(2, null), { add: 2, every: false })
})

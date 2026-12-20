import { test } from 'node:test'
import assert from 'node:assert/strict'
import { previewRelease, proposedTags } from '../releasePreview.js'
import type { MBReleaseDetail, MBReleaseTrack } from '../client.js'

const track = (n: number, disc: number, extra: Partial<MBReleaseTrack> = {}): MBReleaseTrack => ({
  recordingId: `rec-${disc}-${n}`, trackId: `trk-${disc}-${n}`, title: `Song ${disc}.${n}`,
  number: String(n), position: n, discNumber: disc, discCount: 2, trackCount: 2,
  artist: 'The Band', artistId: 'band', ...extra,
})

const release: MBReleaseDetail = {
  id: 'rel', title: 'Double', date: '1999-05-01', status: 'Official', country: 'GB',
  artist: 'The Band', artistId: 'band', releaseGroupId: 'grp',
  labelName: 'Label', labelCatalogNo: 'CAT 1', discCount: 2, totalTracks: 4,
  tracks: [track(1, 1), track(2, 1), track(1, 2, { artist: 'The Band feat. Guest', artistId: 'band' }), track(2, 2)],
}

test('proposes album, track and identifier tags for a matched file', () => {
  const tags = proposedTags(release, release.tracks[2], {}, { acoustidId: 'aid' })
  assert.deepEqual(tags, {
    album: 'Double', albumartist: 'The Band', date: '1999-05-01', label: 'Label', catalognumber: 'CAT 1',
    musicbrainz_releaseid: 'rel', musicbrainz_releasegroupid: 'grp', musicbrainz_albumartistid: 'band',
    title: 'Song 2.1', artist: 'The Band feat. Guest', tracknumber: '1', tracktotal: '2',
    discnumber: '2', disctotal: '2',
    musicbrainz_recordingid: 'rec-2-1', musicbrainz_releasetrackid: 'trk-2-1', musicbrainz_artistid: 'band',
    acoustid_id: 'aid',
  })
})

test('an unmatched file gets only the album tags', () => {
  const tags = proposedTags(release, null, {}, {})
  assert.equal(tags.title, undefined)
  assert.equal(tags.tracknumber, undefined)
  assert.equal(tags.album, 'Double')
})

test("a more precise date the file has is kept", () => {
  const tags = proposedTags({ ...release, date: '1999' }, null, { date: '1999-05-01' }, {})
  assert.equal(tags.date, '1999-05-01')
})

test('single-disc releases add a disc number only when the file has one', () => {
  const single = { ...release, discCount: 1, tracks: [track(1, 1, { discCount: 1 })] }
  assert.equal(proposedTags(single, single.tracks[0], {}, {}).discnumber, undefined)
  assert.equal(proposedTags(single, single.tracks[0], { discnumber: '2' }, {}).discnumber, '1')
})

test('previewRelease matches files by tags, never by list order, and reads current values', () => {
  const preview = previewRelease(release, [
    // listed first, but tagged as disc 2 track 2
    { path: '/a/x.flac', tags: { discnumber: '2', tracknumber: '2', title: 'whatever', album: 'Double (Remaster)', label: 'Label' } },
    // the old name for the recording ID still counts as the file's value
    { path: '/a/y.flac', tags: { 'name:musicbrainz_recordingid': 'rec-1-1' } },
    { path: '/a/z.flac', tags: { title: 'Not on this release' } },
  ], new Map([['/a/x.flac', new Set(['album'])]]))

  assert.equal(preview.release.id, 'rel')
  assert.equal(preview.release.totalTracks, 4)
  const [x, y, z] = preview.files
  assert.equal(x.matched, true)
  assert.equal(x.proposed.title, 'Song 2.2')
  assert.equal(x.current.album, 'Double (Remaster)')
  assert.equal(x.current.label, 'Label')
  assert.equal(x.current.title, 'whatever')
  assert.deepEqual(x.keep, ['album'])
  assert.equal(x.filename, 'x.flac')
  assert.equal(y.matched, true)
  assert.equal(y.proposed.title, 'Song 1.1')
  assert.equal(y.current.musicbrainz_recordingid, 'rec-1-1')
  assert.equal(z.matched, false)
  assert.equal(z.proposed.title, undefined)
  // current holds only the keys proposed
  assert.deepEqual(Object.keys(z.current).sort(), Object.keys(z.proposed).sort())
})

test('a fingerprint recording ID beats the tags', () => {
  const preview = previewRelease(release, [
    { path: '/a/x.flac', tags: { discnumber: '1', tracknumber: '1' }, recordingId: 'rec-2-2', acoustidId: 'aid' },
  ], new Map())
  assert.equal(preview.files[0].proposed.title, 'Song 2.2')
  assert.equal(preview.files[0].proposed.acoustid_id, 'aid')
})

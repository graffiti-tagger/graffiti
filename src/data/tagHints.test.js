import { test } from 'node:test'
import assert from 'node:assert/strict'
import { USEFUL_TAGS, isUsefulTag, splitByUse, storageFormat, tagHint } from './tagHints.js'

const storage = (vorbis, id3, mp4) => [
  { format: 'vorbis', formats: 'FLAC/OGG', name: vorbis },
  { format: 'id3', formats: 'MP3', name: id3 },
  { format: 'mp4', formats: 'M4A', name: mp4 },
]

const REC = {
  key: 'musicbrainz_recordingid', label: 'MusicBrainz Track ID', group: 'musicbrainz', holds: 'the MusicBrainz recording ID',
  storage: storage('MUSICBRAINZ_TRACKID', 'UFID (http://musicbrainz.org)', '----:com.apple.iTunes:MusicBrainz Track Id'),
}
const OLD_REC = {
  key: 'name:musicbrainz_recordingid', label: 'MUSICBRAINZ_RECORDINGID', group: 'other', alternateOf: 'musicbrainz_recordingid',
  storage: [{ format: 'file', formats: 'In the file', name: 'MUSICBRAINZ_RECORDINGID' }],
}
const tagByKey = { [REC.key]: REC, [OLD_REC.key]: OLD_REC }

test('the hover lists the name in each format, and what an ID holds', () => {
  assert.equal(
    tagHint(REC, { tagByKey }),
    'FLAC/OGG: MUSICBRAINZ_TRACKID · MP3: UFID (http://musicbrainz.org) · M4A: ----:com.apple.iTunes:MusicBrainz Track Id' +
    '\nMusicBrainz Track ID holds the MusicBrainz recording ID.',
  )
  const title = { key: 'title', label: 'Title', storage: storage('TITLE', 'TIT2', '©nam') }
  assert.equal(tagHint(title), 'FLAC/OGG: TITLE · MP3: TIT2 · M4A: ©nam')
})

test('for one file, only the name in that file\'s format', () => {
  assert.equal(tagHint(REC, { fmt: 'MP3', tagByKey }), 'MP3: UFID (http://musicbrainz.org)\nMusicBrainz Track ID holds the MusicBrainz recording ID.')
  assert.match(tagHint(REC, { fmt: 'ogg', tagByKey }), /^FLAC\/OGG: MUSICBRAINZ_TRACKID\n/)
  // A format the schema doesn't know: every format
  assert.match(tagHint(REC, { fmt: 'WAV', tagByKey }), /^FLAC\/OGG: .* · MP3: .* · M4A: /)
})

test('a tag under another name says which field it stands for, and where Graffiti keeps that field', () => {
  assert.equal(
    tagHint(OLD_REC, { fmt: 'FLAC', tagByKey }),
    'In the file: MUSICBRAINZ_RECORDINGID\nNot the standard name for MusicBrainz Track ID, which is MUSICBRAINZ_TRACKID.',
  )
  assert.match(tagHint(OLD_REC, { tagByKey }), /\nNot the standard name for MusicBrainz Track ID, which is FLAC\/OGG: MUSICBRAINZ_TRACKID · MP3: UFID .*\.$/)
})

test('no hover for a tag the schema has no storage for', () => {
  assert.equal(tagHint(undefined, { tagByKey }), '')
  assert.equal(tagHint({ key: 'x', label: 'X' }, { tagByKey }), '')
})

test('file types map to their tag format', () => {
  assert.equal(storageFormat('FLAC'), 'vorbis')
  assert.equal(storageFormat('OGG'), 'vorbis')
  assert.equal(storageFormat('mp3'), 'id3')
  assert.equal(storageFormat('M4A'), 'mp4')
  assert.equal(storageFormat(''), undefined)
})

test('the useful tags are the ones used while playing or to tell releases apart', () => {
  for (const k of ['title', 'artist', 'tracknumber', 'rg_track_gain', 'releasetype', 'musicbrainz_recordingid', 'lyrics'])
    assert.ok(isUsefulTag(k), k)
  for (const k of ['mood', 'encoder', 'acoustid_fingerprint', 'name:musicbrainz_recordingid', 'mytag'])
    assert.ok(!isUsefulTag(k), k)
  assert.equal(new Set(USEFUL_TAGS).size, USEFUL_TAGS.length, 'no duplicates')
})

test('splitByUse keeps schema order, and puts the Other group last among the rest', () => {
  const tags = [
    { key: 'mytag', group: 'other' },
    { key: 'title', group: 'core' },
    { key: 'mood', group: 'content' },
    { key: 'name:lyrics', group: 'other' },
    { key: 'musicbrainz_recordingid', group: 'musicbrainz' },
    { key: 'grouping', group: 'content' },
  ]
  const { useful, more } = splitByUse(tags)
  assert.deepEqual(useful.map(t => t.key), ['title', 'musicbrainz_recordingid'])
  assert.deepEqual(more.map(t => t.key), ['mood', 'grouping', 'mytag', 'name:lyrics'])
})

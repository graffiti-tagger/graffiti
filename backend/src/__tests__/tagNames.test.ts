import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { tagStorage, alternateOf, DEFAULT_LABELS, defaultLabel, ID_HOLDS } from '../tagNames.js'
import { vorbisNames } from '../drivers/standardTags.js'

const names = (key: string) => Object.fromEntries(tagStorage(key).map(s => [s.format, s.name]))

describe('tagStorage — where a tag is stored in each format', () => {
  test('the recording ID: Picard\'s MUSICBRAINZ_TRACKID, the MusicBrainz UFID, and the Track Id atom', () => {
    assert.deepEqual(tagStorage('musicbrainz_recordingid'), [
      { format: 'vorbis', formats: 'FLAC/OGG', name: 'MUSICBRAINZ_TRACKID' },
      { format: 'id3', formats: 'MP3', name: 'UFID (http://musicbrainz.org)' },
      { format: 'mp4', formats: 'M4A', name: '----:com.apple.iTunes:MusicBrainz Track Id' },
    ])
  })

  test('the release track ID', () => {
    assert.deepEqual(names('musicbrainz_releasetrackid'), {
      vorbis: 'MUSICBRAINZ_RELEASETRACKID',
      id3: 'TXXX:MusicBrainz Release Track Id',
      mp4: '----:com.apple.iTunes:MusicBrainz Release Track Id',
    })
  })

  test('text frames, atoms, shared number frames and people lists', () => {
    assert.deepEqual(names('title'), { vorbis: 'TITLE', id3: 'TIT2', mp4: '©nam' })
    assert.deepEqual(names('tracknumber'), { vorbis: 'TRACKNUMBER', id3: 'TRCK', mp4: 'trkn' })
    assert.deepEqual(names('tracktotal'), { vorbis: 'TRACKTOTAL', id3: 'TRCK (total, after the /)', mp4: 'trkn (total)' })
    assert.deepEqual(names('date'), { vorbis: 'DATE', id3: 'TDRC', mp4: '©day' })
    assert.deepEqual(names('lyrics'), { vorbis: 'LYRICS', id3: 'USLT', mp4: '©lyr' })
    assert.deepEqual(names('comment'), { vorbis: 'COMMENT', id3: 'COMM', mp4: '©cmt' })
    assert.deepEqual(names('producer'), { vorbis: 'PRODUCER', id3: 'TIPL (producer)', mp4: '----:com.apple.iTunes:PRODUCER' })
    assert.deepEqual(names('performer'), { vorbis: 'PERFORMER', id3: 'TMCL', mp4: '----:com.apple.iTunes:PERFORMER' })
  })

  test('ReplayGain logical keys use the REPLAYGAIN_* names', () => {
    assert.deepEqual(names('rg_track_gain'), {
      vorbis: 'REPLAYGAIN_TRACK_GAIN',
      id3: 'TXXX:REPLAYGAIN_TRACK_GAIN',
      mp4: '----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN',
    })
  })

  test('a custom tag is stored under its name in each format', () => {
    assert.deepEqual(names('mytag'), { vorbis: 'MYTAG', id3: 'TXXX:MYTAG', mp4: '----:com.apple.iTunes:MYTAG' })
  })

  test('a tag found under another name is stored under that name, whatever the format', () => {
    assert.deepEqual(tagStorage('name:musicbrainz_recordingid'), [{ format: 'file', formats: 'In the file', name: 'MUSICBRAINZ_RECORDINGID' }])
  })
})

describe('alternateOf — the standard field a tag under another name reads as', () => {
  test('well-known other names', () => {
    assert.equal(alternateOf('name:musicbrainz_recordingid'), 'musicbrainz_recordingid')
    assert.equal(alternateOf('name:lyrics'), 'lyrics')
    assert.equal(alternateOf('name:totaltracks'), 'tracktotal')
    assert.equal(alternateOf('name:remixedby'), 'remixedby')
    assert.equal(alternateOf('name:initialkey'), 'key')
    assert.equal(alternateOf('name:replaygain_track_gain'), 'rg_track_gain')
  })

  test('none for standard keys and custom tags', () => {
    assert.equal(alternateOf('musicbrainz_recordingid'), undefined)
    assert.equal(alternateOf('mytag'), undefined)
    assert.equal(alternateOf('name:'), undefined)
  })
})

describe('default display names', () => {
  test('each built-in name reads as the tag\'s Vorbis comment name', () => {
    const plain = (s: string) => s.replace(/[ _]/g, '').toUpperCase()
    for (const [key, label] of Object.entries(DEFAULT_LABELS)) {
      const vorbis = vorbisNames(key)?.[0] ?? key.toUpperCase()
      assert.equal(plain(label), plain(vorbis), `${key}: "${label}" vs ${vorbis}`)
    }
  })

  test('a key with no default is named by the key itself', () => {
    assert.equal(defaultLabel('musicbrainz_recordingid'), 'MusicBrainz Track ID')
    assert.equal(defaultLabel('mytag'), 'MYTAG')
    assert.equal(defaultLabel('name:musicbrainz_recordingid'), 'MUSICBRAINZ_RECORDINGID')
  })

  test('every MusicBrainz and AcoustID ID says what it holds', () => {
    for (const key of Object.keys(DEFAULT_LABELS).filter(k => /^(musicbrainz_|acoustid_id)/.test(k)))
      assert.ok(ID_HOLDS[key], key)
  })
})

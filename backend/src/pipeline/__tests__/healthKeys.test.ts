import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeHealth } from '../health.js'

// What files tagged by this app, Picard or other taggers actually contain.
const fileTags = JSON.stringify({
  replaygain_track_gain: '-7.1 dB',     // policy key rg_track_gain
  replaygain_album_peak: '0.98',        // policy key rg_album_peak
  musicbrainz_releasetrackid: 'rt',     // policy key musicbrainz_releasetrackid
  MUSICBRAINZ_TRACKID: 'rec',           // Picard: the recording ID; policy key musicbrainz_recordingid
  musicbrainz_albumid: 'rel',           // Picard; policy key musicbrainz_releaseid
  initialkey: 'Am',                     // policy key key
  REMIXER: 'Someone',                   // Picard, upper case; policy key remixedby
  encoded_by: 'LAME',                   // policy key encoder
})

test('mandatory tags count as present under the names files actually use', () => {
  for (const key of ['rg_track_gain', 'rg_album_peak', 'musicbrainz_releasetrackid', 'musicbrainz_recordingid', 'musicbrainz_releaseid', 'key', 'remixedby', 'encoder']) {
    assert.equal(computeHealth(fileTags, true, { [key]: 'mandatory' }), 100, `${key} is in the file`)
  }
})

test('a missing mandatory tag still counts as missing', () => {
  assert.equal(computeHealth(fileTags, true, { rg_track_gain: 'mandatory', composer: 'mandatory' }), 50)
})

test('a tag under another name can be mandatory on its own', () => {
  const both = JSON.stringify({ musicbrainz_recordingid: 'new', 'name:musicbrainz_recordingid': 'old' })
  const standardOnly = JSON.stringify({ musicbrainz_recordingid: 'new' })
  const settings = { 'name:musicbrainz_recordingid': 'mandatory' as const }
  assert.equal(computeHealth(both, true, settings), 100)
  assert.equal(computeHealth(standardOnly, true, settings), 0)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isRenamed, renameRequest } from './tagLabels.js'

const rec = { key: 'musicbrainz_recordingid', label: 'MusicBrainz Track ID', defaultLabel: 'MusicBrainz Track ID', group: 'musicbrainz' }

test('a tag is renamed when its name is not the default', () => {
  assert.equal(isRenamed(rec), false)
  assert.equal(isRenamed({ ...rec, label: 'Recording MBID' }), true)
  assert.equal(isRenamed({ key: 'x', label: 'X' }), false, 'no default known')
})

test('the request to rename a tag, or reset it to its default name', () => {
  assert.deepEqual(renameRequest(rec, '  Recording MBID '), { key: rec.key, group: 'musicbrainz', label: 'Recording MBID' })
  assert.deepEqual(renameRequest(rec, ''), { key: rec.key, group: 'musicbrainz', label: null })
  assert.deepEqual(renameRequest(rec, null), { key: rec.key, group: 'musicbrainz', label: null })
})

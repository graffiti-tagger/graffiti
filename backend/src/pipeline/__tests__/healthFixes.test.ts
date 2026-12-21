import { test } from 'node:test'
import assert from 'node:assert/strict'
import { INTEGRITY_CHECKS } from '../integrityChecks.js'
import { fixGroups, issueActions, issueFix, issueHint, musicBrainzCanFix } from '../healthFixes.js'

const tag = (key: string) => ({ kind: 'missing_tag', key })
const art = (key: string) => ({ kind: 'missing_art', key })
const gain = { kind: 'album_gain_differs', key: 'album_gain_differs' }
const check = (id: string) => ({ kind: id, key: id })

test('ReplayGain issues are fixed by rsgain alone', () => {
  for (const issue of [gain, tag('rg_track_gain'), tag('rg_album_gain'), tag('rg_album_peak')]) {
    assert.equal(issueFix(issue), 'replaygain', issue.key)
    assert.deepEqual(issueActions(issue), ['replaygain'])
    assert.match(issueHint(issue), /ReplayGain/)
    assert.doesNotMatch(issueHint(issue), /MusicBrainz/)
  }
})

test('missing art of any type is fixed by the art step, not by MusicBrainz', () => {
  for (const key of ['cover_art', 'art_back', 'art_media']) {
    assert.equal(issueFix(art(key)), 'art')
    assert.deepEqual(issueActions(art(key)), ['art'])
    assert.doesNotMatch(issueHint(art(key)), /MusicBrainz|Refetch/)
  }
})

test('tags MusicBrainz provides are looked up; the rest are typed in', () => {
  const mb = ['title', 'artist', 'albumartist', 'album', 'date', 'tracknumber', 'tracktotal', 'discnumber', 'disctotal',
    'label', 'catalognumber', 'musicbrainz_releaseid', 'musicbrainz_recordingid', 'musicbrainz_releasegroupid', 'musicbrainz_artistid',
    'musicbrainz_albumartistid', 'musicbrainz_releasetrackid', 'acoustid_id']
  for (const key of mb) {
    assert.equal(issueFix(tag(key)), 'musicbrainz', key)
    assert.deepEqual(issueActions(tag(key)), ['musicbrainz'])
  }
  // Genre: the release picker never writes it, and Process only fills it from
  // MusicBrainz genres on a confident match, which most recordings lack
  for (const key of ['genre', 'composer', 'lyricist', 'comment', 'lyrics', 'bpm', 'isrc', 'compilation', 'grouping', 'copyright', 'my_custom_tag']) {
    assert.equal(issueFix(tag(key)), 'manual', key)
    assert.deepEqual(issueActions(tag(key)), ['edit_tags'])
    assert.doesNotMatch(issueHint(tag(key)), /Refetch/)
  }
})

test('integrity hits are about the file: re-check it, never a MusicBrainz lookup', () => {
  for (const c of INTEGRITY_CHECKS.filter(c => c.id !== 'tag_formats')) {
    assert.equal(issueFix(check(c.id)), 'file', c.id)
    const actions = issueActions(check(c.id))
    assert.equal(actions[0], 'recheck', c.id)
    assert.ok(!actions.includes('musicbrainz'), c.id)
    assert.ok(issueHint(check(c.id)).length > 0)
  }
  assert.deepEqual(issueActions(check('fake_lossless')), ['recheck', 'spectrogram'])
  // Reviewing the match is offered, as a choice of its own
  assert.deepEqual(issueActions(check('acoustid_recording')), ['recheck', 'review_match'])
  // Decode errors: repair and salvage per file, where the file's advice says so
  assert.deepEqual(issueActions(check('decode')), ['recheck', 'repair_file', 'salvage_file', 'convert_file_tags'])
  assert.deepEqual(issueActions(check('flac_md5')), ['recheck', 'repair_file'])
  // A check this module does not know yet is still about the file
  assert.equal(issueFix(check('some_new_check')), 'file')
})

test('tag formats other than the preference: converted, after a preview', () => {
  assert.equal(issueFix(check('tag_formats')), 'tag_formats')
  assert.deepEqual(issueActions(check('tag_formats')), ['convert_tag_formats'])
  assert.match(issueHint(check('tag_formats')), /preview|before anything is written/)
})

test('fixGroups: one group per fix, in a fixed order, only for the issues present', () => {
  // Missing art and album gain: the art step and ReplayGain, no MusicBrainz
  const groups = fixGroups([gain, art('cover_art')], { hasReleaseId: true })
  assert.deepEqual(groups.map(g => [g.fix, g.keys, g.actions]), [
    ['art', ['cover_art'], ['art']],
    ['replaygain', ['album_gain_differs'], ['replaygain']],
  ])
  assert.equal(groups[0].note, undefined)
  // A missing date: the MusicBrainz step only
  assert.deepEqual(fixGroups([tag('date')], { hasReleaseId: true }).map(g => g.fix), ['musicbrainz'])
  // Everything at once
  const all = fixGroups([check('decode'), tag('genre'), gain, tag('rg_track_gain'), art('art_back'), tag('title'), check('fake_lossless')], { hasReleaseId: true })
  assert.deepEqual(all.map(g => [g.fix, g.keys]), [
    ['musicbrainz', ['title']],
    ['art', ['art_back']],
    ['replaygain', ['album_gain_differs', 'rg_track_gain']],
    ['manual', ['genre']],
    ['file', ['decode', 'fake_lossless']],
  ])
  assert.deepEqual(all[4].actions, ['recheck', 'repair_file', 'salvage_file', 'convert_file_tags', 'spectrogram', 'open_library'])
  assert.deepEqual(fixGroups([], { hasReleaseId: false }), [])
})

test('fixGroups: art without a release ID offers MusicBrainz only to find one, and says so', () => {
  const [group] = fixGroups([art('cover_art')], { hasReleaseId: false })
  assert.deepEqual(group.actions, ['art', 'find_release'])
  assert.match(group.note ?? '', /no MusicBrainz release ID/)
  assert.match(group.note ?? '', /only to/)
})

test('musicBrainzCanFix: only albums with an issue a lookup fills', () => {
  assert.equal(musicBrainzCanFix([gain, art('cover_art'), check('decode'), tag('genre')]), false)
  assert.equal(musicBrainzCanFix([gain, tag('date')]), true)
  assert.equal(musicBrainzCanFix([]), false)
})

test('surplus: keep it, move it out or retag it; missing: information only', () => {
  const surplus = { kind: 'surplus_tracks', key: 'surplus_tracks' }
  const missing = { kind: 'missing_tracks', key: 'missing_tracks' }
  assert.equal(issueFix(surplus), 'surplus')
  assert.deepEqual(issueActions(surplus), ['keep_surplus', 'move_surplus', 'retag_surplus'])
  assert.equal(issueFix(missing), 'missing')
  assert.deepEqual(issueActions(missing), [])
  assert.doesNotMatch(issueHint(surplus), /mistake|wrong|remove/i)
  assert.deepEqual(fixGroups([missing, surplus, { kind: 'missing_tag', key: 'date' }], { hasReleaseId: true }).map(g => g.fix), ['surplus', 'musicbrainz', 'missing'])
  assert.equal(musicBrainzCanFix([surplus, missing]), false)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  albumGainOf, albumIssues, durationSeconds, healthChecksProblem, healthIssues, healthPolicy, normalizeHealthChecks,
  scoreOnceTagged, storedTrackHealth, trackHealth, type TagSettings,
} from '../health.js'

const full = { title: 'T', artist: 'A', albumartist: 'A', album: 'Al', tracknumber: '1', date: '2001' }
const defaults: TagSettings = {
  title: 'mandatory', artist: 'mandatory', albumartist: 'mandatory', album: 'mandatory',
  tracknumber: 'mandatory', date: 'mandatory', cover_art: 'mandatory',
}
const policy = (tagSettings: TagSettings = defaults, healthChecks?: unknown) => healthPolicy({ tagSettings, healthChecks })

test('ReplayGain tags are checked like any other tag', () => {
  const p = policy({ rg_track_gain: 'mandatory', rg_album_gain: 'mandatory' })
  assert.deepEqual(trackHealth({}, { pictureTypes: [] }, p).issues, [
    { kind: 'missing_tag', key: 'rg_track_gain' },
    { kind: 'missing_tag', key: 'rg_album_gain' },
  ])
  assert.equal(trackHealth({ REPLAYGAIN_TRACK_GAIN: '-7 dB', replaygain_album_gain: '-6 dB' }, { pictureTypes: [] }, p).score, 100)
  // Ignored or optional, they are not checked
  assert.equal(trackHealth({}, { pictureTypes: [] }, policy({ rg_track_gain: 'ignored', rg_album_gain: 'optional' })).score, 100)
})

test('the front cover is a front cover picture (or one typed Other); other art types are checked when mandatory', () => {
  const p = policy()
  assert.deepEqual(trackHealth(full, { pictureTypes: [3] }, p).missing, [])
  assert.deepEqual(trackHealth(full, { pictureTypes: [0] }, p).missing, [])
  assert.deepEqual(trackHealth(full, { pictureTypes: [4] }, p).issues, [{ kind: 'missing_art', key: 'cover_art' }])
  assert.deepEqual(trackHealth(full, { pictureTypes: [] }, p).missing, ['cover_art'])

  const back = policy({ ...defaults, art_back: 'mandatory', art_media: 'ignored' })
  assert.deepEqual(trackHealth(full, { pictureTypes: [3] }, back).issues, [{ kind: 'missing_art', key: 'art_back' }])
  assert.deepEqual(trackHealth(full, { pictureTypes: [3, 4] }, back).missing, [])
  assert.equal(trackHealth(full, { pictureTypes: [3] }, back).score, 88)
})

test('rows not read since picture types were stored keep the old rule: any picture is a front cover, length unchecked', () => {
  const row = { tags_json: JSON.stringify(full), has_cover_art: 1, picture_types: null, duration: null }
  assert.equal(storedTrackHealth(row, policy()).score, 100)
  assert.deepEqual(storedTrackHealth({ ...row, has_cover_art: 0 }, policy()).missing, ['cover_art'])
  // Read again: the stored types and the length count
  assert.deepEqual(storedTrackHealth({ ...row, picture_types: '[4]', duration: '0:00' }, policy()).issues, [
    { kind: 'missing_art', key: 'cover_art' },
    { kind: 'track_length', key: 'track_length', detail: 'Length is zero', severity: 'error' },
  ])
})

test('track length: unknown, zero or below the minimum fails; it can be turned off or given another minimum', () => {
  const p = policy()
  const facts = (duration: string | null) => ({ pictureTypes: [3], duration })
  assert.deepEqual(trackHealth(full, facts(null), p).issues, [{ kind: 'track_length', key: 'track_length', detail: 'Length unknown', severity: 'error' }])
  assert.deepEqual(trackHealth(full, facts(''), p).issues.map(i => i.detail), ['Length unknown'])
  assert.deepEqual(trackHealth(full, facts('0:00'), p).issues.map(i => i.detail), ['Length is zero'])
  assert.deepEqual(trackHealth(full, facts('0:01'), p).issues, [])
  assert.equal(trackHealth(full, facts('3:25'), p).score, 100)
  // The check counts in the score: 7 tags and art, plus length
  assert.equal(trackHealth({ ...full, date: '' }, facts('3:25'), p).score, 88)

  const min30 = policy(defaults, { integrity: { track_length: { minDurationSeconds: 30 } } })
  assert.deepEqual(trackHealth(full, facts('0:29'), min30).issues.map(i => i.detail), ['Shorter than 30 s'])
  assert.deepEqual(trackHealth(full, facts('0:30'), min30).issues, [])

  const off = policy(defaults, { integrity: { track_length: { enabled: false } } })
  assert.deepEqual(trackHealth(full, facts(null), off).issues, [])
  assert.deepEqual(trackHealth(full, facts(null), off).mandatory, Object.keys(defaults))
})

test('durationSeconds reads the drivers\' m:ss', () => {
  assert.equal(durationSeconds('3:25'), 205)
  assert.equal(durationSeconds('61:02'), 3662)
  assert.equal(durationSeconds('1:00:00'), 3600)
  assert.equal(durationSeconds('12'), 12)
  assert.equal(durationSeconds(''), null)
  assert.equal(durationSeconds(null), null)
  assert.equal(durationSeconds('abc'), null)
})

test('once tagged, art and length can still be missing', () => {
  const h = trackHealth({}, { pictureTypes: [], duration: '0:00' }, policy())
  assert.equal(scoreOnceTagged(h), 75)
})

test('album gain values compare as numbers; a missing value differs from a present one', () => {
  assert.equal(albumGainOf({ replaygain_album_gain: '-7.5 dB' }), '-7.50 dB')
  assert.equal(albumGainOf({ REPLAYGAIN_ALBUM_GAIN: '-7.50 dB' }), '-7.50 dB')
  assert.equal(albumGainOf({ replaygain_album_gain: '+1 dB' }), '1.00 dB')
  assert.equal(albumGainOf({ replaygain_album_gain: '' }), null)
  assert.equal(albumGainOf({}), null)

  const p = policy()
  const t = (album_gain: string | null, album: string | null = 'Al') => ({ album, album_gain })
  assert.deepEqual(albumIssues([t('-7.50 dB'), t('-7.50 dB')], p), [])
  assert.deepEqual(albumIssues([t(null), t(null)], p), [])
  const keys = (issues: Array<{ kind: string; key: string }>) => issues.map(({ kind, key }) => ({ kind, key }))
  assert.deepEqual(keys(albumIssues([t('-7.50 dB'), t('-6.00 dB')], p)), [{ kind: 'album_gain_differs', key: 'album_gain_differs' }])
  assert.deepEqual(keys(albumIssues([t('-7.50 dB'), t(null)], p)), [{ kind: 'album_gain_differs', key: 'album_gain_differs' }])
  // Loose tracks with no album tag are not an album
  assert.deepEqual(albumIssues([t('-7.50 dB', null), t('-6.00 dB', null)], p), [])
  // Off
  assert.deepEqual(albumIssues([t('-7.50 dB'), t('-6.00 dB')], policy(defaults, { album: { album_gain_differs: { enabled: false } } })), [])
})

test('healthIssues lists each failing check with its kind, album checks counting the album\'s tracks', () => {
  const row = (tags: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    tags_json: JSON.stringify(tags), has_cover_art: 1, picture_types: '[3]', duration: '3:00', albumartist: 'A', album: 'Al', ...extra,
  })
  const rows = [
    row({ ...full, replaygain_album_gain: '-7 dB' }),
    row({ ...full, replaygain_album_gain: '-6 dB' }, { duration: null }),
    row({ ...full, title: '' }, { picture_types: '[]' }),
  ]
  assert.deepEqual(healthIssues(rows, policy()), {
    total: 3,
    ignored: [],
    issues: [
      { key: 'album_gain_differs', kind: 'album_gain_differs', missing: 3, total: 3 },
      { key: 'title', kind: 'missing_tag', missing: 1, total: 3 },
      { key: 'cover_art', kind: 'missing_art', missing: 1, total: 3 },
      { key: 'track_length', kind: 'track_length', missing: 1, total: 3 },
    ],
  })
})

test('health checks settings: defaults fill in, bad values are refused', () => {
  const defaults = normalizeHealthChecks(undefined)
  assert.deepEqual(defaults.integrity.track_length, { enabled: true, minDurationSeconds: 1 })
  assert.deepEqual(defaults.album, { album_gain_differs: { enabled: true }, duplicate_tracks: { enabled: true }, missing_tracks: { enabled: true }, surplus_tracks: { enabled: true } })
  // Costly and network checks are off until turned on; the decode-based and scan checks are on
  assert.deepEqual(Object.entries(defaults.integrity).filter(([, s]) => !s.enabled).map(([id]) => id).sort(),
    ['acoustid_recording', 'fake_lossless', 'musicbrainz_length'])
  assert.deepEqual(normalizeHealthChecks({ integrity: { track_length: { enabled: false } } }).integrity.track_length, { enabled: false, minDurationSeconds: 1 })
  assert.equal(healthChecksProblem(undefined), null)
  assert.equal(healthChecksProblem({ integrity: { track_length: { enabled: true, minDurationSeconds: 5 } } }), null)
  assert.match(healthChecksProblem({ integrity: { track_length: { minDurationSeconds: -1 } } })!, /at least 0/)
  assert.match(healthChecksProblem({ integrity: { track_length: { minDurationSeconds: '5' } } })!, /must be a number/)
  assert.match(healthChecksProblem({ album: { album_gain_differs: { enabled: 'yes' } } })!, /true or false/)
  assert.match(healthChecksProblem([])!, /object/)
})

test('integrity checks are one list: each says its probe, severity and cost; integrityCheckOn reads healthChecks', async () => {
  const { INTEGRITY_CHECKS, integrityCheckOn, probeWanted } = await import('../integrityChecks.js')
  assert.deepEqual(INTEGRITY_CHECKS.map(c => [c.id, c.probe ?? null]), [
    ['track_length', null], ['mp3_crc', 'structure'], ['flac_md5', 'structure'], ['m4a_structure', 'structure'],
    ['tag_formats', 'structure'], ['decode', 'decode'], ['length_mismatch', 'decode'], ['silent', 'decode'], ['fake_24bit', 'decode'],
    ['fake_lossless', 'spectrum'], ['acoustid_recording', 'acoustid'], ['musicbrainz_length', 'musicbrainz'],
  ])
  for (const c of INTEGRITY_CHECKS) assert.ok(c.cost.text && ['fast', 'slow', 'network'].includes(c.cost.tier), c.id)
  // Network checks say which service and its rate
  assert.match(INTEGRITY_CHECKS.find(c => c.id === 'acoustid_recording')!.cost.text, /AcoustID: about 3 requests\/s, ~4.6 h per 50k tracks/)
  assert.equal(integrityCheckOn('decode', {}), true)
  assert.equal(integrityCheckOn('fake_lossless', {}), false)
  assert.equal(integrityCheckOn('fake_lossless', { integrity: { fake_lossless: { enabled: true } } }), true)
  assert.equal(probeWanted('decode', { integrity: { decode: { enabled: false } } }), true, 'the other decode checks still want it')
  assert.equal(probeWanted('acoustid', {}), false)
})

test('info hits are shown but not scored: the score stays 100 and the album has no issues; warnings still count', () => {
  const structure = (s: Record<string, unknown>) => JSON.stringify({ structure: { size: 10, mtime: 5, at: 1, ...s } })
  const row = (integrity: string) => ({
    tags_json: JSON.stringify(full), has_cover_art: 1, picture_types: '[3]', duration: '3:00', albumartist: 'A', album: 'Al',
    integrity_json: integrity, file_size: 10, file_mtime: 5,
  })
  const unset = storedTrackHealth(row(structure({ flacMd5: 'unset' })), policy())
  assert.equal(unset.score, 100)
  assert.deepEqual(unset.missing, [])
  assert.deepEqual(unset.issues, [{ kind: 'flac_md5', key: 'flac_md5', detail: 'No MD5 of the audio in the file', severity: 'info' }])
  assert.ok(!unset.mandatory.includes('flac_md5'))
  // Shown in the breakdown, as on Health and the album detail
  assert.deepEqual(healthIssues([row(structure({ flacMd5: 'unset' }))], policy()).issues, [{ key: 'flac_md5', kind: 'flac_md5', missing: 1, total: 1 }])
  // A warning still lowers the score
  const crc = storedTrackHealth(row(structure({ mp3: { status: 'mismatch', encoder: 'LAME', detail: 'CRC differs' } })), policy())
  assert.deepEqual(crc.missing, ['mp3_crc'])
  assert.ok(crc.score < 100)
})

test('hasFrontCover: the front cover rule Health uses (Front cover or Other)', async () => {
  const { hasFrontCover } = await import('../health.js')
  assert.equal(hasFrontCover([3]), true)
  assert.equal(hasFrontCover([4, 0]), true)
  assert.equal(hasFrontCover([4, 8]), false)
  assert.equal(hasFrontCover([]), false)
})

test('a folder cover image counts as the front cover only when the policy says so', () => {
  const off = healthPolicy({ tagSettings: defaults })
  assert.equal(off.folderCover, false)
  assert.deepEqual(trackHealth(full, { pictureTypes: [], folderCover: true }, off).missing, ['cover_art'])
  const on = healthPolicy({ tagSettings: defaults, folderImageCountsAsCover: true })
  assert.equal(on.folderCover, true)
  assert.deepEqual(trackHealth(full, { pictureTypes: [], folderCover: true }, on).missing, [])
  assert.deepEqual(trackHealth(full, { pictureTypes: [], folderCover: false }, on).missing, ['cover_art'])
  // Only the front cover: other art types still need a picture in the file
  const back = healthPolicy({ tagSettings: { ...defaults, art_back: 'mandatory' }, folderImageCountsAsCover: true })
  assert.deepEqual(trackHealth(full, { pictureTypes: [], folderCover: true }, back).missing, ['art_back'])
  // From the database row
  const row = { tags_json: JSON.stringify(full), has_cover_art: 0, picture_types: '[]', has_folder_cover: 1, duration: '3:00' }
  assert.equal(storedTrackHealth(row, on).score, 100)
  assert.equal(storedTrackHealth(row, off).score, 88)
})

test('missing art issues say which picture type fixes them', async () => {
  const { issueLabel } = await import('../health.js')
  assert.deepEqual(issueLabel({ kind: 'missing_art', key: 'cover_art' }), { label: 'Front cover', pictureType: 3 })
  assert.deepEqual(issueLabel({ kind: 'missing_art', key: 'art_back' }), { label: 'Back cover', pictureType: 4 })
})

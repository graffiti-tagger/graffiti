import { test } from 'node:test'
import assert from 'node:assert/strict'
import { duplicateKeys, duplicateSets, hasCopySuffix, normalTitle, withoutCopySuffix } from '../duplicates.js'
import { albumIssues, healthIssues, healthPolicy, healthCheckDefinitions } from '../health.js'
import { fixGroups, issueActions, issueFix } from '../healthFixes.js'
import { makeTestDb } from '../../__tests__/helpers.js'
import { getUnhealthyAlbums, upsertTrack } from '../../db.js'

test('copy suffixes: " (1)", " copy", " - Copy", stacked; other brackets stay', () => {
  for (const [name, stem] of [
    ['01 Song (1)', '01 Song'], ['01 Song (12)', '01 Song'], ['01 Song copy', '01 Song'], ['01 Song copy 2', '01 Song'],
    ['01 Song - Copy', '01 Song'], ['01 Song - Copy (2)', '01 Song'], ['01 Song (1) (1)', '01 Song'],
    ['01 Song (Live)', '01 Song (Live)'], ['01 Song', '01 Song'], ['Copy', 'Copy'],
  ]) assert.equal(withoutCopySuffix(name), stem, name)
  assert.equal(hasCopySuffix('/a/01 The Whole World Is Watching (1).mp3'), true)
  assert.equal(hasCopySuffix('/a/02 School Is Bullshit.mp3'), false)
})

test('titles compare without case, accents or punctuation', () => {
  assert.equal(normalTitle('Café  Society!'), normalTitle('cafe society'))
  assert.notEqual(normalTitle('Song (Live)'), normalTitle('Song'))
})

const row = (path: string, title: string | null, tracknumber: string | null, tags: Record<string, unknown> = {}, discnumber: string | null = null) =>
  ({ path, title, tracknumber, discnumber, tags_json: JSON.stringify(tags) })

test('keys: number needs a track number and a title, and holds the folder; disc 1 when none; fingerprint from the tags', () => {
  const number = (...a: Parameters<typeof row>) => duplicateKeys(row(...a)).dup_number_key
  assert.match(number('/a/1.flac', 'Song', '3/11')!, /:1\/3\/song$/)
  assert.match(number('/a/1.flac', 'Song', '3', {}, '2/2')!, /:2\/3\/song$/)
  assert.equal(number('/a/1.flac', 'Song', '3'), number('/a/x.mp3', 'song', '03'))
  // Another folder (another edition, or a disc folder without a disc number): another key
  assert.notEqual(number('/a/1.flac', 'Song', '3'), number('/b/1.flac', 'Song', '3'))
  assert.equal(duplicateKeys(row('/a/1.flac', 'Song', null)).dup_number_key, null)
  assert.equal(duplicateKeys(row('/a/1.flac', '', '1')).dup_number_key, null)
  assert.equal(duplicateKeys(row('/a/1.flac', 'S', '1')).dup_audio_key, null)
  assert.ok(duplicateKeys(row('/a/1.flac', 'S', '1', { ACOUSTID_FINGERPRINT: 'AQAA' })).dup_audio_key)
  // The name key ignores the copy suffix and the extension, not the folder
  assert.equal(duplicateKeys(row('/a/01 Song (1).mp3', null, null)).dup_name_key, duplicateKeys(row('/a/01 Song.flac', null, null)).dup_name_key)
  assert.notEqual(duplicateKeys(row('/b/01 Song.flac', null, null)).dup_name_key, duplicateKeys(row('/a/01 Song.flac', null, null)).dup_name_key)
})

test('sets: tied by number or audio, through each other; the name only adds a reason', () => {
  // Same number and title, different formats
  assert.deepEqual(duplicateSets([row('/a/01.flac', 'Song', '1'), row('/a/x.mp3', 'song', '01'), row('/a/02.flac', 'Other', '2')]),
    [{ paths: ['/a/01.flac', '/a/x.mp3'], reasons: ['number'], possible: false }])
  // A "(1)" copy with the same tags
  assert.deepEqual(duplicateSets([row('/a/01 Song.flac', 'Song', '1'), row('/a/01 Song (1).flac', 'Song', '1')]),
    [{ paths: ['/a/01 Song.flac', '/a/01 Song (1).flac'], reasons: ['number', 'name'], possible: false }])
  // The name alone ties nothing: "Interlude (1)" and "Interlude (2)" are different songs
  assert.deepEqual(duplicateSets([row('/a/Interlude (1).flac', 'Interlude (1)', '3'), row('/a/Interlude (2).flac', 'Interlude (2)', '7')]), [])
  assert.deepEqual(duplicateSets([row('/a/01 Song.flac', 'Song', '1'), row('/a/01 Song (1).flac', 'Song', null)]), [])
  // The same fingerprint
  const fp = { acoustid_fingerprint: 'AQADtE' }
  assert.deepEqual(duplicateSets([row('/a/1.flac', 'A', '1', fp), row('/a/2.flac', 'B', '2', fp)]),
    [{ paths: ['/a/1.flac', '/a/2.flac'], reasons: ['audio'], possible: false }])
  // Across folders only the fingerprint ties, and the set is only possible
  assert.deepEqual(duplicateSets([row('/a/1.flac', 'S', '1'), row('/b/1.flac', 'S', '1')]), [])
  assert.deepEqual(duplicateSets([row('/a/1.flac', 'S', '1', fp), row('/b/1.flac', 'S', '1', fp)]),
    [{ paths: ['/a/1.flac', '/b/1.flac'], reasons: ['audio'], possible: true }])
  // A-B by number, B-C by fingerprint: one set of three
  const sets = duplicateSets([row('/a/a.flac', 'S', '1'), row('/a/b.flac', 'S', '1', fp), row('/a/c.flac', 'T', '9', fp)])
  assert.deepEqual(sets, [{ paths: ['/a/a.flac', '/a/b.flac', '/a/c.flac'], reasons: ['number', 'audio'], possible: false }])
  // Different tracks: no set
  assert.deepEqual(duplicateSets([row('/a/1.flac', 'A', '1'), row('/a/2.flac', 'B', '2')]), [])
})

test('the album check: on by default, can be turned off, counts the copies', () => {
  const tracks = [row('/a/01 S.flac', 'S', '1'), row('/a/01 S (1).flac', 'S', '1'), row('/a/02 T.flac', 'T', '2')].map(t => ({ ...t, album: 'Al' }))
  const [issue] = albumIssues(tracks, healthPolicy({}))
  assert.equal(issue.key, 'duplicate_tracks')
  assert.equal(issue.tracks, 2)
  assert.deepEqual(albumIssues(tracks, healthPolicy({ healthChecks: { album: { duplicate_tracks: { enabled: false } } } })), [])
  // Loose tracks with no album are not an album
  assert.deepEqual(albumIssues(tracks.map(t => ({ ...t, album: null })), healthPolicy({})), [])
  const counted = healthIssues(tracks.map(t => ({ ...t, albumartist: 'A' })), healthPolicy({ tagSettings: {} }))
  assert.deepEqual(counted.issues.map(i => [i.key, i.missing, i.total]), [['duplicate_tracks', 2, 3]])
})

test('the check is listed with its cost; its fix is the Duplicates group, first', () => {
  const def = healthCheckDefinitions().album.find(c => c.id === 'duplicate_tracks')!
  assert.equal(def.defaults.enabled, true)
  assert.equal(def.cost.tier, 'fast')
  const dup = { kind: 'duplicate_tracks', key: 'duplicate_tracks' }
  assert.equal(issueFix(dup), 'duplicates')
  assert.deepEqual(issueActions(dup), ['review_duplicates'])
  const groups = fixGroups([{ kind: 'missing_tag', key: 'date' }, dup, { kind: 'album_gain_differs', key: 'album_gain_differs' }], { hasReleaseId: true })
  assert.deepEqual(groups.map(g => g.fix), ['duplicates', 'musicbrainz', 'replaygain'])
})

test('the index: keys stored per track, album rollup in SQL, the copies counted', () => {
  const db = makeTestDb()
  const base = { format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1, artist: 'A', albumartist: 'A', album: 'Al', discnumber: null, date: '2001', genre: null, duration: '3:00', health_score: 100, has_cover_art: 1 }
  upsertTrack(db, { ...base, path: '/m/Al/01 S.flac', title: 'S', tracknumber: '1', tags_json: '{}' })
  upsertTrack(db, { ...base, path: '/m/Al/02 T.flac', title: 'T', tracknumber: '2', tags_json: '{}' })
  const policy = healthPolicy({ tagSettings: {} })
  assert.deepEqual(getUnhealthyAlbums(db, policy), [])
  upsertTrack(db, { ...base, path: '/m/Al/02 T (1).flac', title: 'T', tracknumber: '2', tags_json: '{}' })
  const [album] = getUnhealthyAlbums(db, policy)
  assert.deepEqual(album.issues.map(i => [i.key, i.count]), [['duplicate_tracks', 2]])
  assert.deepEqual(getUnhealthyAlbums(db, healthPolicy({ tagSettings: {}, healthChecks: { album: { duplicate_tracks: { enabled: false } } } })), [])
})

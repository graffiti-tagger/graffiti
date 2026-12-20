// Ignored issues in the one health definition: an ignored issue instance
// does not count, and an issue whose facts change is a new instance.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { albumHealth, albumIdentity, healthIssues, issueFingerprint, healthPolicy, trackHealth, type HealthIgnores } from '../health.js'

const policy = healthPolicy({ tagSettings: { title: 'mandatory', genre: 'mandatory', date: 'mandatory' } })
const ignoring = (entries: Array<[string, string]>) => new Map(entries)

test('an ignored track issue is listed apart and does not lower the score', () => {
  const tags = { title: 'T' }
  const plain = trackHealth(tags, null, policy)
  assert.equal(plain.score, 33)
  assert.deepEqual(plain.missing, ['genre', 'date'])

  const h = trackHealth(tags, null, policy, ignoring([['genre', '']]))
  assert.deepEqual(h.missing, ['date'])
  assert.deepEqual(h.issues.map(i => i.key), ['date'])
  assert.deepEqual(h.ignored.map(i => i.key), ['genre'])
  assert.equal(h.score, 67, 'an ignored check counts as passing')

  const all = trackHealth(tags, null, policy, ignoring([['genre', ''], ['date', '']]))
  assert.equal(all.score, 100)
})

test('a track ignore with other facts (another detail) does not hide the issue', () => {
  const p = healthPolicy({ tagSettings: {}, healthChecks: { integrity: { track_length: { enabled: true, minDurationSeconds: 30 } } } })
  const short = trackHealth({}, { pictureTypes: [], duration: '0:05' }, p)
  const issue = short.issues.find(i => i.key === 'track_length')
  assert.ok(issue?.detail, 'the length check fails with a detail')
  assert.equal(issueFingerprint(issue), issue.detail, 'a track issue\'s facts are its detail')
  const same = trackHealth({}, { pictureTypes: [], duration: '0:05' }, p, ignoring([['track_length', issue.detail!]]))
  assert.equal(same.issues.some(i => i.key === 'track_length'), false)
  const other = trackHealth({}, { pictureTypes: [], duration: '0:00' }, p, ignoring([['track_length', issue.detail!]]))
  assert.equal(other.issues.some(i => i.key === 'track_length'), true, 'a zero length is a new instance')
})

const track = (n: number, title: string, extra: Record<string, unknown> = {}) => ({
  path: `/m/Band/Record/${n} ${title}.flac`, album: 'Record', albumartist: 'Band', title, tracknumber: String(n), discnumber: '1',
  album_gain: null, ...extra,
})

test('album issues carry a fingerprint; an ignore hides only that instance', () => {
  const tracks = [track(1, 'Song'), { ...track(1, 'Song'), path: '/m/Band/Record/1 Song (1).flac' }, track(2, 'Other')]
  const plain = albumHealth(tracks, policy)
  const dup = plain.issues.find(i => i.key === 'duplicate_tracks')
  assert.ok(dup?.fingerprint)
  const ignored = albumHealth(tracks, policy, ignoring([['duplicate_tracks', dup.fingerprint!]]))
  assert.equal(ignored.issues.length, 0)
  assert.deepEqual(ignored.ignored.map(i => i.key), ['duplicate_tracks'])

  // Another track now has a copy: a new instance, shown again
  const more = [...tracks, { ...track(2, 'Other'), path: '/m/Band/Record/2 Other (1).flac' }]
  const again = albumHealth(more, policy, ignoring([['duplicate_tracks', dup.fingerprint!]]))
  assert.deepEqual(again.issues.map(i => i.key), ['duplicate_tracks'])
  assert.deepEqual(again.ignored, [])
})

test('the album gain fingerprint follows the gains', () => {
  const tracks = [track(1, 'A', { album_gain: '-7.00 dB' }), track(2, 'B', { album_gain: '-6.00 dB' })]
  const fp = albumHealth(tracks, policy).issues.find(i => i.key === 'album_gain_differs')!.fingerprint!
  assert.equal(albumHealth(tracks, policy, ignoring([['album_gain_differs', fp]])).issues.length, 0)
  const changed = [track(1, 'A', { album_gain: '-7.00 dB' }), track(2, 'B', { album_gain: '-5.00 dB' })]
  assert.equal(albumHealth(changed, policy, ignoring([['album_gain_differs', fp]])).issues.length, 1)
})

test('healthIssues leaves ignored issues out of the counts and lists them apart', () => {
  const rows = [
    { ...track(1, 'A'), tags_json: JSON.stringify({ title: 'A', date: '2001' }) },
    { ...track(2, 'B'), tags_json: JSON.stringify({ title: 'B', date: '2001' }) },
  ]
  const ignores: HealthIgnores = {
    tracks: new Map([[rows[0].path, ignoring([['genre', '']])]]),
    albums: new Map(),
  }
  const got = healthIssues(rows, policy, ignores)
  assert.deepEqual(got.issues.map(i => [i.key, i.missing]), [['genre', 1]])
  assert.deepEqual(got.ignored.map(i => [i.key, i.missing]), [['genre', 1]])

  const both: HealthIgnores = { tracks: new Map(rows.map(r => [r.path, ignoring([['genre', '']])])), albums: new Map() }
  const none = healthIssues(rows, policy, both)
  assert.deepEqual(none.issues, [])
  assert.deepEqual(none.ignored.map(i => [i.key, i.missing]), [['genre', 2]])

  // Album issues are ignored per album (albumIdentity)
  const dupRows = [...rows, { ...rows[0], path: '/m/Band/Record/1 A (1).flac' }]
  const fp = healthIssues(dupRows, policy).issues.find(i => i.key === 'duplicate_tracks')
  assert.ok(fp)
  const dupFp = albumHealth(dupRows, policy).issues.find(i => i.key === 'duplicate_tracks')!.fingerprint!
  const albumIgnore: HealthIgnores = { tracks: new Map(), albums: new Map([[albumIdentity(dupRows[0]), ignoring([['duplicate_tracks', dupFp]])]]) }
  const res = healthIssues(dupRows, policy, albumIgnore)
  assert.equal(res.issues.some(i => i.key === 'duplicate_tracks'), false)
  assert.deepEqual(res.ignored.map(i => i.key), ['duplicate_tracks'])
})

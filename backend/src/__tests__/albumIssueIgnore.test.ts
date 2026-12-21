// Ignoring an album check on an album as a whole ("always"): the album's
// surplus or missing tracks stop counting whatever files come and go, the
// ignore survives a rescan, and it follows the album when a write renames it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { upsertTrack, getHealthSummary, getUnhealthyAlbums, healthAlbumRows } from '../db.js'
import { computeHealth, healthIssues, healthPolicy, albumIdentity } from '../pipeline/health.js'
import { duplicateKeys } from '../pipeline/duplicates.js'
import { ignoreIssue, unignoreIssue } from '../pipeline/ignoreIssues.js'
import { listIgnores, loadHealthIgnores, ANY_INSTANCE } from '../healthIgnores.js'

type Track = Parameters<typeof upsertTrack>[1]
const policy = healthPolicy({ tagSettings: { title: 'mandatory' } })
type Db = ReturnType<typeof makeTestDb>

function put(db: Db, path: string, t: { n: string; album?: string; albumartist?: string; title?: string }) {
  const album = t.album ?? 'Help!'
  const albumartist = t.albumartist ?? 'The Beatles'
  const title = t.title ?? `Song ${t.n}`
  const tags = { title, albumartist, album, tracknumber: t.n }
  const tags_json = JSON.stringify(tags)
  upsertTrack(db, {
    path, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
    title, artist: albumartist, albumartist, album, tracknumber: t.n, discnumber: null, date: null, genre: null,
    duration: null, tags_json, has_cover_art: 1, health_score: computeHealth(tags_json, true, policy),
    ...duplicateKeys({ path, title, tracknumber: t.n, tags_json }),
  } as Track)
  return path
}

/** Help!: three tracks of a 3-track release and a fourth beyond the total (surplus). */
function surplusAlbum() {
  const db = makeTestDb()
  const paths = ['1/3', '2/3', '3/3', '4/3'].map((n, i) => put(db, `/m/Beatles/Help/0${i + 1}.flac`, { n }))
  return { db, paths }
}

const unhealthy = (db: Db) => getUnhealthyAlbums(db, policy).map(a => a.album)
const ignoredKeys = (db: Db, paths: string[]) => {
  const rows = paths.flatMap(p => healthAlbumRows(db, [p]).flat())
  return healthIssues(rows, policy, loadHealthIgnores(db)).ignored.map(i => i.key)
}

test('always: surplus tracks are ignored on the album, not per file', () => {
  const { db, paths } = surplusAlbum()
  assert.deepEqual(unhealthy(db), ['Help!'])
  assert.deepEqual(ignoreIssue(db, policy, { paths, key: 'surplus_tracks', reason: 'Split from a box set', always: true }), { ignored: 1 })
  const [rec] = listIgnores(db)
  assert.equal(rec.scope, 'album')
  assert.equal(rec.target, albumIdentity({ albumartist: 'The Beatles', album: 'Help!' }))
  assert.equal(rec.fingerprint, ANY_INSTANCE)
  assert.deepEqual(unhealthy(db), [])
  assert.equal(getHealthSummary(db, policy).albumsWithIssues, 0)
  assert.deepEqual(ignoredKeys(db, paths), ['surplus_tracks'])
})

test('always: another surplus file, or a rescan, does not bring the issue back', () => {
  const { db, paths } = surplusAlbum()
  ignoreIssue(db, policy, { paths, key: 'surplus_tracks', always: true })
  // A rescan writes each row again
  for (const [i, p] of paths.entries()) put(db, p, { n: `${i + 1}/3` })
  assert.deepEqual(unhealthy(db), [])
  // Another file beyond the total: the surplus facts change
  put(db, '/m/Beatles/Help/05.flac', { n: '5/3' })
  assert.deepEqual(unhealthy(db), [])
  // Without "always", the same change shows the issue again (the fingerprint)
  const other = surplusAlbum()
  ignoreIssue(other.db, policy, { paths: other.paths, key: 'surplus_tracks' })
  assert.deepEqual(unhealthy(other.db), [])
  put(other.db, '/m/Beatles/Help/05.flac', { n: '5/3' })
  assert.deepEqual(unhealthy(other.db), ['Help!'])
})

test('always: missing tracks stay ignored when the missing numbers change', () => {
  const db = makeTestDb()
  const paths = ['1/5', '2/5'].map((n, i) => put(db, `/m/Beatles/Rubber/0${i + 1}.flac`, { n, album: 'Rubber Soul' }))
  // Missing tracks is information only; it lists but does not make the album unhealthy
  const before = healthIssues(healthAlbumRows(db, paths).flat(), policy, loadHealthIgnores(db))
  assert.ok(before.issues.some(i => i.key === 'missing_tracks'))
  ignoreIssue(db, policy, { paths, key: 'missing_tracks', always: true })
  put(db, '/m/Beatles/Rubber/03.flac', { n: '3/5', album: 'Rubber Soul' })
  const after = healthIssues(healthAlbumRows(db, paths).flat(), policy, loadHealthIgnores(db))
  assert.ok(!after.issues.some(i => i.key === 'missing_tracks'))
  assert.ok(after.ignored.some(i => i.key === 'missing_tracks'))
})

test('the album ignore follows the album when every track is renamed', () => {
  const { db, paths } = surplusAlbum()
  ignoreIssue(db, policy, { paths, key: 'surplus_tracks', reason: 'Box set', always: true })
  // A write renames the album file by file: the ignore stays until the last one goes
  put(db, paths[0], { n: '1/3', album: 'Help! (Remaster)' })
  assert.equal(listIgnores(db)[0].target, albumIdentity({ albumartist: 'The Beatles', album: 'Help!' }))
  for (const [i, p] of paths.entries()) put(db, p, { n: `${i + 1}/3`, album: 'Help! (Remaster)' })
  const [rec] = listIgnores(db)
  assert.equal(rec.target, albumIdentity({ albumartist: 'The Beatles', album: 'Help! (Remaster)' }))
  assert.equal(rec.reason, 'Box set')
  assert.deepEqual(unhealthy(db), [])
  // The album artist too
  for (const [i, p] of paths.entries()) put(db, p, { n: `${i + 1}/3`, album: 'Help! (Remaster)', albumartist: 'Beatles' })
  assert.equal(listIgnores(db)[0].target, albumIdentity({ albumartist: 'Beatles', album: 'Help! (Remaster)' }))
  assert.deepEqual(unhealthy(db), [])
})

test('a track retagged out of the album does not take the album ignore with it', () => {
  const { db, paths } = surplusAlbum()
  ignoreIssue(db, policy, { paths, key: 'surplus_tracks', always: true })
  put(db, paths[3], { n: '4/3', album: 'Somewhere Else' })
  assert.deepEqual(listIgnores(db).map(r => r.target), [albumIdentity({ albumartist: 'The Beatles', album: 'Help!' })])
})

test('un-ignore removes the album ignore and the files kept', () => {
  const { db, paths } = surplusAlbum()
  ignoreIssue(db, policy, { paths: [paths[3]], key: 'surplus_tracks' })
  ignoreIssue(db, policy, { paths, key: 'surplus_tracks', always: true })
  assert.equal(listIgnores(db).length, 2)
  assert.deepEqual(unignoreIssue(db, policy, { paths, key: 'surplus_tracks' }), { removed: 2 })
  assert.deepEqual(unhealthy(db), ['Help!'])
})

test('always on a track check is per track, as before', () => {
  const db = makeTestDb()
  const p = put(db, '/m/Beatles/Help/01.flac', { n: '1/1', title: '' })
  ignoreIssue(db, policy, { paths: [p], key: 'title', always: true })
  const [rec] = listIgnores(db)
  assert.equal(rec.scope, 'track')
  assert.notEqual(rec.fingerprint, ANY_INSTANCE)
})

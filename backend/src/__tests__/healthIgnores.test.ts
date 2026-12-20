// Ignored issues, through the database: every count agrees (the Health
// summary, the nav badge, the Grid preset, the Library dot and the Dashboard),
// ignores follow a moved track, and un-ignoring brings the issue back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import {
  upsertTrack, getHealthSummary, getUnhealthyAlbums, getUnhealthyAlbumTracks, getLibraryStats, getTrackByPath,
  queryTracks, moveTrackSideRows, getHealthIssueAlbums,
} from '../db.js'
import { artistAlbums, libraryArtists } from '../libraryTree.js'
import { computeHealth, healthPolicy } from '../pipeline/health.js'
import { duplicateKeys } from '../pipeline/duplicates.js'
import { ignoreIssue, unignoreIssue } from '../pipeline/ignoreIssues.js'
import { listIgnores } from '../healthIgnores.js'

type Track = Parameters<typeof upsertTrack>[1]
const policy = healthPolicy({ tagSettings: { title: 'mandatory', genre: 'mandatory' } })

function library() {
  const db = makeTestDb()
  const add = (path: string, album: string, title: string, n: number, genre?: string) => {
    const tags = { title, albumartist: 'Band', album, tracknumber: String(n), ...(genre ? { genre } : {}) }
    const tags_json = JSON.stringify(tags)
    upsertTrack(db, {
      path, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
      title, artist: 'Band', albumartist: 'Band', album, tracknumber: String(n), discnumber: null, date: null, genre: genre ?? null,
      duration: null, tags_json, has_cover_art: 1, health_score: computeHealth(tags_json, true, policy),
      ...duplicateKeys({ path, title, tracknumber: String(n), tags_json }),
    } as Track)
    return path
  }
  return {
    db,
    // One track without genre: its issue will be ignored
    noGenre: add('/m/Band/One/1.flac', 'One', 'A', 1),
    oneOk: add('/m/Band/One/2.flac', 'One', 'B', 2, 'Rock'),
    // A copy: an album issue, to be ignored
    dup: add('/m/Band/Two/1.flac', 'Two', 'A', 1, 'Rock'),
    dupCopy: add('/m/Band/Two/1 (1).flac', 'Two', 'A', 1, 'Rock'),
    // Two tracks without genre; only one gets ignored
    three1: add('/m/Band/Three/1.flac', 'Three', 'A', 1),
    three2: add('/m/Band/Three/2.flac', 'Three', 'B', 2),
    fine: add('/m/Band/Four/1.flac', 'Four', 'A', 1, 'Rock'),
  }
}

/** Every place that says which albums and tracks have issues. */
function everyCount(db: ReturnType<typeof makeTestDb>) {
  const summary = getHealthSummary(db, policy)
  const grid = queryTracks(db, { conditions: [{ key: '', op: 'unhealthy' }], policy, limit: 1000 })
  const dots = (artistAlbums(db, 'Band', policy) ?? []).filter(a => a.unhealthy).map(a => a.name).sort()
  const artistDot = libraryArtists(db, policy).artists.find(a => a.artist === 'Band')?.unhealthyAlbums
  return {
    albumsWithIssues: summary.albumsWithIssues,
    failingTracks: summary.checked - summary.passing,
    gridTracks: grid.total,
    unhealthyAlbums: getUnhealthyAlbums(db, policy).map(a => a.album).sort(),
    albumTracks: [...new Set(getUnhealthyAlbumTracks(db, policy).map(t => t.album))].sort(),
    dashboard: getLibraryStats(db, '/m', policy).unhealthyAlbumCount,
    issueAlbums: getHealthIssueAlbums(db, policy).map(i => [i.key, i.albums]),
    dots,
    artistDot,
  }
}

test('the summary, the Grid preset, the Library dot and the Dashboard agree with ignores present', () => {
  const l = library()
  const before = everyCount(l.db)
  assert.deepEqual(before.unhealthyAlbums, ['One', 'Three', 'Two'])
  assert.equal(before.failingTracks, before.gridTracks)

  ignoreIssue(l.db, policy, { paths: [l.noGenre], key: 'genre', reason: 'Spoken word' })
  ignoreIssue(l.db, policy, { paths: [l.dup], key: 'duplicate_tracks', reason: null })
  ignoreIssue(l.db, policy, { paths: [l.three1], key: 'genre', reason: null })

  const after = everyCount(l.db)
  assert.deepEqual(after.unhealthyAlbums, ['Three'])
  assert.deepEqual(after.albumTracks, ['Three'])
  assert.deepEqual(after.dots, ['Three'])
  assert.equal(after.artistDot, 1)
  assert.equal(after.albumsWithIssues, 1)
  assert.equal(after.dashboard, 1)
  assert.equal(after.failingTracks, 1, 'only the Three track not ignored')
  assert.equal(after.gridTracks, 1)
  assert.deepEqual(after.issueAlbums, [['genre', 1]])
  assert.equal(getTrackByPath(l.db, l.noGenre)!.health_score, 100, 'an ignored issue counts as passing')

  // Shown again when asked for: albums whose issues are all ignored too
  assert.deepEqual(getUnhealthyAlbums(l.db, policy, true).map(a => a.album).sort(), ['One', 'Three', 'Two'])
})

test('un-ignoring brings the issue back', () => {
  const l = library()
  ignoreIssue(l.db, policy, { paths: [l.noGenre, l.oneOk], key: 'genre', reason: null })
  assert.equal(listIgnores(l.db).length, 1, 'only tracks that fail the check are ignored')
  ignoreIssue(l.db, policy, { paths: [l.dup], key: 'duplicate_tracks', reason: null })
  assert.deepEqual(everyCount(l.db).unhealthyAlbums, ['Three'])
  assert.equal(unignoreIssue(l.db, policy, { paths: [l.noGenre, l.oneOk], key: 'genre' }).removed, 1)
  assert.equal(unignoreIssue(l.db, policy, { paths: [l.dup, l.dupCopy], key: 'duplicate_tracks' }).removed, 1)
  assert.equal(getTrackByPath(l.db, l.noGenre)!.health_score, 50)
  assert.deepEqual(everyCount(l.db).unhealthyAlbums, ['One', 'Three', 'Two'])
})

test('an ignore is kept with its reason and date, and follows a moved track', () => {
  const l = library()
  ignoreIssue(l.db, policy, { paths: [l.noGenre], key: 'genre', reason: 'Spoken word' })
  const [rec] = listIgnores(l.db)
  assert.equal(rec.scope, 'track')
  assert.equal(rec.target, l.noGenre)
  assert.equal(rec.reason, 'Spoken word')
  assert.ok(Math.abs(rec.createdAt - Date.now() / 1000) < 60)

  const to = '/m/Band/One/01 A.flac'
  l.db.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(to, l.noGenre)
  moveTrackSideRows(l.db, l.noGenre, to)
  assert.deepEqual(listIgnores(l.db).map(r => r.target), [to])
  assert.deepEqual(everyCount(l.db).unhealthyAlbums, ['Three', 'Two'])
})

test('a new copy is a new instance: the album shows again', () => {
  const l = library()
  ignoreIssue(l.db, policy, { paths: [l.dup], key: 'duplicate_tracks', reason: null })
  assert.ok(!everyCount(l.db).unhealthyAlbums.includes('Two'))
  const path = '/m/Band/Two/2 (1).flac'
  for (const p of ['/m/Band/Two/2.flac', path]) {
    const tags_json = JSON.stringify({ title: 'B', albumartist: 'Band', album: 'Two', tracknumber: '2', genre: 'Rock' })
    upsertTrack(l.db, {
      path: p, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
      title: 'B', artist: 'Band', albumartist: 'Band', album: 'Two', tracknumber: '2', discnumber: null, date: null, genre: 'Rock',
      duration: null, tags_json, has_cover_art: 1, health_score: 100, ...duplicateKeys({ path: p, title: 'B', tracknumber: '2', tags_json }),
    } as Track)
  }
  assert.ok(everyCount(l.db).unhealthyAlbums.includes('Two'))
})

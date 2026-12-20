// Library routes, on real FLAC files in a temp library.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { libraryRoutes } from '../library.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getTrackByPath, upsertTrack } from '../../db.js'
import { driverFor } from '../../drivers/index.js'
import { computeHealth } from '../../pipeline/health.js'
import { NO_RELEASE_ID_NOTE } from '../../pipeline/healthFixes.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest, finishedJob } from './routeHelpers.js'

const env = await setupEnv('library')
after(env.cleanup)

const post = (url: string, payload?: unknown) => ({ method: 'POST' as const, url, ...(payload === undefined ? {} : { payload: payload as object }) })
const albumDir = join(env.library, 'Band', 'Record')
const tags = (n: number) => ({ title: `Song ${n}`, artist: 'Band', albumartist: 'Band', album: 'Record', tracknumber: String(n), date: '2001' })

test('scan indexes the library; tracks, tree and albums read the index', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(libraryRoutes)
  await flacFile(join(albumDir, '01.flac'), tags(1))
  await flacFile(join(albumDir, '02.flac'), tags(2))
  getDb().prepare('DELETE FROM tracks').run()

  // A job: 202 at once, the counts in its result
  const scan = await finishedJob(await app.inject(post('/api/library/scan')))
  assert.equal(scan.status, 'done')
  assert.equal((scan.result as { scanned: number }).scanned, 2)
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n, 2)

  const all = (await app.inject({ url: '/api/library/tracks' })).json()
  assert.equal(all.total, 2)
  assert.equal(all.limit, null)
  const page = (await app.inject({ url: `/api/library/tracks?limit=1&offset=1&sortKey=title&sortDir=desc&filters=${encodeURIComponent('{"album":"rec"}')}` })).json()
  assert.deepEqual(page.tracks.map((r: { title: string }) => r.title), ['Song 1'])
  assert.equal(page.total, 2)

  const tree = (await app.inject({ url: '/api/library/tree' })).json()
  assert.deepEqual(tree.artists.map((a: { artist: string; albumCount: number; trackCount: number }) => [a.artist, a.albumCount, a.trackCount]), [['Band', 1, 2]])
  const tracks = (await app.inject({ url: '/api/library/tree/tracks?artist=Band&album=Record' })).json()
  assert.deepEqual(tracks.tracks.map((t: { title: string }) => t.title), ['Song 1', 'Song 2'])
  const albums = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json()
  assert.equal(albums.total, albums.albums.length)
})

// Indexed tracks with no files behind them: these routes only read the index
function indexTracks() {
  const db = getDb()
  db.prepare('DELETE FROM tracks').run()
  const track = (path: string, albumartist: string, album: string, health: number, tags: Record<string, string> = {}) => upsertTrack(db, {
    path, format: 'flac', file_size: 1000, file_mtime: 1, file_birthtime: 1, title: null, artist: null,
    albumartist, album, tracknumber: path.slice(-6, -5), discnumber: null, date: '1999', genre: 'Jazz',
    duration: '3:00', tags_json: JSON.stringify(tags), health_score: health, has_cover_art: 1,
  })
  track('/m/B/X/2.flac', 'B', 'X', 100, { musicbrainz_releaseid: 'rx' })
  track('/m/B/X/1.flac', 'B', 'X', 50)
  track('/m/A/Y/1.flac', 'A', 'Y', 100)
  track('/m/C/Z/1.flac', 'C', 'Z', 70)
}

test('stats sums up the library for the Dashboard', async () => {
  indexTracks()
  const app = await routeApp(libraryRoutes)
  const res = await app.inject({ url: '/api/library/stats' })
  assert.equal(res.statusCode, 200)
  const stats = res.json()
  assert.equal(stats.libraryPath, env.library)
  assert.equal(stats.tracks, 4)
  assert.equal(stats.albums, 3)
  assert.equal(stats.totalSecs, 720)
  assert.deepEqual(stats.formats, [{ fmt: 'FLAC', count: 4, secs: 720, bytes: 4000 }])
  assert.equal(stats.unhealthyAlbumCount, 2)
  assert.deepEqual(stats.unhealthyAlbums[0], { albumartist: 'C', album: 'Z', path: '/m/C/Z/1.flac', avgHealth: 70, paths: ['/m/C/Z/1.flac'] })
  assert.deepEqual(stats.unhealthyAlbums[1].paths, ['/m/B/X/1.flac', '/m/B/X/2.flac'])
})

test('unhealthy albums come with their tracks when asked', async () => {
  indexTracks()
  const app = await routeApp(libraryRoutes)
  const plain = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json()
  assert.equal(plain.albums[0].paths, undefined)
  const { albums, total } = (await app.inject({ url: '/api/library/albums?unhealthy=1&paths=1' })).json()
  assert.equal(total, 2)
  assert.deepEqual(albums.map((a: { album: string; paths: string[] }) => [a.album, a.paths]), [
    ['X', ['/m/B/X/1.flac', '/m/B/X/2.flac']],
    ['Z', ['/m/C/Z/1.flac']],
  ])
  const flat = (await app.inject({ url: '/api/library/albums/paths?unhealthy=1' })).json()
  assert.deepEqual(flat, { paths: ['/m/B/X/1.flac', '/m/B/X/2.flac', '/m/C/Z/1.flac'] })
})

test('the tree is read a level at a time', async () => {
  indexTracks()
  const app = await routeApp(libraryRoutes)
  const tree = (await app.inject({ url: '/api/library/tree' })).json()
  assert.deepEqual(tree.artists.map((a: { artist: string }) => a.artist), ['A', 'B', 'C'])
  assert.equal(tree.albums, 3)
  assert.equal(tree.tracks, 4)

  const albums = (await app.inject({ url: '/api/library/tree/albums?artist=B' })).json()
  assert.deepEqual(albums.albums.map((a: { name: string; trackCount: number; unhealthy: boolean }) => [a.name, a.trackCount, a.unhealthy]), [['X', 2, true]])
  assert.equal((await app.inject({ url: '/api/library/tree/albums?artist=Nobody' })).statusCode, 404)

  const album = (await app.inject({ url: '/api/library/tree/tracks?artist=B&album=X' })).json()
  assert.deepEqual(album.tracks.map((t: { path: string }) => t.path), ['/m/B/X/1.flac', '/m/B/X/2.flac'])
  assert.equal(album.tracks[1].tags.musicbrainz_releaseid, 'rx')
  assert.equal((await app.inject({ url: '/api/library/tree/tracks?artist=B&album=Nope' })).statusCode, 404)

  const artistFilesRes = (await app.inject({ url: '/api/library/tree/paths?artist=B' })).json()
  assert.deepEqual(artistFilesRes.paths, ['/m/B/X/1.flac', '/m/B/X/2.flac'])
  // Each file with its artist tags as written in the file (this index has none)
  assert.deepEqual(artistFilesRes.files[0], { path: '/m/B/X/1.flac', tags: { albumartist: '', artist: '' } })

  const found = (await app.inject({ url: '/api/library/tree/search?q=x' })).json()
  assert.deepEqual(found.artists.map((a: { artist: string }) => a.artist), ['B'])
  assert.deepEqual(found.openArtists, ['B'])
  assert.deepEqual((await app.inject({ url: '/api/library/tree/search?q=%20' })).json(), { artists: [], openArtists: [], openAlbums: [], matches: 0, capped: false })
})

test('track-albums gives the album and release of each path', async () => {
  indexTracks()
  const app = await routeApp(libraryRoutes)
  const res = await app.inject(post('/api/library/track-albums', { paths: ['/m/B/X/2.flac', '/m/gone.flac'] }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { tracks: [{ path: '/m/B/X/2.flac', albumartist: 'B', artist: '', album: 'X', musicbrainz_releaseid: 'rx' }] })
})

test('tracks take Grid conditions and a search; values counts a tag\'s values', async () => {
  indexTracks()
  const app = await routeApp(libraryRoutes)
  const where = (conditions: unknown) => `/api/library/tracks?where=${encodeURIComponent(JSON.stringify(conditions))}`
  const paths = (res: { json(): { tracks: Array<{ path: string }> } }) => res.json().tracks.map(t => t.path).sort()
  assert.deepEqual(paths(await app.inject({ url: where([{ key: 'albumartist', op: 'is', value: 'B' }]) })), ['/m/B/X/1.flac', '/m/B/X/2.flac'])
  assert.deepEqual(paths(await app.inject({ url: where([{ key: 'albumartist', op: 'isNot', value: 'B' }, { key: '', op: 'unhealthy' }]) })), ['/m/C/Z/1.flac'])
  assert.deepEqual(paths(await app.inject({ url: '/api/library/tracks?search=rx' })), ['/m/B/X/2.flac'])
  // Missing mandatory checks: the tracks Health counts as not passing
  const summary = (await app.inject({ url: '/api/library/health-summary' })).json()
  const unhealthy = (await app.inject({ url: where([{ key: '', op: 'unhealthy' }]) })).json()
  assert.equal(unhealthy.total, summary.checked - summary.passing)

  const values = (await app.inject({ url: '/api/library/values?key=albumartist&q=b' })).json()
  assert.deepEqual(values, { values: [{ value: 'B', count: 2 }] })
  assert.equal((await app.inject({ url: '/api/library/values?key=albumartist&limit=1' })).json().values.length, 1)
})

test('Grid conditions are checked', async () => {
  const app = await routeApp(libraryRoutes)
  const where = (raw: string) => app.inject({ url: `/api/library/tracks?where=${encodeURIComponent(raw)}` })
  assert.match(badRequest(await where('nope')), /where must be a JSON list of conditions/)
  assert.match(badRequest(await where('{"key":"a"}')), /where must be a JSON list of conditions/)
  assert.match(badRequest(await where('[{"key":"a","op":"regex","value":"x"}]')), /unknown match "regex"/)
  assert.match(badRequest(await where('[{"op":"is","value":"x"}]')), /needs a tag/)
  assert.match(badRequest(await app.inject({ url: '/api/library/values' })), /key/)
  assert.match(badRequest(await app.inject({ url: '/api/library/values?key=title&limit=x' })), /limit must match pattern/)
})

test('library queries refuse invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject({ url: '/api/library/tracks?limit=ten' })), /limit must match pattern/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tracks?offset=-1' })), /offset must match pattern/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tracks?sortDir=up' })), /sortDir/)
  assert.match(badRequest(await app.inject({ url: '/api/library/albums' })), /unhealthy/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tree/albums' })), /artist/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tree/tracks?artist=A' })), /album/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tree/paths' })), /artist/)
  assert.match(badRequest(await app.inject({ url: '/api/library/tree/search' })), /q/)
  assert.match(badRequest(await app.inject({ url: '/api/library/albums?unhealthy=0' })), /unhealthy must be equal to constant/)
  assert.match(badRequest(await app.inject({ url: '/api/library/albums?unhealthy=1&paths=yes' })), /paths must be equal to constant/)
  assert.match(badRequest(await app.inject({ url: '/api/library/albums/paths' })), /unhealthy/)
  assert.match(badRequest(await app.inject(post('/api/library/track-albums', {}))), /paths/)
  assert.match(badRequest(await app.inject(post('/api/library/track-albums', { paths: [] }))), /paths must NOT have fewer than 1 items/)
})

test('rebuild runs as a job; its status shows the result', async () => {
  const app = await routeApp(libraryRoutes)
  const job = await finishedJob(await app.inject(post('/api/library/rebuild')))
  assert.equal(job.status, 'done')
  const status = (await app.inject({ url: '/api/library/rebuild/status' })).json()
  assert.equal(status.running, false)
  assert.equal(status.jobId, job.id)
  assert.equal(status.status, 'done')
})

test('scan and rebuild refuse without a library folder', async () => {
  const config = await readConfig()
  const app = await routeApp(libraryRoutes, { config: async () => ({ ...config, libraryPath: '' }) })
  assert.match(badRequest(await app.inject(post('/api/library/scan'))), /Library path not configured/)
  assert.match(badRequest(await app.inject(post('/api/library/rebuild'))), /Library path not configured/)
})

test('path review lists misplaced files and moves them', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const misplaced = await flacFile(join(env.library, 'loose.flac'), tags(3))
  const app = await routeApp(libraryRoutes)
  const review = (await app.inject({ url: '/api/library/path-review' })).json()
  const move = review.results.find((r: { path: string }) => r.path === misplaced)
  assert.ok(move?.destination.startsWith(albumDir), JSON.stringify(review))

  const job = await finishedJob(await app.inject(post('/api/library/path-review', { moves: [{ path: misplaced, destination: move.destination }] })))
  assert.equal(job.kind, 'organize')
  assert.deepEqual([job.status, job.done, job.total], ['done', 1, 1])
  assert.deepEqual((job.result as { results: unknown[] }).results, [{ path: misplaced, destination: move.destination }])
  await access(move.destination)
  await assert.rejects(access(misplaced))
})

test('path review refuses invalid moves', async () => {
  const app = await routeApp(libraryRoutes)
  const p = join(env.library, 'x.flac')
  assert.match(badRequest(await app.inject(post('/api/library/path-review', { moves: [] }))), /moves must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject(post('/api/library/path-review', { moves: [{ path: p }] }))), /destination/)
  assert.equal(badRequest(await app.inject(post('/api/library/path-review', { moves: [{ path: p, destination: p }, { path: p, destination: p }] }))), 'moves must contain unique paths and reviewed destinations')
})

test('audit-tags compares the index with the files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(albumDir, '04.flac'), tags(4))
  await driverFor(file).writeTags(file, { title: 'Changed behind our back' })
  const app = await routeApp(libraryRoutes)
  const one = await finishedJob(await app.inject(post('/api/library/audit-tags', { paths: [file] })))
  assert.equal(one.kind, 'audit')
  assert.deepEqual((one.result as { results: Array<{ path: string; differing: string[] }> }).results.map(r => [r.path, r.differing]), [[file, ['title']]])
  // No body: the whole library, read only
  const all = await finishedJob(await app.inject(post('/api/library/audit-tags')))
  assert.equal(all.access, 'read')
  assert.ok((all.result as { results: unknown[] }).results.length >= 1)
  assert.equal(all.done, all.total)
})

test('audit-tags refuses invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/audit-tags', { paths: 'all' }))), /paths must be array/)
  assert.equal(badRequest(await app.inject(post('/api/library/audit-tags', { repair: true }))), 'paths required for repair')
  assert.match(badRequest(await app.inject(post('/api/library/audit-tags', { repair: 'yes' }))), /repair must be boolean/)
})

test('recompute-health and health-issues', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(albumDir, '05.flac'), { title: 'No genre' })
  const config = await readConfig()
  await writeConfig({ ...config, tagSettings: { ...config.tagSettings, genre: 'mandatory' } })
  const app = await routeApp(libraryRoutes)
  const recompute = (await app.inject(post('/api/library/recompute-health'))).json()
  assert.ok(recompute.updated >= 1)
  const issues = (await app.inject(post('/api/library/health-issues', { paths: [file] }))).json()
  assert.equal(issues.total, 1)
  assert.deepEqual(issues.issues.find((i: { key: string }) => i.key === 'genre'), {
    key: 'genre', kind: 'missing_tag', missing: 1, total: 1, fix: 'manual', actions: ['edit_tags'],
    hint: 'MusicBrainz does not reliably give this tag: type it in.',
  })
  // Typed in, not looked up
  assert.deepEqual(issues.fixes.find((g: { fix: string }) => g.fix === 'manual'), { fix: 'manual', keys: ['genre'], actions: ['edit_tags'] })
  assert.deepEqual((await app.inject(post('/api/library/health-issues', { paths: [] }))).json().total, 0)
})

test('health-issues lists exactly what the stored score counts as missing', async () => {
  const db = getDb()
  db.prepare('DELETE FROM tracks').run()
  const config = await readConfig()
  const tagSettings = { title: 'mandatory', rg_track_gain: 'mandatory', musicbrainz_recordingid: 'mandatory', cover_art: 'mandatory' } as const
  await writeConfig({ ...config, tagSettings })
  // Stored as the files hold them: ReplayGain under its file key, the
  // recording ID under Picard's name for it
  const fileTags = { title: 'T', replaygain_track_gain: '-7 dB', MUSICBRAINZ_TRACKID: 'rec' }
  upsertTrack(db, {
    path: '/m/rg.flac', format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1, title: 'T', artist: null,
    albumartist: null, album: null, tracknumber: null, discnumber: null, date: null, genre: null,
    duration: null, tags_json: JSON.stringify(fileTags), health_score: computeHealth(JSON.stringify(fileTags), false, tagSettings), has_cover_art: 0,
  })
  const app = await routeApp(libraryRoutes)
  const issues = (await app.inject(post('/api/library/health-issues', { paths: ['/m/rg.flac', '/m/not-indexed.flac'] }))).json()
  // Before, ReplayGain and the recording ID were listed too, though the score counted them
  assert.deepEqual(issues, {
    issues: [{
      key: 'cover_art', kind: 'missing_art', missing: 1, total: 1, label: 'Front cover', pictureType: 3,
      fix: 'art', actions: ['art'], hint: 'Add the cover from another track, a folder image, the Cover Art Archive or a file.',
    }],
    // The file has a recording ID but no release ID: the art step can't use the Cover Art Archive
    fixes: [{ fix: 'art', keys: ['cover_art'], actions: ['art', 'find_release'], note: NO_RELEASE_ID_NOTE }],
    hasReleaseId: false,
    total: 1,
    tracks: [],
  })
  assert.equal(getTrackByPath(db, '/m/rg.flac')!.health_score, 75)
  await writeConfig(config)
})

test('health-summary and health-checks', async () => {
  const db = getDb()
  db.prepare('DELETE FROM tracks').run()
  const config = await readConfig()
  await writeConfig({ ...config, tagSettings: { title: 'mandatory' } })
  const add = (path: string, tags: Record<string, string>) => upsertTrack(db, {
    path, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1, title: tags.title ?? null, artist: null,
    albumartist: 'A', album: 'Al', tracknumber: null, discnumber: null, date: null, genre: null,
    duration: '3:00', tags_json: JSON.stringify(tags), health_score: tags.title ? 100 : 50, has_cover_art: 0, picture_types: '[]',
  })
  add('/m/a.flac', { title: 'T', replaygain_album_gain: '-7 dB' })
  add('/m/b.flac', { title: 'T', replaygain_album_gain: '-6 dB' })
  add('/m/c.flac', {})
  const app = await routeApp(libraryRoutes)
  assert.deepEqual((await app.inject({ url: '/api/library/health-summary' })).json(),
    { tracks: 3, checked: 3, passing: 0, passingPercent: 0, albums: 1, albumsWithIssues: 1 })
  // ?issues=1 adds the albums per issue (the Dashboard's health card)
  const withIssues = (await app.inject({ url: '/api/library/health-summary?issues=1' })).json()
  assert.equal(withIssues.albumsWithIssues, 1)
  assert.deepEqual(withIssues.issues.map((i: { key: string; albums: number; tracks: number }) => [i.key, i.albums, i.tracks]),
    [['album_gain_differs', 1, 3], ['title', 1, 1]])
  assert.match(badRequest(await app.inject({ url: '/api/library/health-summary?issues=yes' })), /issues/)
  const issues = (await app.inject(post('/api/library/health-issues', { paths: ['/m/a.flac', '/m/b.flac', '/m/c.flac'] }))).json()
  assert.deepEqual(issues.issues.map((i: { kind: string; missing: number }) => [i.kind, i.missing]), [['album_gain_differs', 3], ['missing_tag', 1]])
  // What differs leads the hint
  assert.equal(issues.issues[0].detail, '2 different album gains; 1 of 3 tracks has none.')
  assert.equal(issues.issues[0].hint, '2 different album gains; 1 of 3 tracks has none. Run ReplayGain (rsgain) on the whole album.')
  // Album gain is fixed by ReplayGain alone; the missing title by MusicBrainz
  assert.deepEqual(issues.fixes.map((g: { fix: string; keys: string[] }) => [g.fix, g.keys]), [['musicbrainz', ['title']], ['replaygain', ['album_gain_differs']]])
  const albums = (await app.inject({ url: '/api/library/albums?unhealthy=1' })).json()
  assert.deepEqual(albums.albums[0].issues.map((i: { key: string; count: number }) => [i.key, i.count]), [['album_gain_differs', 3], ['title', 1]])
  const checks = (await app.inject({ url: '/api/library/health-checks' })).json()
  assert.equal(checks.art[0].key, 'cover_art')
  // Every integrity check, with what it costs for Settings to show
  assert.equal(checks.integrity[0].id, 'track_length')
  assert.deepEqual(checks.integrity.find((c: { id: string }) => c.id === 'decode').cost.tier, 'slow')
  assert.deepEqual(checks.integrity.find((c: { id: string }) => c.id === 'acoustid_recording').cost.tier, 'network')
  assert.equal(checks.integrity.find((c: { id: string }) => c.id === 'fake_lossless').defaults.enabled, false)
  assert.equal(checks.album[0].id, 'album_gain_differs')
  await writeConfig(config)
  db.prepare('DELETE FROM tracks').run()
})

test('health-issues refuses invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/health-issues', {}))), /paths/)
  assert.match(badRequest(await app.inject(post('/api/library/health-issues', { paths: [1] }))), /paths\/0 must be string/)
})

test('delete removes library files and refuses others', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(albumDir, '06.flac'), tags(6))
  const app = await routeApp(libraryRoutes)
  const res = (await app.inject(post('/api/library/delete', { paths: [file] }))).json()
  assert.deepEqual(res.deleted, [file])
  await assert.rejects(access(file))
  assert.equal(getTrackByPath(getDb(), file), undefined)

  const outside = join(env.dir, 'outside.flac')
  await writeFile(outside, '')
  assert.equal((await app.inject(post('/api/library/delete', { paths: [outside] }))).statusCode, 403)
  await access(outside)
})

test('delete refuses invalid input', async () => {
  const app = await routeApp(libraryRoutes)
  assert.match(badRequest(await app.inject(post('/api/library/delete', { paths: [] }))), /paths must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject(post('/api/library/delete', {}))), /paths/)
})

test('recompute-health after "a folder image counts as front cover" is turned on reads folders not looked at yet', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const dir = join(env.library, 'Folder Cover', 'Album')
  const file = await flacFile(join(dir, '01.flac'), { album: 'Album' })
  await writeFile(join(dir, 'folder.jpg'), 'x')
  const db = getDb()
  // As rows from before the column existed
  db.prepare('UPDATE tracks SET has_folder_cover = NULL WHERE path = ?').run(file)
  const config = await readConfig()
  await writeConfig({ ...config, folderImageCountsAsCover: true })
  try {
    const app = await routeApp(libraryRoutes)
    await app.inject(post('/api/library/recompute-health'))
    assert.equal(getTrackByPath(db, file)!.has_folder_cover, 1)
    const issues = (await app.inject(post('/api/library/health-issues', { paths: [file] }))).json()
    assert.equal(issues.issues.find((i: { key: string }) => i.key === 'cover_art'), undefined)
  } finally {
    await writeConfig(config)
  }
})

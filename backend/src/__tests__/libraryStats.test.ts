// Track aggregates for the Dashboard and the unhealthy album lists, in SQL.
// The Dashboard used to compute these in the browser from every track; the
// oracle below is that code, so the SQL must give the same answers.
import { healthPolicy } from '../pipeline/health.js'
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { upsertTrack, queryTracks, getLibraryStats, getUnhealthyAlbums, getUnhealthyAlbumTracks, getTrackAlbums, type LibraryStats } from '../db.js'
import { computeHealth, trackHealth } from '../pipeline/health.js'

type Db = ReturnType<typeof makeTestDb>
type Track = Parameters<typeof upsertTrack>[1]
type ApiRow = Record<string, any>

function track(n: number, fields: Partial<Track> = {}, tags: Record<string, unknown> = {}): Track {
  return {
    path: `/music/${String(n).padStart(4, '0')}.flac`, format: 'flac', file_size: 1000, file_mtime: 1, file_birthtime: 1,
    title: null, artist: null, albumartist: null, album: null, tracknumber: null, discnumber: null,
    date: null, genre: null, duration: null, health_score: null, has_cover_art: null,
    tags_json: JSON.stringify(tags), ...fields,
  }
}

// --- The Dashboard's former in-browser computation (DashboardView.jsx, dashboardHealth.js) ---
function parseSecs(dur: string) {
  if (!dur) return 0
  const [m, s] = dur.split(':').map(Number)
  return m * 60 + (s || 0)
}
const avgHealth = (tracks: ApiRow[]) => {
  const checked = tracks.filter(t => t.health !== null && t.health !== undefined)
  return checked.length > 0 ? Math.floor(checked.reduce((s, t) => s + t.health, 0) / checked.length) : null
}
function oracle(tracks: ApiRow[]): Omit<LibraryStats, 'libraryPath'> {
  const artists = new Set(tracks.map(t => t.albumartist || t.artist).filter(Boolean))
  const albums = new Set(tracks.map(t => `${t.albumartist || t.artist}__${t.album}`).filter(k => k !== '__'))
  const totalSecs = tracks.reduce((a, t) => a + parseSecs(t.dur), 0)
  const totalBytes = tracks.reduce((a, t) => a + (t.file_size || 0), 0)
  const byFmt: Record<string, { count: number; secs: number; bytes: number }> = {}
  tracks.forEach(t => { byFmt[t.fmt] = (byFmt[t.fmt] || { count: 0, secs: 0, bytes: 0 }); byFmt[t.fmt].count++; byFmt[t.fmt].secs += parseSecs(t.dur); byFmt[t.fmt].bytes += (t.file_size || 0) })
  const formats = Object.keys(byFmt).sort((a, b) => byFmt[b].count - byFmt[a].count).map(fmt => ({ fmt, ...byFmt[fmt] }))
  const aMap: Record<string, { secs: number; count: number; path: string }> = {}
  tracks.forEach(t => {
    const a = t.albumartist || t.artist; if (!a) return
    aMap[a] = aMap[a] || { secs: 0, count: 0, path: t.path }
    aMap[a].secs += parseSecs(t.dur); aMap[a].count++
  })
  const topArtists = Object.entries(aMap).sort((a, b) => b[1].secs - a[1].secs).slice(0, 10).map(([name, a]) => ({ name, ...a }))
  const gMap: Record<string, number> = {}
  tracks.forEach(t => { if (t.genre) gMap[t.genre] = (gMap[t.genre] || 0) + 1 })
  const topGenres = Object.entries(gMap).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([genre, count]) => ({ genre, count }))
  const dMap: Record<number, number> = {}
  tracks.forEach(t => { const yr = parseInt(t.date); if (yr > 1900) { const d = Math.floor(yr / 10) * 10; dMap[d] = (dMap[d] || 0) + 1 } })
  const decades = Object.entries(dMap).map(([decade, count]) => ({ decade: Number(decade), count }))
  const albumMap: Record<string, ApiRow> = {}
  tracks.forEach(t => {
    const key = `${t.albumartist || t.artist}__${t.album}`
    const seen = t.first_seen || 0
    if (!albumMap[key] || seen < albumMap[key]._seen) albumMap[key] = { ...t, _seen: seen }
  })
  const recentAlbums = Object.values(albumMap)
    .sort((a, b) => (b._seen || 0) - (a._seen || 0))
    .slice(0, 6)
    .map(t => ({ path: t.path, albumartist: t.albumartist || t.artist, album: t.album, date: t.date, first_seen: t.first_seen }))
  const seen = new Set()
  const artPaths: string[] = []
  for (const tr of tracks) {
    if (tr.fmt !== 'FLAC' && tr.fmt !== 'MP3') continue
    const key = `${tr.albumartist || tr.artist}__${tr.album}`
    if (seen.has(key)) continue
    seen.add(key)
    artPaths.push(tr.path)
    if (artPaths.length >= 10) break
  }
  const albumHealthMap: Record<string, { albumartist: string; album: string; path: string; tracks: ApiRow[] }> = {}
  tracks.forEach(t => {
    const key = `${t.albumartist || t.artist}__${t.album}`
    if (!albumHealthMap[key]) albumHealthMap[key] = { albumartist: t.albumartist || t.artist, album: t.album, path: t.path, tracks: [] }
    albumHealthMap[key].tracks.push(t)
  })
  const unhealthy = Object.values(albumHealthMap)
    .map(({ tracks: albumTracks, ...a }) => ({ ...a, avgHealth: avgHealth(albumTracks) as number }))
    .filter(a => a.avgHealth !== null && a.avgHealth < 100)
    .sort((a, b) => a.avgHealth - b.avgHealth)
  return {
    tracks: tracks.length, artists: artists.size, albums: albums.size, totalSecs, totalBytes,
    formats, topArtists, topGenres, decades, recentAlbums, artPaths,
    unhealthyAlbumCount: unhealthy.length,
    unhealthyAlbums: unhealthy.slice(0, 10).map(a => ({
      ...a,
      paths: tracks.filter(t => (t.albumartist || t.artist) === a.albumartist && t.album === a.album).map(t => t.path),
    })),
  }
}

/** A library with the awkward cases: blanks, missing values, ties, odd durations and dates. */
function seedMixed(db: Db, size = 400, blanks = true) {
  let seed = 11
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]
  const artists = [null, ...(blanks ? [''] : []), 'Björk', 'Blur', 'blur', 'Sigur Rós', 'Air', 'Zed', 'Air;Moon', 'Ünder', 'Ab', 'Cd', 'Ef', 'Gh']
  const albums = [null, ...(blanks ? [''] : []), 'One', 'Two', 'Three', 'Four', 'Five']
  const durations = [null, '', '3:07', '10:00', '0:59', '1:02:03', '4', '7:5', '12:34']
  const dates = [null, '', '1975', '1988-03-02', '2001', '2014-11', '1899', '1900', ' 1999', '2020-01-01', 'unknown']
  const genres = [null, '', 'Rock', 'Jazz', 'Electronic', 'Ambient', 'Post-Rock', 'Folk', 'rock']
  for (let n = 1; n <= size; n++) {
    upsertTrack(db, track(n, {
      format: pick(['flac', 'mp3', 'm4a', 'ogg', 'FLAC']),
      albumartist: pick(artists), artist: pick(artists), album: pick(albums),
      tracknumber: pick([null, '1', '2/9', '3', '10']),
      duration: pick(durations), date: pick(dates), genre: pick(genres),
      file_size: pick([null, 0, 1000, 123_456_789]),
      file_birthtime: pick([null, 0, 100, 200, 200, 300]),
      first_seen: pick([null, 100, 200, 200, 300, 400]),
      health_score: pick([null, 100, 100, 99, 50, 0, 75]),
    }))
  }
}

// The random track numbers ("2/9") would flag missing tracks; these tests are about the track scores
const P = healthPolicy({ healthChecks: { album: { missing_tracks: { enabled: false }, surplus_tracks: { enabled: false } } } })

describe('getLibraryStats', () => {
  let db: Db
  beforeEach(() => { db = makeTestDb() })

  test('gives what the Dashboard computed from every track', () => {
    seedMixed(db)
    const tracks = queryTracks(db, {}).rows as ApiRow[]
    const { libraryPath, ...stats } = getLibraryStats(db, '/lib', P)
    assert.equal(libraryPath, '/lib')
    assert.deepEqual(stats, oracle(tracks))
  })

  test('matches on many small libraries', () => {
    for (let size = 1; size <= 40; size += 3) {
      db = makeTestDb()
      seedMixed(db, size)
      const { libraryPath: _, ...stats } = getLibraryStats(db, '', P)
      assert.deepEqual(stats, oracle(queryTracks(db, {}).rows as ApiRow[]), `size ${size}`)
    }
  })

  test('an empty library has no tracks', () => {
    const stats = getLibraryStats(db, '', P)
    assert.equal(stats.tracks, 0)
    assert.deepEqual(stats.unhealthyAlbums, [])
  })

  test('lists the ten worst albums but counts all of them', () => {
    for (let i = 0; i < 12; i++) upsertTrack(db, track(i, { albumartist: 'Artist', album: `Album ${i}`, health_score: 50 + i }))
    upsertTrack(db, track(99, { albumartist: 'Artist', album: 'Healthy', health_score: 100 }))
    const stats = getLibraryStats(db, '', P)
    assert.equal(stats.unhealthyAlbumCount, 12)
    assert.equal(stats.unhealthyAlbums.length, 10)
    assert.equal(stats.unhealthyAlbums[0].album, 'Album 0', 'worst first')
  })
})

describe('getUnhealthyAlbumTracks', () => {
  let db: Db
  beforeEach(() => { db = makeTestDb() })

  test('the tracks of every album below full health, in library order', () => {
    upsertTrack(db, track(1, { albumartist: 'B', album: 'X', tracknumber: '2', health_score: 100 }))
    upsertTrack(db, track(2, { albumartist: 'B', album: 'X', tracknumber: '1', health_score: 80 }))
    upsertTrack(db, track(3, { albumartist: 'A', album: 'Y', health_score: 100 }))
    upsertTrack(db, track(4, { artist: 'C', album: null, health_score: 10 }))
    upsertTrack(db, track(5, { albumartist: '', artist: 'D', album: 'Z', health_score: 10 }))
    // Grouped as the unhealthy album list groups them: a blank album artist is kept
    assert.deepEqual(getUnhealthyAlbumTracks(db, P), [
      { path: '/music/0005.flac', albumartist: '', album: 'Z' },
      { path: '/music/0002.flac', albumartist: 'B', album: 'X' },
      { path: '/music/0001.flac', albumartist: 'B', album: 'X' },
      { path: '/music/0004.flac', albumartist: 'C', album: 'Unknown Album' },
    ])
  })

  // The scanner stores a missing artist or album as NULL, never ''
  test('covers the tracks the Dashboard\'s "Fix all" covered', () => {
    seedMixed(db, 400, false)
    const tracks = queryTracks(db, {}).rows as ApiRow[]
    const byAlbum = new Map<string, ApiRow[]>()
    for (const t of tracks) {
      const key = `${t.albumartist || t.artist}\u0000${t.album}`
      byAlbum.set(key, [...(byAlbum.get(key) ?? []), t])
    }
    const keys = new Set([...byAlbum].filter(([, ts]) => { const h = avgHealth(ts); return h !== null && h < 100 }).map(([k]) => k))
    const expected = tracks.filter(t => keys.has(`${t.albumartist || t.artist}\u0000${t.album}`)).map(t => t.path)
    const got = getUnhealthyAlbumTracks(db, P).map(t => t.path)
    assert.ok(expected.length > 0 && expected.length < tracks.length)
    assert.deepEqual([...got].sort(), [...expected].sort())
  })
})

describe('album health', () => {
  // Every album list derives from the stored track scores: an album is below
  // full health exactly when one of its tracks is missing a mandatory tag.
  test('the unhealthy album list, the Dashboard and its "Fix all" pick the same albums', () => {
    const db = makeTestDb()
    const ts = { title: 'mandatory', date: 'mandatory', cover_art: 'mandatory', rg_track_gain: 'mandatory', genre: 'optional' } as const
    let seed = 7
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]
    const unhealthy = new Set<string>()
    for (let n = 1; n <= 300; n++) {
      const albumartist = pick(['A', 'B', 'C', 'D']), album = pick(['One', 'Two', 'Three'])
      // "Three" is always complete, so some albums are at full health
      const complete = album === 'Three'
      const tags = complete ? { title: 'T', DATE: '2001', replaygain_track_gain: '0 dB' } : Object.fromEntries(Object.entries({
        title: pick(['T', '', undefined]), DATE: pick(['2001', undefined, undefined]), date: pick(['1999', '']),
        replaygain_track_gain: pick(['-7 dB', '-7 dB', undefined]),
      }).filter(([, v]) => v !== undefined))
      const art = complete ? 1 : pick([0, 1, 1, 1])
      const tagsJson = JSON.stringify(tags)
      // Some tracks not scored yet
      const health = n % 17 === 0 ? null : computeHealth(tagsJson, art === 1, ts)
      if (health !== null && trackHealth(tags, art === 1, ts).missing.length) unhealthy.add(`${albumartist}\u0000${album}`)
      upsertTrack(db, track(n, { albumartist, album, tags_json: tagsJson, has_cover_art: art, health_score: health }))
    }
    // Album "Three" by E is complete but its album gain differs: it has issues too
    for (const [n, gain] of [[301, '-7 dB'], [302, '-6 dB']] as const) {
      const tags = { title: 'T', DATE: '2001', replaygain_track_gain: '0 dB', replaygain_album_gain: gain }
      upsertTrack(db, track(n, { albumartist: 'E', album: 'Three', tags_json: JSON.stringify(tags), has_cover_art: 1, health_score: computeHealth(JSON.stringify(tags), true, ts) }))
    }
    unhealthy.add('E\u0000Three')
    const P = healthPolicy({ tagSettings: ts })
    const key = (a: { albumartist: string; album: string }) => `${a.albumartist}\u0000${a.album}`
    assert.ok(unhealthy.size > 1 && unhealthy.size < 13)
    assert.deepEqual(new Set(getUnhealthyAlbums(db, P).map(key)), unhealthy)
    const stats = getLibraryStats(db, '', P)
    assert.equal(stats.unhealthyAlbumCount, unhealthy.size)
    assert.deepEqual(new Set(getUnhealthyAlbumTracks(db, P).map(key)), unhealthy)
  })
})

describe('getTrackAlbums', () => {
  test('the album and release of each path asked for', () => {
    const db = makeTestDb()
    upsertTrack(db, track(1, { albumartist: 'A', artist: 'a', album: 'X' }, { musicbrainz_releaseid: 'r1' }))
    upsertTrack(db, track(2, { artist: 'B', album: null }))
    upsertTrack(db, track(3, { albumartist: 'C', album: 'Z' }))
    assert.deepEqual(getTrackAlbums(db, ['/music/0002.flac', '/music/0001.flac', '/music/nope.flac']), [
      { path: '/music/0002.flac', albumartist: '', artist: 'B', album: '' },
      { path: '/music/0001.flac', albumartist: 'A', artist: 'a', album: 'X', musicbrainz_releaseid: 'r1' },
    ])
  })
})

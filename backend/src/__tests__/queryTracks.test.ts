// queryTracks: the library grid's filtering, sorting and paging, in SQL.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { makeTestDb } from './helpers.js'
import { healthPolicy, type HealthPolicy } from '../pipeline/health.js'
import { upsertTrack, getAllTracks, trackToApiRow, queryTracks, libraryValues, getHealthSummary, foldText, getDb, dbPath, type TrackQuery, type TrackCondition } from '../db.js'

type Db = ReturnType<typeof makeTestDb>
type Track = Parameters<typeof upsertTrack>[1]

function track(n: number, fields: Partial<Track> = {}, tags: Record<string, unknown> = {}): Track {
  return {
    path: `/music/${n}.flac`, format: 'flac', file_size: 1000, file_mtime: 1, file_birthtime: 1,
    title: null, artist: null, albumartist: null, album: null, tracknumber: null, discnumber: null,
    date: null, genre: null, duration: null, health_score: null, has_cover_art: null,
    tags_json: JSON.stringify(tags), ...fields,
  }
}

const ids = (r: { rows: Record<string, unknown>[] }) => r.rows.map(x => x.id)

describe('queryTracks', () => {
  let db: Db
  beforeEach(() => { db = makeTestDb() })

  test('no query returns every track in library order, with the total', () => {
    upsertTrack(db, track(1, { albumartist: 'B', album: 'Y', tracknumber: '1' }))
    upsertTrack(db, track(2, { albumartist: 'A', album: 'X', tracknumber: '2' }))
    upsertTrack(db, track(3, { albumartist: 'A', album: 'X', tracknumber: '1' }))
    const r = queryTracks(db, {})
    assert.equal(r.total, 3)
    assert.deepEqual(ids(r), [3, 2, 1])
    assert.deepEqual(r.rows[0], trackToApiRow(getAllTracks(db)[0]))
  })

  test('filters ignore case and accents, both ways', () => {
    upsertTrack(db, track(1, { albumartist: 'Sigur Rós' }))
    upsertTrack(db, track(2, { albumartist: 'Motorhead' }))
    upsertTrack(db, track(3, { albumartist: 'Blur' }))
    assert.deepEqual(ids(queryTracks(db, { filters: { albumartist: 'ROS' } })), [1])
    assert.deepEqual(ids(queryTracks(db, { filters: { albumartist: 'motörhead' } })), [2])
    assert.equal(queryTracks(db, { filters: { albumartist: '  ' } }).total, 3)
  })

  test('filters match literally, with no special characters', () => {
    upsertTrack(db, track(1, { artist: 'Crosby, Stills, Nash & Young' }))
    upsertTrack(db, track(2, { artist: '!!!' }))
    upsertTrack(db, track(3, { artist: 'a > b%_' }))
    assert.deepEqual(ids(queryTracks(db, { filters: { artist: 'Crosby, Stills' } })), [1])
    assert.deepEqual(ids(queryTracks(db, { filters: { artist: '!!!' } })), [2])
    assert.deepEqual(ids(queryTracks(db, { filters: { artist: '%' } })), [3])
    assert.deepEqual(ids(queryTracks(db, { filters: { artist: '_' } })), [3])
    assert.equal(queryTracks(db, { filters: { artist: 'hard*' } }).total, 0)
  })

  test('tags are filtered under their logical key, lists as shown', () => {
    upsertTrack(db, track(1, {}, { replaygain_track_gain: '-7.23 dB', performer: ['Anna', 'Bö'], 'name:tenc': 'LAME' }))
    upsertTrack(db, track(2, {}, { rg_track_gain: '+1.00 dB', COMPOSER: 'Bach' }))
    assert.deepEqual(ids(queryTracks(db, { filters: { rg_track_gain: '-7' } })), [1])
    assert.deepEqual(ids(queryTracks(db, { filters: { replaygain_track_gain: 'db' } })), [])
    assert.deepEqual(ids(queryTracks(db, { filters: { performer: 'anna, bo' } })), [1])
    assert.deepEqual(ids(queryTracks(db, { filters: { 'name:tenc': 'lame' } })), [1])
    assert.deepEqual(ids(queryTracks(db, { filters: { composer: 'bach' } })), [2])
    assert.deepEqual(ids(queryTracks(db, { filters: { COMPOSER: 'bach' } })), [])
  })

  test('emptyOnly keeps blank values; exact matches the whole value, case-sensitively', () => {
    upsertTrack(db, track(1, { album: 'Elgin Avenue Breakdown', genre: 'Rock' }))
    upsertTrack(db, track(2, { album: 'Elgin Avenue Breakdown Revisited', genre: '  ' }))
    upsertTrack(db, track(3, { album: 'elgin avenue breakdown' }))
    assert.deepEqual(ids(queryTracks(db, { emptyOnly: ['genre'] })), [3, 2])
    assert.deepEqual(ids(queryTracks(db, { exact: { album: 'Elgin Avenue Breakdown' } })), [1])
  })

  test('numeric keys sort by number; durations by seconds', () => {
    upsertTrack(db, track(1, { duration: '10:00', health_score: 100 }))
    upsertTrack(db, track(2, { duration: '3:00', health_score: 50 }))
    upsertTrack(db, track(3, { duration: '2:59' }))
    assert.deepEqual(ids(queryTracks(db, { sortKey: 'dur' })), [3, 2, 1])
    assert.deepEqual(ids(queryTracks(db, { sortKey: 'dur', sortDir: 'desc' })), [1, 2, 3])
    // No health is blank, which sorts first
    assert.deepEqual(ids(queryTracks(db, { sortKey: 'health' })), [3, 2, 1])
  })

  test('conditions: contains and starts with fold case and accents; is and is not match the whole value', () => {
    upsertTrack(db, track(1, { albumartist: 'Dov Arkady' }))
    upsertTrack(db, track(2, { albumartist: 'Dov Arkdy' }))
    upsertTrack(db, track(3, { albumartist: 'dov arkady' }))
    upsertTrack(db, track(4, { albumartist: 'Sigur Rós' }))
    upsertTrack(db, track(5))
    const q = (op: string, value?: string) => ids(queryTracks(db, { conditions: [{ key: 'albumartist', op, value } as TrackCondition] })).sort()
    assert.deepEqual(q('contains', 'ARK'), [1, 2, 3])
    assert.deepEqual(q('startsWith', 'sigur ro'), [4])
    assert.deepEqual(q('startsWith', 'ark'), [])
    assert.deepEqual(q('is', 'Dov Arkady'), [1])
    assert.deepEqual(q('isNot', 'Dov Arkady'), [2, 3, 4, 5])
    assert.deepEqual(q('empty'), [5])
    assert.deepEqual(q('notEmpty'), [1, 2, 3, 4])
    // A blank needle matches everything, as filters do
    assert.deepEqual(q('contains', ' '), [1, 2, 3, 4, 5])
  })

  test('conditions on tags read the logical key; several conditions must all match', () => {
    upsertTrack(db, track(1, { genre: 'Folk' }, { replaygain_album_gain: '-7.00 dB' }))
    upsertTrack(db, track(2, { genre: 'Folk' }, { rg_album_gain: '-6.00 dB' }))
    upsertTrack(db, track(3, { genre: 'Rock' }))
    const r = queryTracks(db, { conditions: [
      { key: 'genre', op: 'is', value: 'Folk' },
      { key: 'rg_album_gain', op: 'startsWith', value: '-7' },
    ] })
    assert.deepEqual(ids(r), [1])
    assert.deepEqual(ids(queryTracks(db, { conditions: [{ key: 'rg_album_gain', op: 'empty' }] })), [3])
  })

  test('differs within album keeps every track of a folder whose tracks disagree on the tag', () => {
    upsertTrack(db, track(1, { path: '/m/Dov/Salt/1.flac', albumartist: 'Dov Arkady', tracknumber: '1' }))
    upsertTrack(db, track(2, { path: '/m/Dov/Salt/2.flac', albumartist: 'Dov Arkdy', tracknumber: '2' }))
    upsertTrack(db, track(3, { path: '/m/Dov/Other/1.flac', albumartist: 'Dov Arkady', tracknumber: '1' }))
    upsertTrack(db, track(4, { path: '/m/Dov/Other/2.flac', albumartist: 'Dov Arkady', tracknumber: '2' }))
    upsertTrack(db, track(5, { path: '/m/Mira/Glass/1.flac', albumartist: 'Mira', tracknumber: '1' }))
    upsertTrack(db, track(6, { path: '/m/Mira/Glass/2.flac', tracknumber: '2' }))
    const differs = (key: string) => ids(queryTracks(db, { conditions: [{ key, op: 'differs' }] })).sort()
    assert.deepEqual(differs('albumartist'), [1, 2, 5, 6])
    assert.deepEqual(differs('genre'), [])
  })

  test('the unhealthy condition keeps the tracks Health counts as not passing', () => {
    upsertTrack(db, track(1, { health_score: 100 }))
    upsertTrack(db, track(2, { health_score: 80 }))
    upsertTrack(db, track(3, { health_score: null }))
    // Full track health, but the album's gain differs: Health's album check fails
    const gain = (n: number, g: string) => track(n, { health_score: 100, albumartist: 'A', album: 'G' }, { replaygain_album_gain: g })
    upsertTrack(db, gain(4, '-7 dB'))
    upsertTrack(db, gain(5, '-6 dB'))
    const unhealthy = (policy?: HealthPolicy) => ids(queryTracks(db, { conditions: [{ key: '', op: 'unhealthy' }], policy })).sort()
    assert.deepEqual(unhealthy(healthPolicy({})), [2, 4, 5])
    assert.deepEqual(unhealthy(healthPolicy({ healthChecks: { album: { album_gain_differs: { enabled: false } } } })), [2])
    // The same tracks as getHealthSummary's checked minus passing
    const s = getHealthSummary(db, healthPolicy({}))
    assert.equal(s.checked - s.passing, 3)
  })

  test('search matches any tag value, the path or the format, ignoring case and accents', () => {
    upsertTrack(db, track(1, { title: 'Glass Harbour' }))
    upsertTrack(db, track(2, {}, { composer: 'Sigur Rós', mood: ['calm', 'Salty'] }))
    upsertTrack(db, track(3, { path: '/music/Saltwater/3.flac' }))
    upsertTrack(db, track(4, { album: 'Other' }, { composer: 'nobody' }))
    assert.deepEqual(ids(queryTracks(db, { search: 'HARBOUR' })), [1])
    assert.deepEqual(ids(queryTracks(db, { search: 'ros' })), [2])
    assert.deepEqual(ids(queryTracks(db, { search: 'salt' })).sort(), [2, 3])
    // Tag names are not values
    assert.deepEqual(ids(queryTracks(db, { search: 'composer' })), [])
    assert.equal(queryTracks(db, { search: '  ' }).total, 4)
  })

  test('libraryValues counts each value of a tag, most used first, filtered by text', () => {
    for (let n = 1; n <= 3; n++) upsertTrack(db, track(n, { albumartist: 'Dov Arkady' }))
    upsertTrack(db, track(4, { albumartist: 'Dov Arkdy' }))
    upsertTrack(db, track(5, { albumartist: 'Mira Solenne' }))
    upsertTrack(db, track(6))
    upsertTrack(db, track(7, {}, { rg_album_gain: '-7.00 dB' }))
    assert.deepEqual(libraryValues(db, { key: 'albumartist', q: 'ark' }), [
      { value: 'Dov Arkady', count: 3 }, { value: 'Dov Arkdy', count: 1 },
    ])
    assert.deepEqual(libraryValues(db, { key: 'albumartist', limit: 1 }), [{ value: 'Dov Arkady', count: 3 }])
    assert.deepEqual(libraryValues(db, { key: 'replaygain_album_gain' }), [])
    assert.deepEqual(libraryValues(db, { key: 'rg_album_gain' }), [{ value: '-7.00 dB', count: 1 }])
    assert.deepEqual(libraryValues(db, { key: 'rg_album_gain', q: '7.0' }), [{ value: '-7.00 dB', count: 1 }])
  })

  test('pages are slices of the sorted matches; ties keep id order', () => {
    for (const n of [5, 3, 9, 1, 7]) upsertTrack(db, track(n, { album: 'Same' }))
    const page = (offset: number) => queryTracks(db, { sortKey: 'album', limit: 2, offset })
    assert.deepEqual([...ids(page(0)), ...ids(page(2)), ...ids(page(4))], [1, 2, 3, 4, 5])
    assert.equal(page(4).total, 5)
    assert.deepEqual(ids(queryTracks(db, { limit: 0 })), [])
    assert.deepEqual(ids(queryTracks(db, { limit: 2, offset: 10 })), [])
  })
})

test('a database from before grid_text and grid_fold gets them when opened', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gt-query-'))
  process.env.GT_DATA_DIR = dir
  try {
    const old = new Database(dbPath())
    old.exec(`CREATE TABLE tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL, format TEXT NOT NULL,
      file_size INTEGER, file_mtime INTEGER, title TEXT, artist TEXT, albumartist TEXT, album TEXT,
      tracknumber TEXT, discnumber TEXT, date TEXT, genre TEXT, duration TEXT,
      tags_json TEXT NOT NULL DEFAULT '{}', scanned_at INTEGER DEFAULT (unixepoch()))`)
    old.prepare('INSERT INTO tracks (path, format, albumartist, tags_json) VALUES (?, ?, ?, ?)')
      .run('/m/1.flac', 'flac', 'Sigur Rós', JSON.stringify({ replaygain_track_gain: '-7.23 dB' }))
    old.close()
    const db = getDb()
    assert.deepEqual(ids(queryTracks(db, { filters: { albumartist: 'ros', rg_track_gain: '-7.23' } })), [1])
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- Property test: queryTracks against the JavaScript path it replaces ---

// The former trackQuery.ts, run over every trackToApiRow row. Its filter
// lower-cased only; it now also folds accents, as Library search does.
function reference(rows: Record<string, unknown>[], query: TrackQuery) {
  const NUMERIC = new Set(['tracknumber', 'discnumber', 'bpm', 'health', 'dur', 'date'])
  const toText = (v: unknown) => v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v)
  const leadingNumber = (v: unknown) => { const m = toText(v).match(/-?\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : NaN }
  const durationSeconds = (v: unknown) => {
    const parts = toText(v).trim().split(':')
    if (parts.length < 2 || parts.length > 3 || !parts.every(p => /^\d+$/.test(p))) return NaN
    const n = parts.map(Number)
    return n.length === 2 ? n[0] * 60 + n[1] : n[0] * 3600 + n[1] * 60 + n[2]
  }
  const matches = (v: unknown, expr: string) => {
    const needle = foldText(expr).trim()
    return !needle || foldText(toText(v)).includes(needle)
  }
  const compareValues = (a: unknown, b: unknown, key: string) => {
    if (NUMERIC.has(key)) {
      if (key === 'dur') {
        const da = durationSeconds(a), db = durationSeconds(b)
        if (!Number.isNaN(da) && !Number.isNaN(db)) return da - db
      }
      const na = leadingNumber(a), nb = leadingNumber(b)
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
    }
    return toText(a).localeCompare(toText(b))
  }
  const folder = (row: Record<string, unknown>) => String(row.path).slice(0, String(row.path).lastIndexOf('/') + 1)
  const differing = (key: string) => {
    const values = new Map<string, Set<string>>()
    for (const row of rows) values.set(folder(row), (values.get(folder(row)) ?? new Set()).add(toText(row[key])))
    return (row: Record<string, unknown>) => values.get(folder(row))!.size > 1
  }
  const condition = (c: TrackCondition) => {
    const value = c.value ?? ''
    const needle = foldText(value).trim()
    switch (c.op) {
      case 'contains': return (row: Record<string, unknown>) => matches(row[c.key], value)
      case 'startsWith': return (row: Record<string, unknown>) => foldText(toText(row[c.key])).startsWith(needle)
      case 'is': return (row: Record<string, unknown>) => toText(row[c.key]) === value
      case 'isNot': return (row: Record<string, unknown>) => toText(row[c.key]) !== value
      case 'empty': return (row: Record<string, unknown>) => toText(row[c.key]).trim() === ''
      case 'notEmpty': return (row: Record<string, unknown>) => toText(row[c.key]).trim() !== ''
      case 'differs': return differing(c.key)
      case 'unhealthy': return (row: Record<string, unknown>) => row.health !== null && Number(row.health) < 100
    }
  }
  const conditions = (query.conditions ?? []).map(condition)
  let out = rows.filter(row =>
    conditions.every(keep => keep(row)) &&
    Object.entries(query.filters ?? {}).every(([k, e]) => matches(row[k], e)) &&
    Object.entries(query.exact ?? {}).every(([k, w]) => toText(row[k]) === w) &&
    (query.emptyOnly ?? []).every(k => toText(row[k]).trim() === ''))
  const key = query.sortKey
  if (key) {
    const dir = query.sortDir === 'desc' ? -1 : 1
    out = [...out].sort((a, b) => dir * compareValues(a[key], b[key], key) || Number(a.id ?? 0) - Number(b.id ?? 0))
  }
  const total = out.length
  if (query.limit === null || query.limit === undefined) return { rows: out, total }
  const offset = Math.max(0, query.offset ?? 0)
  return { rows: out.slice(offset, offset + Math.max(0, query.limit)), total }
}

// Small pools, so filters and sorts hit ties, blanks, accents and odd values
const TEXT = ['', ' ', ' ', 'Sigur Rós', 'sigur ros', 'SIGUR RÓS', 'Motörhead', 'Björk', 'Björk', 'Ærosmith', 'Straße',
  'İstanbul', 'Crosby, Stills & Nash', 'a%b_c', '!!!', 'The The', 'the the', 'Éclair', 'eclair', 'Zoë', '東京', 'abc', 'ABC', '10', '2']
const NUMBERS = ['', '1', '2', '10', '3/11', '03', '-7.23 dB', '+1.5 dB', '1999', '1999-05-01', '2001', 'x5', 'abc', '-', ' 7', '0']
const DURATIONS = ['', '3:07', '10:00', '2:59', '1:02:03', '0:5', 'bad', '3:07:00', '61', ':30']
const TAG_KEYS = ['composer', 'COMPOSER', 'bpm', 'replaygain_track_gain', 'rg_track_gain', 'REPLAYGAIN_TRACK_GAIN', 'musicbrainz_trackid',
  'musicbrainz_recordingid', 'name:tenc', 'performer', 'label', 'title', 'Genre', 'key', 'initialkey', 'with.dot', 'q"uote', '$dollar', 'comment']
const QUERY_KEYS = ['title', 'artist', 'albumartist', 'album', 'tracknumber', 'discnumber', 'date', 'genre', 'dur', 'fmt', 'path', 'health',
  'file_size', 'file_birthtime', 'id', 'composer', 'COMPOSER', 'bpm', 'rg_track_gain', 'replaygain_track_gain', 'musicbrainz_recordingid',
  'musicbrainz_trackid', 'name:tenc', 'performer', 'label', 'key', 'initialkey', 'with.dot', 'q"uote', '$dollar', 'comment', 'missing']
const NEEDLES = ['', ' ', 'ros', 'RÓS', 'o', 'ö', 'e', 'é', '1', '10', '/', '%', '_', ',', 'the', 'db', '-', ':', 'flac', 'straße', 'ss', 'i̇', '東']

function seeded(seed: number) {
  let s = seed
  const rand = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]
  return { rand, pick }
}

function randomLibrary(db: Db, seed: number, size: number): void {
  const { rand, pick } = seeded(seed)
  const maybe = (xs: string[]) => rand() < 0.15 ? null : pick(xs)
  for (let n = 1; n <= size; n++) {
    const tags: Record<string, unknown> = {}
    const count = Math.floor(rand() * 7)
    for (let i = 0; i < count; i++) {
      const r = rand()
      tags[pick(TAG_KEYS)] = r < 0.15 ? [pick(TEXT), pick(TEXT)] : r < 0.2 ? Number(pick(['1', '2.5', '10'])) : r < 0.25 ? null : pick(rand() < 0.5 ? TEXT : NUMBERS)
    }
    upsertTrack(db, track(n, {
      path: `/music/${pick(TEXT)}/${n}.${pick(['flac', 'mp3', 'm4a'])}`,
      format: pick(['flac', 'mp3', 'm4a', 'ogg']),
      file_size: rand() < 0.1 ? null : Math.floor(rand() * 5000),
      file_birthtime: rand() < 0.2 ? null : Math.floor(rand() * 100),
      title: maybe(TEXT), artist: maybe(TEXT), albumartist: maybe(TEXT), album: maybe(TEXT),
      tracknumber: maybe(NUMBERS), discnumber: maybe(NUMBERS), date: maybe(NUMBERS), genre: maybe(TEXT),
      duration: maybe(DURATIONS), health_score: rand() < 0.3 ? null : Math.floor(rand() * 101),
    }, tags))
  }
}

function randomQuery(pick: <T>(xs: readonly T[]) => T, rand: () => number): TrackQuery {
  const q: TrackQuery = {}
  const n = Math.floor(rand() * 3)
  if (n) q.filters = Object.fromEntries(Array.from({ length: n }, () => [pick(QUERY_KEYS), pick(NEEDLES)]))
  const c = Math.floor(rand() * 3)
  if (c) {
    q.conditions = Array.from({ length: c }, () => {
      const op = pick(['contains', 'is', 'isNot', 'startsWith', 'empty', 'notEmpty', 'differs', 'unhealthy'] as const)
      return { key: pick(QUERY_KEYS), op, value: op === 'is' || op === 'isNot' ? pick([...TEXT, ...NUMBERS]) : pick(NEEDLES) }
    })
  }
  if (rand() < 0.15) q.exact = { [pick(QUERY_KEYS)]: pick([...TEXT, ...NUMBERS]) }
  if (rand() < 0.2) q.emptyOnly = [pick(QUERY_KEYS)]
  if (rand() < 0.85) { q.sortKey = pick(QUERY_KEYS); q.sortDir = pick(['asc', 'desc'] as const) }
  if (rand() < 0.8) { q.limit = pick([0, 1, 7, 25, 100]); q.offset = pick([0, 0, 3, 25, 150, 400]) }
  return q
}

test('queryTracks returns what the JavaScript path returned, for random libraries and queries', () => {
  let checked = 0
  for (const seed of [1, 2, 3, 4]) {
    const db = makeTestDb()
    randomLibrary(db, seed, 300)
    const all = getAllTracks(db).map(trackToApiRow)
    const { pick, rand } = seeded(seed * 7919)
    for (let i = 0; i < 400; i++) {
      const q = randomQuery(pick, rand)
      const want = reference(all, q)
      const got = queryTracks(db, q)
      assert.deepEqual(got, want, `seed ${seed}, query ${JSON.stringify(q)}`)
      checked += want.total
    }
  }
  // The queries matched tracks, not only empty results
  assert.ok(checked > 10_000, `only ${checked} matches checked`)
})

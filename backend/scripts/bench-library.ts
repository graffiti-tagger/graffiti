// Times GET /api/library/tracks and GET /api/library/tree on a synthetic
// library, and what the Dashboard, the unhealthy album list and batch refetch
// load. Not part of the test suite or CI.
//
//   cd backend && npx tsx scripts/bench-library.ts [tracks=40000] [runs=5]
//
// The database and config go in a temp folder that is deleted afterwards.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TRACKS = Number(process.argv[2] ?? 40_000)
const RUNS = Number(process.argv[3] ?? 5)

const dir = await mkdtemp(join(tmpdir(), 'gt-bench-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir

const { getDb, upsertTrack } = await import('../src/db.js')
const { readConfig, writeConfig } = await import('../src/config.js')
const { createApp } = await import('../src/app.js')
const { appDeps } = await import('../src/routes/index.js')
const { libraryRoutes } = await import('../src/routes/library.js')

// A fixed seed, so every run builds the same library
let seed = 42
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]
const words = ['Glass', 'Sigur Rós', 'Björk', 'Motörhead', 'Café', 'Night', 'Blue', 'Écho', 'River', 'Static', 'Neon', 'Orchid', 'Ghost', 'Tide', 'Ember']
const genres = ['Rock', 'Jazz', 'Electronic', 'Ambient', 'Post-Rock', 'Hip-Hop', 'Classical', '']
const name = (n: number) => Array.from({ length: n }, () => pick(words)).join(' ')
const uuid = () => Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join('')

function populate(): void {
  const db = getDb()
  db.transaction(() => {
    const artists = Array.from({ length: Math.ceil(TRACKS / 40) }, () => name(2))
    let made = 0
    let albumNo = 0
    while (made < TRACKS) {
      const albumartist = pick(artists)
      const album = `${name(2)} ${albumNo++}`
      const date = String(1960 + Math.floor(rand() * 60))
      const genre = pick(genres)
      const n = 8 + Math.floor(rand() * 8)
      for (let t = 1; t <= n && made < TRACKS; t++, made++) {
        const tags: Record<string, string | string[]> = {
          title: name(3), artist: albumartist, albumartist, album,
          tracknumber: `${t}/${n}`, discnumber: '1', date, genre,
          composer: name(2), label: name(1), media: 'CD', releasecountry: 'GB',
          bpm: String(60 + Math.floor(rand() * 120)),
          replaygain_track_gain: `${(rand() * -12).toFixed(2)} dB`,
          musicbrainz_recordingid: uuid(), musicbrainz_releaseid: uuid(), musicbrainz_artistid: uuid(),
          performer: [name(2), name(2)],
          'name:tenc': 'LAME',
        }
        upsertTrack(db, {
          path: `/music/${albumartist}/${album}/${String(t).padStart(2, '0')} ${tags.title}.flac`,
          format: 'flac', file_size: 30_000_000, file_mtime: 1, file_birthtime: 1,
          title: tags.title as string, artist: albumartist, albumartist, album,
          tracknumber: tags.tracknumber as string, discnumber: '1', date, genre: genre || null,
          duration: `${Math.floor(rand() * 8)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}`,
          tags_json: JSON.stringify(tags), health_score: Math.floor(rand() * 101), has_cover_art: 1,
        })
      }
    }
  })()
}

const queries: Array<[string, Record<string, string>]> = [
  ['first page, default sort', { limit: '200', offset: '0', sortKey: 'albumartist', sortDir: 'asc' }],
  ['deep page, sort by title desc', { limit: '200', offset: '20000', sortKey: 'title', sortDir: 'desc' }],
  ['sort by duration', { limit: '200', offset: '0', sortKey: 'dur', sortDir: 'asc' }],
  ['sort by a tag (composer)', { limit: '200', offset: '0', sortKey: 'composer', sortDir: 'asc' }],
  ['filter artist "ros"', { limit: '200', offset: '0', sortKey: 'albumartist', sortDir: 'asc', filters: JSON.stringify({ albumartist: 'ros' }) }],
  ['filter tag (rg_track_gain "-1")', { limit: '200', offset: '0', sortKey: 'albumartist', sortDir: 'asc', filters: JSON.stringify({ rg_track_gain: '-1' }) }],
  ['empty genre', { limit: '200', offset: '0', sortKey: 'albumartist', sortDir: 'asc', empty: 'genre' }],
  ['no paging (whole library)', {}],
]

try {
  await writeConfig({ ...(await readConfig()), libraryPath: join(dir, 'library') })
  let t0 = performance.now()
  populate()
  console.log(`Built ${TRACKS} tracks in ${Math.round(performance.now() - t0)} ms`)
  const app = await createApp({ logger: false })
  await app.register(libraryRoutes, appDeps())

  type Request = string | { method: 'POST'; url: string; payload: object }
  const time = async (request: Request) => {
    const url = typeof request === 'string' ? request : request.url
    const ms: number[] = []
    let bytes = 0
    for (let i = 0; i < RUNS; i++) {
      t0 = performance.now()
      const res = await app.inject(request)
      ms.push(performance.now() - t0)
      if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.body}`)
      bytes = res.rawPayload.length
    }
    ms.sort((a, b) => a - b)
    return { median: ms[Math.floor(ms.length / 2)], bytes }
  }

  console.log(`\nGET /api/library/tracks, median of ${RUNS} runs`)
  for (const [label, params] of queries) {
    const { median, bytes } = await time(`/api/library/tracks?${new URLSearchParams(params)}`)
    console.log(`  ${label.padEnd(36)} ${median.toFixed(1).padStart(8)} ms  ${(bytes / 1024).toFixed(0).padStart(7)} KB`)
  }
  const tree = await time('/api/library/tree')
  console.log(`\nGET /api/library/tree                  ${tree.median.toFixed(1).padStart(8)} ms  ${(tree.bytes / 1024).toFixed(0).padStart(7)} KB`)

  // Each screen's requests, then (whole track list) and now. Health is random
  // here, so nearly every album is below 100%: the unhealthy lists are as long
  // as they get.
  const unhealthy = (await app.inject({ url: '/api/library/albums/paths?unhealthy=1' })).json().paths as string[]
  const resumePaths = unhealthy.slice(0, 1000)
  const screens: Array<[string, Request[], Request[]]> = [
    ['Dashboard', ['/api/library/tracks'], ['/api/library/stats']],
    ['Unhealthy albums panel', ['/api/library/albums?unhealthy=1', '/api/library/tracks'], ['/api/library/albums?unhealthy=1&paths=1']],
    ['Fix all / Refetch unhealthy', ['/api/library/albums?unhealthy=1', '/api/library/tracks'], ['/api/library/albums/paths?unhealthy=1']],
    ['Batch refetch resume (1000 paths)', ['/api/library/tracks'], [{ method: 'POST', url: '/api/library/track-albums', payload: { paths: resumePaths } }]],
  ]
  const sum = async (requests: Request[]) => {
    let ms = 0, bytes = 0
    for (const r of requests) { const t = await time(r); ms += t.median; bytes += t.bytes }
    return `${ms.toFixed(1).padStart(8)} ms ${(bytes / 1024).toFixed(0).padStart(7)} KB`
  }
  console.log(`\nPer screen (${unhealthy.length} tracks in unhealthy albums)       before                    after`)
  for (const [label, before, now] of screens) {
    console.log(`  ${label.padEnd(36)} ${await sum(before)}   ${await sum(now)}`)
  }
  await app.close()
} finally {
  getDb().close()
  await rm(dir, { recursive: true, force: true })
}

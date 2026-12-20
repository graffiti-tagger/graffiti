import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb } from '../../db.js'
import { readConfig } from '../../config.js'
import { refetchAlbums, type RefetchEvent } from '../refetchAlbums.js'

// Manual refetch (no minScore) of albums without a stored release ID: the
// MusicBrainz search is mocked, the run is a dry run, so no files are needed.
const dir = await mkdtemp(join(tmpdir(), 'gt-refetch-manual-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
const db = getDb()
after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

let n = 0
function addAlbum(tracks: number, tags: Record<string, unknown> = {}): string[] {
  const folder = join(dir, `album-${++n}`)
  const insert = db.prepare("INSERT INTO tracks (path, format, artist, albumartist, album, tags_json) VALUES (?, 'flac', 'Artist', 'Artist', 'Album', ?)")
  return Array.from({ length: tracks }, (_, i) => {
    const p = join(folder, `${i + 1}.flac`)
    insert.run(p, JSON.stringify(tags))
    return p
  })
}

interface Hit { id: string; score: number; tracks: number; group?: string }

function mockMusicBrainz(t: import('node:test').TestContext, hits: Hit[]): string[] {
  const requested: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = String(input)
    requested.push(url)
    if (url.includes('/release?query=')) return Response.json({ releases: hits.map(h => ({
      id: h.id, title: 'Album', score: h.score,
      'artist-credit': [{ artist: { name: 'Artist' } }], media: [{ 'track-count': h.tracks }],
      ...(h.group ? { 'release-group': { id: h.group } } : {}),
    })) })
    const m = url.match(/\/release\/([^?]+)\?/)
    if (m) return Response.json({ id: m[1], title: 'Album', 'artist-credit': [{ artist: { name: 'Artist' } }] })
    if (url.includes('coverartarchive.org')) return new Response(null, { status: 404 })
    throw new Error(`Unexpected request: ${url}`)
  })
  return requested
}

const fetched = (requested: string[]) => requested.flatMap(u => u.match(/\/release\/([^?]+)\?/)?.[1] ?? [])

test('manual refetch skips a first result with the wrong track count', async t => {
  const paths = addAlbum(2)
  const requested = mockMusicBrainz(t, [
    { id: 'deluxe', score: 100, tracks: 14 },
    { id: 'standard', score: 90, tracks: 2 },
  ])
  const [result] = await refetchAlbums(paths, await readConfig(), () => {}, true)
  assert.deepEqual(fetched(requested), ['standard'])
  assert.equal(result.nWritten, 2)
})

test('manual refetch reports tied releases instead of picking one', async t => {
  const paths = addAlbum(1)
  const requested = mockMusicBrainz(t, [
    { id: 'cd', score: 100, tracks: 1 },
    { id: 'vinyl', score: 100, tracks: 1 },
  ])
  const events: RefetchEvent[] = []
  const [result] = await refetchAlbums(paths, await readConfig(), e => events.push(e), true)
  assert.deepEqual(fetched(requested), [])
  assert.equal(result.nWritten, 0)
  const album = events.find(e => 'phase' in e && e.phase === 'album' && e.status === 'skipped')
  assert.match((album as { message?: string } | undefined)?.message ?? '', /2 equally good releases; choose the release manually/)
})

test('manual refetch reports when no result has the album\'s track count', async t => {
  const paths = addAlbum(3)
  const requested = mockMusicBrainz(t, [{ id: 'other', score: 100, tracks: 12 }])
  const events: RefetchEvent[] = []
  await refetchAlbums(paths, await readConfig(), e => events.push(e), true)
  assert.deepEqual(fetched(requested), [])
  assert.ok(events.some(e => 'phase' in e && e.phase === 'album' && e.status === 'skipped' && /No exact match with 3 tracks/.test(e.message ?? '')))
})

test('manual refetch takes the release in the files\' release group', async t => {
  const paths = addAlbum(1, { musicbrainz_releasegroupid: 'rg-b' })
  const requested = mockMusicBrainz(t, [
    { id: 'a', score: 100, tracks: 1, group: 'rg-a' },
    { id: 'b', score: 100, tracks: 1, group: 'rg-b' },
  ])
  await refetchAlbums(paths, await readConfig(), () => {}, true)
  assert.deepEqual(fetched(requested), ['b'])
})

test('manual refetch looks up a stored release ID under a Picard name instead of searching', async t => {
  const paths = addAlbum(1, { MUSICBRAINZ_ALBUMID: 'stored' })
  const requested = mockMusicBrainz(t, [{ id: 'other', score: 100, tracks: 1 }])
  await refetchAlbums(paths, await readConfig(), () => {}, true)
  assert.deepEqual(fetched(requested), ['stored'])
  assert.ok(!requested.some(u => u.includes('/release?query=')))
})

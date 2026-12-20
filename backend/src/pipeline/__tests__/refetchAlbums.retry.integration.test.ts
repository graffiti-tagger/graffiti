import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb } from '../../db.js'
import { readConfig } from '../../config.js'
import { queryEvents } from '../../eventLog.js'
import { refetchAlbums, type RefetchEvent } from '../refetchAlbums.js'
import { musicbrainz } from '../../musicbrainz/client.js'

after(() => getDb().close())

test('refetch retries a 503 search and skips after retries are exhausted', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-refetch-retry-'))
  const oldDataDir = process.env.GT_DATA_DIR
  const oldConfigDir = process.env.GT_CONFIG_DIR
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  t.after(async () => {
    if (oldDataDir === undefined) delete process.env.GT_DATA_DIR
    else process.env.GT_DATA_DIR = oldDataDir
    if (oldConfigDir === undefined) delete process.env.GT_CONFIG_DIR
    else process.env.GT_CONFIG_DIR = oldConfigDir
    await rm(dir, { recursive: true, force: true })
  })

  const db = getDb() // cached for the whole file; closed in after() below
  const file = join(dir, 'track.flac')
  db.prepare("INSERT INTO tracks (path, format, artist, albumartist, album, tags_json) VALUES (?, 'flac', 'Artist', 'Artist', 'Album', '{}')").run(file)
  const config = await readConfig()
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void) => {
    queueMicrotask(callback)
    return 0
  }) as typeof setTimeout)
  // The skipped waits still count against the rate limit; don't make the next test wait them out
  t.after(() => musicbrainz.resetRateLimit())
  let searches = 0
  let unavailable = false
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.includes('/release?query=')) {
      searches++
      if (unavailable || searches === 1) return new Response(null, { status: 503 })
      return Response.json({ releases: ['first'].map(id => ({
        id, title: 'Album', score: 100,
        'artist-credit': [{ artist: { name: 'Artist' } }], media: [{ 'track-count': 1 }],
      })) })
    }
    if (url.includes('/release/first?')) return Response.json({
      id: 'first', title: 'Album', 'artist-credit': [{ artist: { name: 'Artist' } }],
    })
    throw new Error(`Unexpected request: ${url}`)
  })

  const applied = await refetchAlbums([file], config, () => {}, true, 90)
  assert.equal(searches, 2)
  assert.equal(applied[0].nWritten, 1)

  unavailable = true
  searches = 0
  const events: RefetchEvent[] = []
  const skipped = await refetchAlbums([file], config, event => events.push(event), true, 90)
  assert.equal(searches, 4)
  assert.equal(skipped[0].nSkipped, 1)
  assert.ok(events.some(event => 'status' in event && event.status === 'skipped' && event.message === 'MusicBrainz search failed: MusicBrainz HTTP 503'))
})

test('automatic refetch uses the release ID already in the tags instead of searching', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-refetch-stored-'))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = getDb() // cached for the whole file; closed in after() below
  const file = join(dir, 'track.flac')
  db.prepare("INSERT INTO tracks (path, format, artist, albumartist, album, tags_json) VALUES (?, 'flac', 'Artist', 'Artist', 'Album', ?)")
    .run(file, JSON.stringify({ musicbrainz_albumid: 'stored' }))
  const config = await readConfig()
  const requested: string[] = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    requested.push(url)
    if (url.includes('/release/stored?')) return Response.json({
      id: 'stored', title: 'Album', 'artist-credit': [{ artist: { name: 'Artist' } }],
    })
    // A search would find another pressing with a perfect score.
    if (url.includes('/release?query=')) return Response.json({ releases: [{
      id: 'other-pressing', title: 'Album', score: 100,
      'artist-credit': [{ artist: { name: 'Artist' } }], media: [{ 'track-count': 1 }],
    }] })
    throw new Error(`Unexpected request: ${url}`)
  })

  const events: RefetchEvent[] = []
  await refetchAlbums([file], config, event => events.push(event), true, 90)
  assert.ok(requested.some(u => u.includes('/release/stored?')), 'the stored release is looked up')
  assert.ok(!requested.some(u => u.includes('/release?query=')), 'no search when the stored release resolves')
})

test('a stored release that cannot be fetched is logged, unlike one MusicBrainz does not have', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-refetch-fail-'))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = getDb()
  const file = join(dir, 'track.flac')
  const insert = db.prepare("INSERT INTO tracks (path, format, artist, albumartist, album, tags_json) VALUES (?, 'flac', 'Artist', 'Artist', 'Album', ?)")
  insert.run(file, JSON.stringify({ musicbrainz_albumid: 'down' }))
  insert.run(join(dir, 'track2.flac'), JSON.stringify({ musicbrainz_albumid: 'gone' }))
  const config = await readConfig()
  // The client retries the 503; skip its waits
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void) => {
    queueMicrotask(callback)
    return 0
  }) as typeof setTimeout)
  t.after(() => musicbrainz.resetRateLimit())
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.includes('/release/down?')) return new Response('busy', { status: 503 })
    if (url.includes('/release/gone?')) return new Response('', { status: 404 })
    throw new Error(`Unexpected request: ${url}`)
  })
  await refetchAlbums([file, join(dir, 'track2.flac')], config, () => {}, true, undefined)
  const events = queryEvents(db, { source: 'refetch' }).events.filter(e => e.path === file)
  assert.ok(events.some(e => /Could not fetch release down: MusicBrainz HTTP 503/.test(e.message)), 'the 503 is logged')
  assert.ok(events.some(e => /Release gone .*not on MusicBrainz/.test(e.message)), 'the 404 is logged as missing')
})

// Refetch's cover art step: when the Cover Art Archive has nothing and the
// itunesArt setting is on, Apple's album with the release's barcode fills in.
// Keyword matches are never used; the archive still comes first.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac } from '../../__tests__/helpers.js'
import { getDb } from '../../db.js'
import { readConfig } from '../../config.js'
import { queryEvents } from '../../eventLog.js'
import { initDrivers, driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { extractAllArt } from '../../art.js'
import { itunes, type ITunesAlbum } from '../itunes.js'
import { refetchAlbums, type RefetchEvent } from '../refetchAlbums.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-refetch-itunes-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
const db = getDb()
after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

const canRun = async () => await hasBin(BINS.metaflac) && await hasBin(BINS.ffmpeg)
const ART = 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/100x100bb.jpg'
const UPC = '0602527290444'
const RID = '11111111-2222-4333-8444-555555555555'

async function png(name: string, c: string): Promise<Buffer> {
  const file = join(dir, `${name}.png`)
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${c}:s=8x8`, '-frames:v', '1', file])
  return readFile(file)
}

async function album(name: string, tags: Record<string, string> = {}): Promise<string> {
  await mkdir(join(dir, name))
  const p = join(dir, name, '1.flac')
  await makeSilentFlac(p)
  await driverFor(p).writeTags(p, { artist: 'Artist', albumartist: 'Artist', album: name, title: 'Song', musicbrainz_releaseid: RID, ...tags })
  await rescanFile(p, driverFor(p))
  return p
}

/** MusicBrainz answers with a release (barcode as given); the archive has `caa` or nothing. */
function mockNetwork(t: import('node:test').TestContext, opts: { barcode?: string; caa?: Buffer } = {}) {
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = String(input)
    if (url.includes(`/release/${RID}?`)) return Response.json({
      id: RID, title: 'Album', date: '2001', barcode: opts.barcode ?? '', 'artist-credit': [{ artist: { name: 'Artist' } }],
    })
    if (url.includes('coverartarchive.org')) {
      return opts.caa ? new Response(new Uint8Array(opts.caa), { headers: { 'content-type': 'image/png' } }) : new Response(null, { status: 404 })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
}

/** The shared iTunes client, answering a barcode lookup with an album and its art with `image`. */
function mockITunes(t: import('node:test').TestContext, image: Buffer) {
  const calls: string[] = []
  const found: ITunesAlbum = { collectionId: 1, title: 'Album', artist: 'Artist', year: '2001', trackCount: 1, country: 'USA', artworkUrl100: ART, viewUrl: null, match: 'upc' }
  t.mock.method(itunes, 'lookupUpc', async (upc: string, country: string) => { calls.push(`upc:${upc}:${country}`); return found })
  t.mock.method(itunes, 'fetchArtwork', async (url: string, size: string) => {
    calls.push(`art:${size}`)
    return { data: image, mimeType: 'image/png', size: 1200, url: url.replace('100x100', '1200x1200') }
  })
  t.mock.method(itunes, 'search', async () => { calls.push('search'); return [{ ...found, match: 'keyword' }] })
  return calls
}

async function run(p: string, itunesArt: boolean) {
  const events: RefetchEvent[] = []
  await refetchAlbums([p], { ...(await readConfig()), itunesArt, itunesCountry: 'GB' }, e => events.push(e), false)
  const coverStep = events.filter(e => 'step' in e && e.step === 'coverart' && e.status !== 'running').at(-1)
  return { coverMessage: coverStep && 'message' in coverStep ? coverStep.message : undefined }
}

const front = async (p: string) => (await extractAllArt(p, BINS)).filter(a => a.pictureType === 3).map(a => a.data)

test('the archive has nothing: the iTunes barcode match (barcode tag first) is embedded and its source logged', async t => {
  if (!(await canRun())) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const green = await png('green', 'green')
  const p = await album('Tagged Barcode', { barcode: UPC })
  mockNetwork(t, { barcode: '111111111111' })
  const calls = mockITunes(t, green)
  const { coverMessage } = await run(p, true)
  assert.deepEqual(calls, [`upc:${UPC}:GB`, 'art:1200'])
  assert.deepEqual(await front(p), [green])
  assert.match(coverMessage ?? '', /Apple iTunes/)
  const logged = queryEvents(db, {}).events.find(e => e.path === p && (e.details?.source as { kind?: string } | undefined)?.kind === 'itunes')
  assert.ok(logged, 'the iTunes source is logged')
  assert.equal((logged.details?.source as { url?: string }).url, ART.replace('100x100', '1200x1200'))
})

test('no barcode tag: the MusicBrainz release barcode is used', async t => {
  if (!(await canRun())) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const green = await png('green2', 'green')
  const p = await album('Release Barcode')
  mockNetwork(t, { barcode: UPC })
  const calls = mockITunes(t, green)
  await run(p, true)
  assert.deepEqual(calls, [`upc:${UPC}:GB`, 'art:1200'])
  assert.deepEqual(await front(p), [green])
})

test('iTunes off: no art, and Apple is never asked', async t => {
  if (!(await canRun())) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const p = await album('Off', { barcode: UPC })
  mockNetwork(t, { barcode: UPC })
  const calls = mockITunes(t, await png('green3', 'green'))
  const { coverMessage } = await run(p, false)
  assert.deepEqual(calls, [])
  assert.deepEqual(await front(p), [])
  assert.equal(coverMessage, 'No cover art found')
})

test('no barcode anywhere: no art, and keyword search is never used', async t => {
  if (!(await canRun())) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const p = await album('No Barcode')
  mockNetwork(t)
  const calls = mockITunes(t, await png('green4', 'green'))
  await run(p, true)
  assert.deepEqual(calls, [])
  assert.deepEqual(await front(p), [])
})

test('the archive has art: it is embedded and iTunes is not asked', async t => {
  if (!(await canRun())) return t.skip('needs metaflac and ffmpeg')
  initDrivers({ metaflac: BINS.metaflac })
  const red = await png('red', 'red')
  const p = await album('Archive First', { barcode: UPC })
  mockNetwork(t, { barcode: UPC, caa: red })
  const calls = mockITunes(t, await png('green5', 'green'))
  await run(p, true)
  assert.deepEqual(calls, [])
  assert.deepEqual(await front(p), [red])
})

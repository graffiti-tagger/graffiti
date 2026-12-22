// Inbox processing's cover art step: when the Cover Art Archive has nothing
// and the itunesArt setting is on, Apple's album with the release's barcode
// (the barcode tag, else MusicBrainz's) fills in. Never a keyword match, and
// the archive still comes first. fpcalc is a script so the match is confident.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { BINS, execFileP, hasBin, makeSilentFlac, jsonResponse } from '../../__tests__/helpers.js'

const dbDir = mkdtempSync(join(tmpdir(), 'gt-process-itunes-db-'))
process.env.GT_DATA_DIR = dbDir

import { getDb } from '../../db.js'
import { queryEvents } from '../../eventLog.js'
import { processFiles, type ProcessEvent } from '../process.js'
import { initDrivers } from '../../drivers/index.js'
import { extractAllArt } from '../../art.js'
import { itunes, type ITunesAlbum } from '../itunes.js'

getDb()

const RID = '11111111-2222-4333-8444-555555555555'
const UPC = '0602527290444'
const ART = 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/100x100bb.jpg'

let dir: string
let fpcalc: string
let saved: typeof globalThis.fetch
/** What MusicBrainz gives as the release's barcode, and what the archive holds. */
const net: { barcode: string; caa: Buffer | null } = { barcode: '', caa: null }

before(async () => {
  initDrivers({ metaflac: BINS.metaflac })
  saved = globalThis.fetch
  globalThis.fetch = async (url: RequestInfo | URL) => {
    const u = String(url)
    if (u.includes('api.acoustid.org/v2/lookup')) {
      return jsonResponse({ status: 'ok', results: [{ id: 'aid', score: 0.97, recordings: [{ id: 'rec' }] }] })
    }
    if (u.includes('/ws/2/recording/')) {
      return jsonResponse({
        id: 'rec', title: 'Taxman', length: 1000,
        'artist-credit': [{ artist: { id: 'art', name: 'The Beatles' } }],
        releases: [{ id: RID, title: 'Revolver', date: '1966-08-05', 'release-group': { id: 'rg' }, media: [{ 'track-count': 14, tracks: [{ id: 'rt', number: '1' }] }] }],
      })
    }
    if (u.includes(`/ws/2/release/${RID}`)) {
      return jsonResponse({ id: RID, title: 'Revolver', date: '1966-08-05', barcode: net.barcode, 'release-group': { id: 'rg' }, 'artist-credit': [{ name: 'The Beatles' }], media: [] })
    }
    if (u.includes('musicbrainz.org')) return jsonResponse({ releases: [] })
    if (u.includes('coverartarchive.org')) {
      return net.caa ? new Response(new Uint8Array(net.caa), { headers: { 'content-type': 'image/png' } }) : new Response(null, { status: 404 })
    }
    return jsonResponse({})
  }
  dir = await mkdtemp(join(tmpdir(), 'gt-proc-itunes-'))
  fpcalc = join(dir, 'fpcalc')
  await writeFile(fpcalc, '#!/bin/sh\necho \'{"duration": 1, "fingerprint": "AQAA"}\'\n')
  await chmod(fpcalc, 0o755)
})
after(async () => {
  globalThis.fetch = saved
  await rm(dir, { recursive: true, force: true })
  await rm(dbDir, { recursive: true, force: true })
})

const canRun = async () => await hasBin(BINS.ffmpeg) && await hasBin(BINS.ffprobe) && await hasBin(BINS.metaflac)

async function png(name: string, c: string): Promise<Buffer> {
  const file = join(dir, `${name}.png`)
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${c}:s=8x8`, '-frames:v', '1', file])
  return readFile(file)
}

function mockITunes(t: import('node:test').TestContext, image: Buffer) {
  const calls: string[] = []
  const found: ITunesAlbum = { collectionId: 1, title: 'Revolver', artist: 'The Beatles', year: '1966', trackCount: 14, country: 'GBR', artworkUrl100: ART, viewUrl: null, match: 'upc' }
  t.mock.method(itunes, 'lookupUpc', async (upc: string, country: string) => { calls.push(`upc:${upc}:${country}`); return found })
  t.mock.method(itunes, 'fetchArtwork', async (url: string, size: string) => {
    calls.push(`art:${size}`)
    return { data: image, mimeType: 'image/png', size: 500, url: url.replace('100x100', '500x500') }
  })
  t.mock.method(itunes, 'search', async () => { calls.push('search'); return [{ ...found, match: 'keyword' }] })
  return calls
}

async function processOne(name: string, tags: string[], itunesArt: boolean) {
  const f = join(dir, name)
  await makeSilentFlac(f)
  await execFileP(BINS.metaflac, ['--set-tag=ALBUM=Revolver', ...tags.map(t => `--set-tag=${t}`), f])
  const events: ProcessEvent[] = []
  await processFiles([f], {
    libraryPath: join(dir, 'lib'), inboxPath: dir, watchFolders: false,
    pathTemplate: '%albumartist%/%album%/%tracknumber% - %title%.%extension%', lowercaseExtension: true, padTrackNumber: false,
    musicbrainz: { username: '', password: '', acoustidUserKey: '' },
    bins: { metaflac: BINS.metaflac, vorbiscomment: 'vorbiscomment', AtomicParsley: 'AtomicParsley', fpcalc, rsgain: BINS.rsgain, ffprobe: BINS.ffprobe, ffmpeg: BINS.ffmpeg, flac: BINS.flac },
    batchFlac: true, autoProcess: true, replaygainStandard: 'r128', acoustidConfidenceThreshold: 0.85,
    coverArtSize: '500', itunesArt, itunesCountry: 'GB',
  } as never, e => events.push(e))
  const front = (await extractAllArt(f, BINS)).filter(a => a.pictureType === 3).map(a => a.data)
  return { f, front }
}

test('the archive has nothing: the barcode tag\'s iTunes album is embedded at the coverArtSize setting, and its source logged', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg, ffprobe and metaflac')
  net.barcode = '111111111111'; net.caa = null
  const green = await png('green', 'green')
  const calls = mockITunes(t, green)
  const { f, front } = await processOne('tagged.flac', [`BARCODE=${UPC}`], true)
  assert.deepEqual(calls, [`upc:${UPC}:GB`, 'art:500'])
  assert.deepEqual(front, [green])
  const logged = queryEvents(getDb(), { source: 'process' }).events.find(e => e.path === f && (e.details?.source as { kind?: string } | undefined)?.kind === 'itunes')
  assert.ok(logged, 'the iTunes source is logged')
  assert.equal((logged.details?.source as { url?: string }).url, ART.replace('100x100', '500x500'))
})

test('no barcode tag: the MusicBrainz release barcode is used', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg, ffprobe and metaflac')
  net.barcode = UPC; net.caa = null
  const green = await png('green2', 'green')
  const calls = mockITunes(t, green)
  const { front } = await processOne('untagged.flac', [], true)
  assert.deepEqual(calls, [`upc:${UPC}:GB`, 'art:500'])
  assert.deepEqual(front, [green])
})

test('iTunes off: no art, and Apple is never asked', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg, ffprobe and metaflac')
  net.barcode = UPC; net.caa = null
  const calls = mockITunes(t, await png('green3', 'green'))
  const { front } = await processOne('off.flac', [`BARCODE=${UPC}`], false)
  assert.deepEqual(calls, [])
  assert.deepEqual(front, [])
})

test('no barcode anywhere: no art, and keyword search is never used', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg, ffprobe and metaflac')
  net.barcode = ''; net.caa = null
  const calls = mockITunes(t, await png('green4', 'green'))
  const { front } = await processOne('nobarcode.flac', [], true)
  assert.deepEqual(calls, [])
  assert.deepEqual(front, [])
})

test('the archive has art: it is embedded and iTunes is not asked', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg, ffprobe and metaflac')
  const red = await png('red', 'red')
  net.barcode = UPC; net.caa = red
  const calls = mockITunes(t, await png('green5', 'green'))
  const { front } = await processOne('archive.flac', [`BARCODE=${UPC}`], true)
  assert.deepEqual(calls, [])
  assert.deepEqual(front, [red])
})

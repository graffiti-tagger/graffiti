import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { extractZipToInbox, saveUploadedFile, type IngestEvent } from '../inbox-ingest.js'
import { isSupportedAudio, SUPPORTED_AUDIO_EXTS } from '../audioFormats.js'

/** A zip with uncompressed entries, enough for unzipper to read. */
function makeZip(entries: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const data = Buffer.from(e.data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

async function scratch(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'gt-ingest-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('the supported formats are the ones a tag driver handles', () => {
  assert.deepEqual([...SUPPORTED_AUDIO_EXTS].sort(), ['.flac', '.m4a', '.mp3', '.ogg'])
  assert.ok(isSupportedAudio('/a/B.FLAC'))
  for (const name of ['a.wav', 'a.aiff', 'a.aac', 'a.zip']) assert.ok(!isSupportedAudio(name), name)
})

test('an uploaded WAV file is refused', async t => {
  const dir = await scratch(t)
  assert.equal(await saveUploadedFile(Readable.from([Buffer.from('x')]), 'song.wav', dir), null)
  assert.deepEqual(await readdir(dir), [])
})

test('a zip skips WAV/AIFF/AAC files and says so', async t => {
  const dir = await scratch(t)
  const zip = join(dir, 'album.zip')
  await writeFile(zip, makeZip([
    { name: 'Album/01.flac', data: 'f' }, { name: 'Album/02.wav', data: 'w' }, { name: 'Album/03.aiff', data: 'a' },
  ]))
  const events: IngestEvent[] = []
  const files = await extractZipToInbox(zip, join(dir, 'inbox'), e => events.push(e))
  assert.deepEqual(files.map(f => f.split('/').pop()), ['01.flac'])
  const warnings = events.filter(e => e.phase === 'warning').map(e => (e as { message: string }).message)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /2 files/)
  assert.match(warnings[0], /\.aiff, \.wav/)
})

test('a zip with only unsupported audio fails with a clear message', async t => {
  const dir = await scratch(t)
  const zip = join(dir, 'album.zip')
  await writeFile(zip, makeZip([{ name: '01.wav', data: 'w' }]))
  await assert.rejects(extractZipToInbox(zip, join(dir, 'inbox'), () => {}), /\.wav.*not supported.*FLAC, MP3, OGG and M4A/)
})

test('a zip with more than 500 audio files reports the truncation', async t => {
  const dir = await scratch(t)
  const zip = join(dir, 'big.zip')
  await writeFile(zip, makeZip(Array.from({ length: 502 }, (_, i) => ({ name: `${String(i).padStart(3, '0')}.mp3`, data: 'm' }))))
  const events: IngestEvent[] = []
  const files = await extractZipToInbox(zip, join(dir, 'inbox'), e => events.push(e))
  assert.equal(files.length, 500)
  const warnings = events.filter(e => e.phase === 'warning').map(e => (e as { message: string }).message)
  assert.deepEqual(warnings, ['The zip has 502 audio files; only the first 500 were extracted'])
  const extracting = events.filter(e => e.phase === 'extracting') as Array<{ of: number }>
  assert.equal(extracting[0].of, 500)
})

// MP3 tags as other taggers write them, odd ones included. Graffiti reads
// what it can, writes only tags it can write back in full, and never loses
// or zeroes bytes it doesn't understand: a tag it can't read in full is not
// written at all. The files are built here from raw bytes.
import { test, describe, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fsp, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { BINS, execFileP, hasBin } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'
import { parseId3 } from '../id3Tag.js'
import { addEmbeddedArt, removeEmbeddedArt } from '../../art.js'

const driver = new CliTagDriver({})

let dir: string
let AUDIO: Buffer
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-id3-safety-'))
  if (!(await hasBin(BINS.ffmpeg))) return
  const f = join(dir, 'audio.mp3')
  await execFileP(BINS.ffmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-ar', '44100',
    '-id3v2_version', '0', '-write_xing', '0', f])
  AUDIO = await readFile(f)
})
after(async () => { await rm(dir, { recursive: true, force: true }) })

const skip = async (t: { skip: (m: string) => void }) => {
  if (await hasBin(BINS.ffmpeg)) return false
  t.skip('ffmpeg required')
  return true
}

let n = 0
async function mk(tag: Buffer, tail = Buffer.alloc(0)): Promise<string> {
  const f = join(dir, `f${n++}.mp3`)
  await writeFile(f, Buffer.concat([tag, AUDIO, tail]))
  return f
}

// --- Raw ID3 ---

const ss = (x: number) => Buffer.from([(x >> 21) & 0x7f, (x >> 14) & 0x7f, (x >> 7) & 0x7f, x & 0x7f])
const be = (x: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(x); return b }
const fr = (v: number, id: string, body: Buffer, flags = [0, 0], size?: Buffer) =>
  Buffer.concat([Buffer.from(id, 'latin1'), size ?? (v === 4 ? ss(body.length) : be(body.length)), Buffer.from(flags), body])
const txt = (v: number, id: string, s: string) =>
  fr(v, id, Buffer.concat([Buffer.from([v === 4 ? 3 : 0]), Buffer.from(s, v === 4 ? 'utf8' : 'latin1')]))
const hdr = (v: number, flags: number, size: number) => Buffer.concat([Buffer.from([0x49, 0x44, 0x33, v, 0, flags]), ss(size)])
const tag = (v: number, body: Buffer, flags = 0) => Buffer.concat([hdr(v, flags, body.length), body])
/** Unsynchronisation: a 00 after every FF that comes before 00 or E0-FF. */
const unsync = (b: Buffer) => {
  const o: number[] = []
  for (let i = 0; i < b.length; i++) { o.push(b[i]); if (b[i] === 0xff && (i + 1 === b.length || b[i + 1] >= 0xe0 || b[i + 1] === 0)) o.push(0) }
  return Buffer.from(o)
}
// Picture bytes with false MPEG syncs (FF Ex) in them
const img = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 7 === 0 ? 0xff : i % 7 === 1 ? 0xe5 : i & 0xff))
const apicBody = Buffer.concat([Buffer.from([0]), Buffer.from('image/jpeg\0', 'latin1'), Buffer.from([3, 0]), img])

const ids = async (f: string) => parseId3(await readFile(f)).frames.map(x => x.id)
const body = async (f: string, id: string) => parseId3(await readFile(f)).frames.find(x => x.id === id)?.body
/** The audio and anything after it, as the file now has them. */
const rest = async (f: string) => { const b = await readFile(f); return b.subarray(parseId3(b).size) }

async function refuses(t: { skip: (m: string) => void }, tagBytes: Buffer, wantRead: Record<string, unknown>) {
  if (await skip(t)) return
  const f = await mk(tagBytes)
  const original = await readFile(f)
  assert.deepEqual(await driver.readTags(f), wantRead, 'what can be read is read')
  await assert.rejects(driver.writeTags(f, { title: 'New' }), /not changed/)
  if (wantRead.title) await assert.rejects(driver.removeTags(f, ['title']), /not changed/)
  await assert.rejects(removeEmbeddedArt(f, { metaflac: BINS.metaflac }), /not changed/)
  await assert.rejects(addEmbeddedArt(f, img, 'image/jpeg', 3, { metaflac: BINS.metaflac }), /not changed/)
  assert.ok((await readFile(f)).equals(original), 'the file is as it was')
}

// --- Damaged tags ---

describe('a tag that can\'t be read in full is not written', () => {
  test('a bad frame ID in the middle of the tag', async t => {
    const b = Buffer.concat([txt(4, 'TIT2', 'Old'), fr(4, 'TT2\0', Buffer.from([0, 0x41])), txt(4, 'TPE1', 'Artist'), fr(4, 'APIC', apicBody)])
    await refuses(t, tag(4, b), { title: 'Old' })
  })

  test('a frame that runs past the end of the tag', async t => {
    const b = Buffer.concat([txt(4, 'TIT2', 'Old'), fr(4, 'APIC', apicBody, [0, 0], ss(apicBody.length + 1000)), txt(4, 'TPE1', 'Artist')])
    await refuses(t, tag(4, b), { title: 'Old' })
  })

  test('bytes after the frames that aren\'t padding', async t => {
    const b = Buffer.concat([txt(4, 'TIT2', 'Old'), Buffer.from('junkjunk'), Buffer.alloc(20)])
    await refuses(t, tag(4, b), { title: 'Old' })
  })

  test('a header size larger than the file', async t => {
    const b = txt(4, 'TIT2', 'Old')
    await refuses(t, Buffer.concat([hdr(4, 0, 50_000_000), b]), { title: 'Old' })
  })

  test('a header size larger than the tag, with the audio inside it', async t => {
    if (await skip(t)) return
    const b = txt(4, 'TIT2', 'Old')
    // The audio starts where the frames end, inside the size the header gives
    await refuses(t, Buffer.concat([hdr(4, 0, b.length + 2000), b]), { title: 'Old' })
  })

  test('an extended header that can\'t be read', async t => {
    const b = Buffer.concat([Buffer.from([0, 0, 0, 3, 9, 9]), txt(4, 'TIT2', 'Old')])
    await refuses(t, tag(4, b, 0x40), {})
  })

  test('an ID3v2.2 frame with no ID3v2.3 form', async t => {
    const f22 = (id: string, b: Buffer) => { const s = Buffer.alloc(3); s.writeUIntBE(b.length, 0, 3); return Buffer.concat([Buffer.from(id), s, b]) }
    const b = Buffer.concat([f22('TT2', Buffer.from('\0Old')), f22('XYZ', Buffer.from('custom')), f22('TP1', Buffer.from('\0Artist'))])
    await refuses(t, tag(2, b), { title: 'Old', artist: 'Artist' })
  })
})

// --- Tags as other taggers write them ---

describe('odd but valid tags are read and written in full', () => {
  test('iTunes v2.4 frame sizes that are not syncsafe', async t => {
    if (await skip(t)) return
    const b = Buffer.concat([txt(4, 'TIT2', 'Old'), fr(4, 'APIC', apicBody, [0, 0], be(apicBody.length)), txt(4, 'TPE1', 'Artist'), txt(4, 'TALB', 'Album'), Buffer.alloc(100)])
    const f = await mk(tag(4, b))
    assert.deepEqual(await driver.readTags(f), { title: 'Old', artist: 'Artist', album: 'Album' })
    await driver.writeTags(f, { title: 'New' })
    assert.deepEqual(await driver.readTags(f), { title: 'New', artist: 'Artist', album: 'Album' })
    assert.ok((await body(f, 'APIC'))!.equals(apicBody))
    assert.ok((await rest(f)).equals(AUDIO))
  })

  test('v2.3 unsynchronised as a whole, with an extended header (CRC)', async t => {
    if (await skip(t)) return
    const frames = Buffer.concat([txt(3, 'TIT2', 'Old'), fr(3, 'APIC', apicBody), txt(3, 'TPE1', 'Ar\xff\xe0')])
    const ext = Buffer.concat([be(10), Buffer.from([0x80, 0]), be(0), be(0x12345678)])
    const f = await mk(tag(3, unsync(Buffer.concat([ext, frames])), 0xc0))
    assert.deepEqual(await driver.readTags(f), { title: 'Old', artist: 'Ar\xff\xe0' })
    await driver.writeTags(f, { title: 'New' })
    assert.deepEqual(await driver.readTags(f), { title: 'New', artist: 'Ar\xff\xe0' })
    assert.ok((await body(f, 'APIC'))!.equals(apicBody))
    assert.ok((await rest(f)).equals(AUDIO))
  })

  test('v2.4 unsynchronised as a whole, with frames that don\'t say so', async t => {
    if (await skip(t)) return
    const us = unsync(Buffer.concat([txt(4, 'TIT2', 'Old'), fr(4, 'APIC', apicBody)]))
    const f = await mk(Buffer.concat([hdr(4, 0x80, us.length + 50), us, Buffer.alloc(50)]))
    await driver.writeTags(f, { title: 'New' })
    assert.equal((await readFile(f))[5] & 0x80, 0, 'written without unsynchronisation')
    assert.ok((await body(f, 'APIC'))!.equals(apicBody))
    assert.equal((await driver.readTags(f)).title, 'New')
  })

  test('v2.4 frames unsynchronised on their own, with a data length, are kept byte for byte', async t => {
    if (await skip(t)) return
    const us = unsync(apicBody)
    const apic = fr(4, 'APIC', Buffer.concat([ss(apicBody.length), us]), [0, 0x03])
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TIT2', 'Old'), apic])))
    assert.ok((await body(f, 'APIC'))!.equals(apicBody))
    await driver.writeTags(f, { title: 'New' })
    assert.ok((await readFile(f)).includes(apic))
  })

  test('v2.4 extended headers, proper and v2.3-style', async t => {
    if (await skip(t)) return
    const frames = Buffer.concat([txt(4, 'TIT2', 'Old'), fr(4, 'APIC', apicBody)])
    for (const ext of [Buffer.concat([ss(6), Buffer.from([1, 0])]), Buffer.concat([be(6), Buffer.from([0, 0]), be(0)])]) {
      const f = await mk(tag(4, Buffer.concat([ext, frames]), 0x40))
      assert.deepEqual(await ids(f), ['TIT2', 'APIC'])
      await driver.writeTags(f, { title: 'New' })
      assert.deepEqual(await ids(f), ['TIT2', 'APIC'])
      assert.equal((await driver.readTags(f)).title, 'New')
      assert.ok((await rest(f)).equals(AUDIO))
    }
  })

  test('a v2.4 footer, ID3v1 and APEv2 at the end; the tag grows', async t => {
    if (await skip(t)) return
    const b = Buffer.concat([txt(4, 'TIT2', 'Old'), txt(4, 'TPE1', 'Artist')])
    const footer = Buffer.concat([Buffer.from('3DI', 'latin1'), Buffer.from([4, 0, 0x10]), ss(b.length)])
    const tail = Buffer.concat([Buffer.from('APETAGEX', 'latin1'), Buffer.alloc(24, 1), Buffer.from('TAG', 'latin1'), Buffer.alloc(125, 0x41)])
    const f = await mk(Buffer.concat([hdr(4, 0x10, b.length), b, footer]), tail)
    await driver.writeTags(f, { title: 'A much longer title than before, so the tag has to grow' })
    assert.deepEqual(await driver.readTags(f), { title: 'A much longer title than before, so the tag has to grow', artist: 'Artist' })
    assert.ok((await rest(f)).equals(Buffer.concat([AUDIO, tail])))
  })

  test('compressed, encrypted, grouped and data-length frames are kept byte for byte', async t => {
    if (await skip(t)) return
    for (const v of [3, 4]) {
      const raw = Buffer.from([3, ...Buffer.from('Compressed artist')])
      const z = deflateSync(raw)
      const comp = v === 3 ? fr(3, 'TPE1', Buffer.concat([be(raw.length), Buffer.from([0x42]), z]), [0, 0xa0])
        : fr(4, 'TPE1', Buffer.concat([Buffer.from([0x42]), ss(raw.length), z]), [0, 0x49])
      const enc = fr(v, 'TALB', Buffer.from([0x80, 1, 2, 3, 4]), [0, v === 3 ? 0x40 : 0x04])
      const f = await mk(tag(v, Buffer.concat([txt(v, 'TIT2', 'Old'), comp, enc, Buffer.alloc(20)])))
      assert.equal((await driver.readTags(f)).artist, 'Compressed artist')
      await driver.writeTags(f, { title: 'New' })
      const out = await readFile(f)
      assert.ok(out.includes(comp) && out.includes(enc), `v2.${v}`)
      await driver.writeTags(f, { album: 'Plain album' })
      assert.ok((await readFile(f)).includes(enc), 'an encrypted frame stays when its key is written')
      assert.equal((await driver.readTags(f)).album, 'Plain album')
    }
  })

  test('UTF-16 with either byte order, and UTF-16BE without a BOM', async t => {
    if (await skip(t)) return
    const be16 = (s: string) => Buffer.from(s, 'utf16le').swap16()
    const b = Buffer.concat([
      fr(4, 'TIT2', Buffer.concat([Buffer.from([2]), be16('Ünïcode BE')])),
      fr(4, 'TPE1', Buffer.concat([Buffer.from([1, 0xfe, 0xff]), be16('BOM BE'), Buffer.from([0, 0, 0xff, 0xfe]), Buffer.from('Second LE', 'utf16le')])),
      fr(4, 'COMM', Buffer.concat([Buffer.from([1]), Buffer.from('eng'), Buffer.from([0xff, 0xfe, 0, 0, 0xff, 0xfe]), Buffer.from('Comment', 'utf16le')])),
      fr(4, 'TXXX', Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('MyKey', 'utf16le'), Buffer.from([0, 0, 0xff, 0xfe]), Buffer.from('MyVal', 'utf16le'), Buffer.from([0, 0])])),
    ])
    const f = await mk(tag(4, b))
    assert.deepEqual(await driver.readTags(f), { title: 'Ünïcode BE', artist: ['BOM BE', 'Second LE'], comment: 'Comment', mykey: 'MyVal' })
  })

  test('a file with no tag gets one; the audio is untouched', async t => {
    if (await skip(t)) return
    const f = await mk(Buffer.alloc(0))
    await driver.writeTags(f, { title: 'New', comment: 'c' })
    assert.deepEqual(await driver.readTags(f), { title: 'New', comment: 'c' })
    assert.ok((await rest(f)).equals(AUDIO))
  })

  test('a tag growing past its padding and shrinking again keeps the audio', async t => {
    if (await skip(t)) return
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TIT2', 'Old'), Buffer.alloc(16)])))
    await driver.writeTags(f, { title: 'x'.repeat(5000) })
    assert.ok((await rest(f)).equals(AUDIO))
    await driver.writeTags(f, { title: 'short' })
    assert.ok((await rest(f)).equals(AUDIO))
    assert.equal((await driver.readTags(f)).title, 'short')
  })

  test('ID3v2.2 becomes v2.3 with every frame: COM, TXX, UFI and PIC', async t => {
    if (await skip(t)) return
    const f22 = (id: string, b: Buffer) => { const s = Buffer.alloc(3); s.writeUIntBE(b.length, 0, 3); return Buffer.concat([Buffer.from(id), s, b]) }
    const b = Buffer.concat([f22('TT2', Buffer.from('\0Old')), f22('TP1', Buffer.from('\0Artist')),
      f22('PIC', Buffer.concat([Buffer.from('\0JPG\x03\0', 'latin1'), img])),
      f22('COM', Buffer.from('\0eng\0Comment')), f22('TXX', Buffer.from('\0MyKey\0Val')),
      f22('UFI', Buffer.from('http://musicbrainz.org\0abc'))])
    const f = await mk(tag(2, b))
    const want = { title: 'Old', artist: 'Artist', comment: 'Comment', mykey: 'Val', musicbrainz_recordingid: 'abc' }
    assert.deepEqual(await driver.readTags(f), want)
    await driver.writeTags(f, { title: 'New' })
    assert.equal((await readFile(f))[3], 3)
    assert.deepEqual(await ids(f), ['TIT2', 'TPE1', 'APIC', 'COMM', 'TXXX', 'UFID'])
    assert.deepEqual(await driver.readTags(f), { ...want, title: 'New' })
    assert.ok((await body(f, 'APIC'))!.equals(Buffer.concat([Buffer.from('\0image/jpeg\0\x03\0', 'latin1'), img])))
    assert.ok((await rest(f)).equals(AUDIO))
  })
})

// --- Keys ---

describe('the date in each ID3 version', () => {
  test('v2.3: the date is TYER and TDAT; a TDRC next to them is a tag of its own', async t => {
    if (await skip(t)) return
    const f = await mk(tag(3, Buffer.concat([txt(3, 'TIT2', 'T'), txt(3, 'TDRC', '2020-05-01'), txt(3, 'TYER', '2019'), txt(3, 'TDAT', '0105')])))
    assert.deepEqual(await driver.readTags(f), { title: 'T', date: '2019-05-01', 'name:tdrc': '2020-05-01' })
    await driver.writeTags(f, { date: '2024-03-05' })
    assert.deepEqual(await ids(f), ['TIT2', 'TDRC', 'TYER', 'TDAT'])
    assert.deepEqual(await driver.readTags(f), { title: 'T', date: '2024-03-05', 'name:tdrc': '2020-05-01' })
    await driver.writeTags(f, { date: '2025' })
    assert.deepEqual(await ids(f), ['TIT2', 'TDRC', 'TYER'])
    await driver.removeTags(f, ['date'])
    assert.deepEqual(await ids(f), ['TIT2'], 'every date frame goes')
    assert.deepEqual(await driver.readTags(f), { title: 'T' })
  })

  test('v2.3: a new date goes to TYER and TDAT, not TDRC', async t => {
    if (await skip(t)) return
    const f = await mk(tag(3, txt(3, 'TIT2', 'T')))
    await driver.writeTags(f, { date: '2024-03-05' })
    assert.deepEqual(await ids(f), ['TIT2', 'TYER', 'TDAT'])
    assert.equal((await driver.readTags(f)).date, '2024-03-05')
  })

  test('v2.3: a date only in TDRC (as older Graffiti wrote it) moves to TYER', async t => {
    if (await skip(t)) return
    const f = await mk(tag(3, Buffer.concat([txt(3, 'TIT2', 'T'), txt(3, 'TDRC', '2020')])))
    assert.equal((await driver.readTags(f)).date, '2020')
    await driver.writeTags(f, { date: '2021' })
    assert.deepEqual(await ids(f), ['TIT2', 'TYER'])
    assert.equal((await driver.readTags(f)).date, '2021')
  })

  test('v2.4: the date is TDRC; removing it removes TYER and TDAT too', async t => {
    if (await skip(t)) return
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TIT2', 'T'), txt(4, 'TDRC', '2020-05-01'), txt(4, 'TYER', '2019'), txt(4, 'TDAT', '0105')])))
    assert.deepEqual(await driver.readTags(f), { title: 'T', date: '2020-05-01', 'name:tyer': '2019', 'name:tdat': '0105' })
    await driver.writeTags(f, { date: '2024' })
    assert.deepEqual(await driver.readTags(f), { title: 'T', date: '2024', 'name:tyer': '2019', 'name:tdat': '0105' })
    await driver.removeTags(f, ['date'])
    assert.deepEqual(await ids(f), ['TIT2'])
  })

  test('v2.4: a date only in TYER moves to TDRC', async t => {
    if (await skip(t)) return
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TIT2', 'T'), txt(4, 'TYER', '2019'), txt(4, 'TDAT', '0105')])))
    assert.equal((await driver.readTags(f)).date, '2019-05-01')
    await driver.writeTags(f, { date: '2024-01-02' })
    assert.deepEqual(await ids(f), ['TIT2', 'TDRC'])
  })
})

describe('keys with more than one frame', () => {
  test('every frame of a key is read, and removing the key removes them all', async t => {
    if (await skip(t)) return
    const b = Buffer.concat([txt(4, 'TIT2', 'First'), txt(4, 'TIT2', 'Second'),
      fr(4, 'COMM', Buffer.concat([Buffer.from([3]), Buffer.from('eng\0One', 'utf8')])),
      fr(4, 'COMM', Buffer.concat([Buffer.from([3]), Buffer.from('XXX\0Two', 'utf8')]))])
    const f = await mk(tag(4, b))
    assert.deepEqual(await driver.readTags(f), { title: ['First', 'Second'], comment: ['One', 'Two'] })
    await driver.removeTags(f, ['title', 'comment'])
    assert.deepEqual(await driver.readTags(f), {})
    assert.deepEqual(await ids(f), [])
  })

  test('writing a key puts its value in the first frame and removes the others', async t => {
    if (await skip(t)) return
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TIT2', 'First'), txt(4, 'TPE1', 'A'), txt(4, 'TIT2', 'Second')])))
    await driver.writeTags(f, { title: 'Only' })
    assert.deepEqual(await ids(f), ['TIT2', 'TPE1'])
    assert.equal((await driver.readTags(f)).title, 'Only')
  })
})

describe('ID3v2.3 has one value per text frame', () => {
  test('several values are written joined with "/", none dropped', async t => {
    if (await skip(t)) return
    const f = await mk(tag(3, txt(3, 'TIT2', 'Old')))
    await driver.writeTags(f, { mykey: ['a', 'b'], artist: ['X', 'Y'] })
    assert.deepEqual(await driver.readTags(f), { title: 'Old', mykey: 'a/b', artist: 'X/Y' })
  })

  test('two frames of a key keep both values when the key is written', async t => {
    if (await skip(t)) return
    const f = await mk(tag(3, Buffer.concat([txt(3, 'TPE1', 'A'), txt(3, 'TPE1', 'B')])))
    assert.deepEqual((await driver.readTags(f)).artist, ['A', 'B'])
    await driver.writeTags(f, { artist: ['A', 'B', 'C'] })
    assert.equal((await driver.readTags(f)).artist, 'A/B/C')
  })

  test('two dates or two MusicBrainz recording IDs keep both values', async t => {
    if (await skip(t)) return
    const ufid = (id: string) => fr(4, 'UFID', Buffer.from(`http://musicbrainz.org\0${id}`, 'latin1'))
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TDRC', '2020'), txt(4, 'TDRC', '2021'), ufid('a'), ufid('b')])))
    assert.deepEqual(await driver.readTags(f), { date: ['2020', '2021'], musicbrainz_recordingid: ['a', 'b'] })
    await driver.writeTags(f, { date: ['2020', '2022'], musicbrainz_recordingid: ['a', 'c'] })
    assert.deepEqual(await driver.readTags(f), { date: ['2020', '2022'], musicbrainz_recordingid: ['a', 'c'] })
  })

  test('writing another key leaves duplicate frames as they are', async t => {
    if (await skip(t)) return
    const frames = Buffer.concat([txt(3, 'TPE1', 'A'), txt(3, 'TPE1', 'B')])
    const f = await mk(tag(3, Buffer.concat([frames, txt(3, 'TIT2', 'Old')])))
    await driver.writeTags(f, { title: 'New' })
    assert.ok((await readFile(f)).includes(frames), 'both TPE1 frames untouched')
    assert.deepEqual(await driver.readTags(f), { artist: ['A', 'B'], title: 'New' })
  })

  test('bytes after a value\'s NUL are not part of it', async t => {
    if (await skip(t)) return
    const f = await mk(tag(3, fr(3, 'TIT2', Buffer.concat([Buffer.from([0]), Buffer.from('Title\0junk', 'latin1')]))))
    assert.equal((await driver.readTags(f)).title, 'Title')
  })
})

describe('a write that fails', () => {
  test('leaves the original file as it was, and no work file', async t => {
    if (await skip(t)) return
    const f = await mk(tag(4, Buffer.concat([txt(4, 'TIT2', 'Old'), fr(4, 'APIC', apicBody)])))
    const original = await readFile(f)
    const rename = mock.method(fsp, 'rename', async () => { throw new Error('disk full') })
    try {
      await assert.rejects(driver.writeTags(f, { title: 'x'.repeat(10000) }), /disk full/)
    } finally {
      rename.mock.restore()
    }
    assert.ok((await readFile(f)).equals(original))
    assert.deepEqual((await readdir(dir)).filter(x => x.includes('.gt-work-')), [])
  })
})

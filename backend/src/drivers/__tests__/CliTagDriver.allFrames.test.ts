// Every text frame or atom in a file is a tag Graffiti shows, even when it has
// no field of its own: an unmapped ID3 frame (TENC, WOAR...), a second COMM
// or USLT, a TYER next to TDRC, an M4A atom like soal or desc. Each is keyed
// "name:<frame>" and can be edited and removed on its own. Binary frames
// (PRIV, GEOB, APIC...) are not shown but stay in the file byte for byte.
// The files are built and checked here without going through Graffiti.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentOgg, makeSilentM4a } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'
import { removeEmbeddedArt } from '../../art.js'

const driver = new CliTagDriver({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley })

let tmpDir: string
before(async () => { tmpDir = await mkdtemp(join(tmpdir(), 'gt-all-frames-')) })
after(async () => { await rm(tmpDir, { recursive: true, force: true }) })

let n = 0
const file = (ext: string) => join(tmpDir, `track-${n++}${ext}`)

async function skipUnless(t: { skip: (m: string) => void }, ...bins: string[]): Promise<boolean> {
  for (const b of bins) if (!(await hasBin(b))) { t.skip(`${b} required`); return true }
  return false
}

// --- ID3 frames built by hand ---

type Version = 3 | 4
const size4 = (n: number, v: Version) => v === 4
  ? Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f])
  : Buffer.from([(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff])

const frame = (v: Version, id: string, body: Buffer) =>
  Buffer.concat([Buffer.from(id, 'latin1'), size4(body.length, v), Buffer.from([0, 0]), body])
const latin1 = (s: string) => Buffer.from(s, 'latin1')
// Latin-1 text in v2.3, UTF-8 in v2.4, as the taggers that write them do
const enc = (v: Version, s: string) => v === 4 ? Buffer.concat([Buffer.from([3]), Buffer.from(s, 'utf8')]) : Buffer.concat([Buffer.from([0]), latin1(s)])
const text = (v: Version, id: string, s: string) => frame(v, id, enc(v, s))
const txxx = (v: Version, desc: string, value: string) => frame(v, 'TXXX', enc(v, `${desc}\0${value}`))
const wxxx = (v: Version, desc: string, url: string) => frame(v, 'WXXX', Buffer.concat([enc(v, `${desc}\0`), latin1(url)]))
const langText = (v: Version, id: 'COMM' | 'USLT', lang: string, desc: string, s: string) =>
  frame(v, id, Buffer.concat([Buffer.from([v === 4 ? 3 : 0]), latin1(lang), (v === 4 ? Buffer.from(`${desc}\0${s}`, 'utf8') : latin1(`${desc}\0${s}`))]))
const ownerData = (id: string, owner: string, data: Buffer, v: Version) => frame(v, id, Buffer.concat([latin1(`${owner}\0`), data]))

/** A frame of every kind: mapped, unmapped, duplicated and binary. */
function manyFrames(v: Version): Buffer[] {
  return [
    text(v, 'TIT2', 'Title'),
    text(v, 'TPE1', 'Artist'),
    text(v, 'TDRC', '2020-05-01'),
    text(v, 'TYER', '2020'),
    text(v, 'TDAT', '0105'),
    text(v, 'TORY', '2019'),
    text(v, 'TENC', 'Encoded By'),
    text(v, 'TOWN', 'Owner'),
    text(v, 'TSSE', 'LAME 3.100'),
    text(v, 'TSOP', 'Artist, The'),
    text(v, 'GRP1', 'Work Group'),
    frame(v, 'WOAR', latin1('https://artist.example')),
    wxxx(v, 'Shop', 'https://shop.example'),
    langText(v, 'COMM', 'eng', '', 'Main comment'),
    langText(v, 'COMM', 'eng', 'iTunNORM', ' 00000A1B 00000C2D'),
    langText(v, 'COMM', 'fra', '', 'Commentaire'),
    langText(v, 'USLT', 'XXX', '', 'Main lyrics'),
    langText(v, 'USLT', 'eng', 'Verse', 'Other lyrics'),
    txxx(v, 'MyTag', 'Mine'),
    ownerData('UFID', 'http://example.org', latin1('abc-123'), v),
    ownerData('PRIV', 'WM/MediaClassPrimaryID', Buffer.from([0xbc, 0x7d, 0x60, 0xd1, 0x23, 0xe3, 0xe2, 0x4b, 0, 1, 2, 3]), v),
    frame(v, 'GEOB', Buffer.concat([Buffer.from([0]), latin1('application/octet-stream\0file.bin\0Blob\0'), Buffer.from([1, 2, 3, 0, 255])])),
    frame(v, 'APIC', Buffer.concat([Buffer.from([0]), latin1('image/png\0'), Buffer.from([3]), latin1('\0'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2])])),
    frame(v, 'MCDI', Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])),
    frame(v, 'POPM', Buffer.concat([latin1('rater@example.org\0'), Buffer.from([196, 0, 0, 0, 7])])),
  ]
}

// Read back from manyFrames(v)
const readBack = (v: Version) => ({
  title: 'Title',
  artist: 'Artist',
  date: '2020-05-01',
  // v2.4's date is TDRC; v2.3's is TYER with TDAT
  ...(v === 4 ? { 'name:tyer': '2020', 'name:tdat': '0105' } : { 'name:tdrc': '2020-05-01' }),
  'name:tory': '2019',
  'name:tenc': 'Encoded By',
  'name:town': 'Owner',
  encoder: 'LAME 3.100',
  'name:tsop': 'Artist, The',
  'name:grp1': 'Work Group',
  'name:woar': 'https://artist.example',
  'name:wxxx:shop': 'https://shop.example',
  // Both COMMs with no description, in order
  comment: ['Main comment', 'Commentaire'],
  'name:comm:itunnorm:eng': ' 00000A1B 00000C2D',
  lyrics: 'Main lyrics',
  'name:uslt:verse:eng': 'Other lyrics',
  mytag: 'Mine',
})

async function mp3WithFrames(v: Version, frames: Buffer[]): Promise<string> {
  const f = file('.mp3')
  await execFileP(BINS.ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-ar', '44100',
    '-id3v2_version', '0', '-write_xing', '0', f,
  ])
  const body = Buffer.concat([...frames, Buffer.alloc(64)]) // with padding
  const header = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, v, 0, 0]), size4(body.length, 4)])
  await writeFile(f, Buffer.concat([header, body, await readFile(f)]))
  return f
}

interface RawFrame { id: string; flags: string; body: string }

/** The tag's version and frames (ID, flags and body bytes, in order). */
async function rawFrames(path: string): Promise<{ version: number; frames: RawFrame[] }> {
  const buf = await readFile(path)
  assert.equal(buf.toString('latin1', 0, 3), 'ID3')
  const v = buf[3]
  const synchsafe = (at: number) => (buf[at] << 21) | (buf[at + 1] << 14) | (buf[at + 2] << 7) | buf[at + 3]
  const end = 10 + synchsafe(6)
  const frames: RawFrame[] = []
  for (let at = 10; at + 10 <= end && buf[at] !== 0;) {
    const size = v === 4 ? synchsafe(at + 4) : buf.readUInt32BE(at + 4)
    frames.push({ id: buf.toString('latin1', at, at + 4), flags: buf.subarray(at + 8, at + 10).toString('hex'), body: buf.subarray(at + 10, at + 10 + size).toString('hex') })
    at += 10 + size
  }
  return { version: v, frames }
}

const bodyOf = (frames: RawFrame[], id: string, i = 0) => Buffer.from(frames.filter(f => f.id === id)[i].body, 'hex')
const without = (frames: RawFrame[], id: string) => frames.filter(f => f.id !== id)

/** Text of a text frame body, any encoding, without a trailing NUL. */
function textBody(body: Buffer): string {
  const e = body[0]
  const b = body.subarray(1)
  const s = e === 0 ? b.toString('latin1') : e === 3 ? b.toString('utf8')
    : e === 1 ? (b[0] === 0xfe ? Buffer.from(b.subarray(2)).swap16().toString('utf16le') : b.subarray(2).toString('utf16le'))
      : Buffer.from(b).swap16().toString('utf16le')
  return s.replace(/\0+$/, '')
}

for (const v of [3, 4] as const) {
  describe(`MP3 (ID3v2.${v}): every text frame is a tag`, () => {
    test('unmapped and duplicate frames are read, each under its own key', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, manyFrames(v))
      assert.deepEqual(await driver.readTags(f), readBack(v))
    })

    test('writing back everything read leaves every frame byte for byte', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, manyFrames(v))
      const before = await rawFrames(f)
      await driver.writeTags(f, await driver.readTags(f))
      assert.deepEqual(await rawFrames(f), before)
      assert.equal(before.frames.length, manyFrames(v).length)
    })

    test('writing a standard field keeps every other frame, binary ones included', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, manyFrames(v))
      const before = await rawFrames(f)
      await driver.writeTags(f, { title: 'New Title', date: '2021' })
      const after = await rawFrames(f)
      assert.equal(after.version, v, 'the tag keeps its version')
      // The date goes to TDRC in v2.4, to TYER in v2.3; a year has no TDAT
      const dateIds = v === 4 ? ['TIT2', 'TDRC'] : ['TIT2', 'TYER', 'TDAT']
      const others = (frames: RawFrame[]) => frames.filter(fr => !dateIds.includes(fr.id))
      assert.deepEqual(others(after.frames), others(before.frames))
      assert.equal(textBody(bodyOf(after.frames, 'TIT2')), 'New Title')
      assert.equal(textBody(bodyOf(after.frames, v === 4 ? 'TDRC' : 'TYER')), '2021')
      assert.equal(after.frames.some(fr => fr.id === 'TDAT'), v === 4)
      const tags = await driver.readTags(f)
      assert.equal(tags.date, '2021')
      // The other version's date frame is a tag of its own: the date leaves it
      if (v === 4) assert.equal(tags['name:tyer'], '2020')
      else assert.equal(tags['name:tdrc'], '2020-05-01')
    })

    test('an unmapped frame can be edited and removed on its own', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, manyFrames(v))
      const before = await rawFrames(f)
      await driver.writeTags(f, { 'name:tenc': 'Someone Else', 'name:woar': 'https://new.example' })
      let after = await rawFrames(f)
      assert.deepEqual(without(without(after.frames, 'TENC'), 'WOAR'), without(without(before.frames, 'TENC'), 'WOAR'))
      assert.equal(after.frames.findIndex(fr => fr.id === 'TENC'), before.frames.findIndex(fr => fr.id === 'TENC'), 'stays in place')
      const tags = await driver.readTags(f)
      assert.equal(tags['name:tenc'], 'Someone Else')
      assert.equal(tags['name:woar'], 'https://new.example')

      const otherDate = v === 4 ? 'TYER' : 'TDRC'
      await driver.removeTags(f, ['name:tenc', `name:${otherDate.toLowerCase()}`, 'name:wxxx:shop'])
      after = await rawFrames(f)
      assert.deepEqual(after.frames.map(fr => fr.id).filter(id => ['TENC', otherDate, 'WXXX'].includes(id)), [])
      const left = await driver.readTags(f)
      assert.equal(left.date, '2020-05-01', 'removing the other date frame leaves the date')
      assert.equal(left['name:tenc'], undefined)
    })

    test('a second COMM or USLT is edited without touching the first', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, manyFrames(v))
      const before = await rawFrames(f)
      await driver.writeTags(f, { 'name:comm:itunnorm:eng': ' 0000FFFF', 'name:uslt:verse:eng': 'New verse' })
      const after = await rawFrames(f)
      // The first COMM and USLT, and the French COMM, are as they were
      assert.deepEqual(after.frames.filter(fr => fr.id === 'COMM').map(fr => fr.body).filter((_, i) => i !== 1),
        before.frames.filter(fr => fr.id === 'COMM').map(fr => fr.body).filter((_, i) => i !== 1))
      assert.equal(after.frames.filter(fr => fr.id === 'USLT')[0].body, before.frames.filter(fr => fr.id === 'USLT')[0].body)
      const tags = await driver.readTags(f)
      assert.deepEqual(tags.comment, ['Main comment', 'Commentaire'])
      assert.equal(tags['name:comm:itunnorm:eng'], ' 0000FFFF')
      assert.equal(tags['name:uslt:verse:eng'], 'New verse')
      // The description keeps its case
      const comm = bodyOf(after.frames, 'COMM', 1)
      assert.ok(comm.includes(Buffer.from('iTunNORM', 'utf16le')) || comm.includes(Buffer.from('iTunNORM')))
    })

    test('new frames can be added under their names', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, [text(v, 'TIT2', 'Title')])
      await driver.writeTags(f, {
        'name:tenc': 'Encoder Person', 'name:wcom': 'https://buy.example',
        'name:comm:note:eng': 'A note', 'name:wxxx:home': 'https://home.example',
      })
      const tags = await driver.readTags(f)
      assert.equal(tags['name:tenc'], 'Encoder Person')
      assert.equal(tags['name:wcom'], 'https://buy.example')
      assert.equal(tags['name:comm:note:eng'], 'A note')
      assert.equal(tags['name:wxxx:home'], 'https://home.example')
      const ids = (await rawFrames(f)).frames.map(fr => fr.id)
      assert.deepEqual(ids, ['TIT2', 'TENC', 'WCOM', 'COMM', 'WXXX'])
    })

    test('removing embedded art keeps every other frame', async t => {
      if (await skipUnless(t, BINS.ffmpeg)) return
      const f = await mp3WithFrames(v, manyFrames(v))
      const before = await rawFrames(f)
      await removeEmbeddedArt(f, { metaflac: BINS.metaflac })
      const after = await rawFrames(f)
      assert.deepEqual(after.frames, without(before.frames, 'APIC'))
    })
  })
}

describe('MP3: date and TYER', () => {
  test('a file with only TYER reads it as the date', async t => {
    if (await skipUnless(t, BINS.ffmpeg)) return
    const f = await mp3WithFrames(3, [text(3, 'TYER', '1999')])
    const tags = await driver.readTags(f)
    assert.equal(tags.date, '1999')
    assert.equal(tags['name:tyer'], undefined)
  })

  test('multiple values in a v2.4 text frame are read as a list and written back', async t => {
    if (await skipUnless(t, BINS.ffmpeg)) return
    const f = await mp3WithFrames(4, [text(4, 'TPE1', 'One\0Two'), text(4, 'TOWN', 'A\0B')])
    const tags = await driver.readTags(f)
    assert.deepEqual(tags.artist, ['One', 'Two'])
    assert.deepEqual(tags['name:town'], ['A', 'B'])
    await driver.writeTags(f, { artist: ['One', 'Three'] })
    assert.deepEqual((await driver.readTags(f)).artist, ['One', 'Three'])
  })
})

describe('MP3: ID3v2.2', () => {
  test('a v2.2 tag is read, and written back as v2.3', async t => {
    if (await skipUnless(t, BINS.ffmpeg)) return
    const f = await mp3WithFrames(4, [])
    const v22 = (id: string, s: string) => {
      const body = Buffer.concat([Buffer.from([0]), latin1(s)])
      return Buffer.concat([latin1(id), Buffer.from([0, 0, body.length]), body])
    }
    const body = Buffer.concat([v22('TT2', 'Old Title'), v22('TP1', 'Old Artist')])
    const audio = (await readFile(f)).subarray(10 + 64)
    await writeFile(f, Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 2, 0, 0]), size4(body.length, 4), body, audio]))
    assert.deepEqual(await driver.readTags(f), { title: 'Old Title', artist: 'Old Artist' })
    await driver.writeTags(f, { title: 'New Title' })
    assert.equal((await rawFrames(f)).version, 3)
    assert.deepEqual(await driver.readTags(f), { title: 'New Title', artist: 'Old Artist' })
  })
})

// --- M4A ---

async function apAtoms(path: string): Promise<string> {
  const { stdout } = await execFileP(BINS.AtomicParsley, [path, '-t'])
  return stdout
}

describe('M4A: every text atom is a tag', () => {
  const newFile = async (t: { skip: (m: string) => void }) => {
    if (await skipUnless(t, BINS.ffmpeg, BINS.AtomicParsley)) return null
    const f = file('.m4a')
    await makeSilentM4a(f)
    await execFileP(BINS.AtomicParsley, [f,
      '--title', 'Title', '--description', 'Short', '--longdesc', 'Long description',
      '--TVShowName', 'Show', '--purchaseDate', '2020-01-01T00:00:00Z',
      '--sortOrder', 'album', 'Album, The', '--sortOrder', 'artist', 'Artist, The', '--sortOrder', 'name', 'Title, The',
      '--advisory', 'explicit', '--encodedBy', 'Encoder Person',
      '--rDNSatom', 'Other', 'name=Thing', 'domain=org.example',
      '--overWrite'])
    return f
  }

  test('unmapped atoms are read, each under its own key', async t => {
    const f = await newFile(t)
    if (!f) return
    const tags = await driver.readTags(f)
    assert.equal(tags.title, 'Title')
    assert.equal(tags['name:desc'], 'Short')
    assert.equal(tags['name:ldes'], 'Long description')
    assert.equal(tags['name:tvsh'], 'Show')
    assert.equal(tags['name:purd'], '2020-01-01T00:00:00Z')
    assert.equal(tags['name:soal'], 'Album, The')
    assert.equal(tags['name:soar'], 'Artist, The')
    assert.equal(tags['name:sonm'], 'Title, The')
    assert.equal(tags['name:©enc'], 'Encoder Person')
    assert.ok(tags['name:rtng'], 'rtng is shown')
    assert.equal(tags['name:----:org.example:thing'], 'Other')
  })

  test('writing back everything read changes no atom', async t => {
    const f = await newFile(t)
    if (!f) return
    const before = await apAtoms(f)
    await driver.writeTags(f, await driver.readTags(f))
    assert.equal(await apAtoms(f), before)
  })

  test('an unmapped atom can be edited and removed on its own', async t => {
    const f = await newFile(t)
    if (!f) return
    await driver.writeTags(f, {
      'name:soal': 'New Sort', 'name:desc': 'New short', 'name:©enc': 'Someone',
      'name:----:org.example:thing': 'Changed', 'name:soco': 'Composer, The',
    })
    let tags = await driver.readTags(f)
    assert.equal(tags['name:soal'], 'New Sort')
    assert.equal(tags['name:desc'], 'New short')
    assert.equal(tags['name:©enc'], 'Someone')
    assert.equal(tags['name:----:org.example:thing'], 'Changed')
    assert.equal(tags['name:soco'], 'Composer, The')
    assert.equal(tags['name:soar'], 'Artist, The')

    await driver.removeTags(f, ['name:soal', 'name:rtng', 'name:----:org.example:thing'])
    tags = await driver.readTags(f)
    assert.equal(tags['name:soal'], undefined)
    assert.equal(tags['name:rtng'], undefined)
    assert.equal(tags['name:----:org.example:thing'], undefined)
    assert.equal(tags['name:soar'], 'Artist, The')
    assert.equal(tags.title, 'Title')
  })

  test('an atom AtomicParsley cannot set is refused, not silently dropped', async t => {
    const f = await newFile(t)
    if (!f) return
    await assert.rejects(driver.writeTags(f, { 'name:rtng': 'Something else' }), /rtng/)
  })
})

// --- FLAC and OGG ---

for (const fmt of [
  { name: 'FLAC', ext: '.flac', make: makeSilentFlac, bins: [BINS.metaflac, BINS.ffmpeg],
    add: (p: string, c: string[]) => execFileP(BINS.metaflac, [...c.map(x => `--set-tag=${x}`), p]) },
  { name: 'OGG', ext: '.ogg', make: makeSilentOgg, bins: [BINS.vorbiscomment, BINS.ffmpeg],
    add: (p: string, c: string[]) => execFileP(BINS.vorbiscomment, ['-a', '-R', ...c.flatMap(x => ['-t', x]), p]) },
]) {
  test(`${fmt.name}: every comment is read, whatever its name`, async t => {
    if (await skipUnless(t, ...fmt.bins)) return
    const f = file(fmt.ext)
    await fmt.make(f)
    await fmt.add(f, ['TITLE=Title', 'ENCODED-BY=Someone', 'Weird Name=x', 'COMMENT=one', 'COMMENT=two', 'TOTALTRACKS=9', 'X_CUSTOM=y'])
    const tags = await driver.readTags(f)
    assert.equal(tags.title, 'Title')
    assert.equal(tags['encoded-by'], 'Someone')
    assert.equal(tags['weird name'], 'x')
    assert.deepEqual(tags.comment, ['one', 'two'])
    assert.equal(tags['name:totaltracks'], '9')
    assert.equal(tags.x_custom, 'y')
  })
}

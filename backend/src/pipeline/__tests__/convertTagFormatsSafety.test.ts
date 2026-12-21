// Data-safety cases for the tag format fix, from the review of #84: tag
// blocks that are not what their bytes first suggest (a damaged APEv2 size,
// "TAG" inside the audio), ID3v1 values never winning over full ones nor
// lost when ID3v1 is kept, every picture moved, frames moved under Picard's
// names or else the file skipped, lossless ID3 version changes, and files
// the conversion must not touch (symlinks resolved, read-only, hard links).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, stat, lstat, symlink, chmod, chown, link, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { BINS, execFileP, hasBin } from '../../__tests__/helpers.js'
import { convertTagFormats, planTagFormats, SKIPPED, type ConvertContext } from '../convertTagFormats.js'
import { normalizeTagFormats, setTagFormats } from '../../tagFormats.js'
import { BUILT_IN_KEY_TABLES, TagDrivers } from '../../drivers/index.js'
import { readTagLayout, buildId3v1, readId3v1, parseApe } from '../../drivers/tagBlocks.js'
import { parseId3, textFrame, describedFrame, langFrame, urlFrame, ownerFrame, readDescribed, type Id3Frame } from '../../drivers/id3Tag.js'
import { readId3Tags } from '../../drivers/id3Tags.js'
import { apeBlock, id3Tag } from '../../__tests__/tagFixtures.js'

const drivers = new TagDrivers({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment }, { keyTables: BUILT_IN_KEY_TABLES, batchFlac: false })
const bins = { metaflac: BINS.metaflac, flac: BINS.flac, ffmpeg: BINS.ffmpeg, vorbiscomment: BINS.vorbiscomment }
const ctx = (file: string, prefs: unknown = {}, extra: Partial<ConvertContext> = {}): ConvertContext => ({
  prefs: normalizeTagFormats(prefs), keys: BUILT_IN_KEY_TABLES, driver: drivers.for(file), bins, ...extra,
})
const K = BUILT_IN_KEY_TABLES.id3

const missingTools = async () => {
  for (const b of [BINS.ffmpeg, BINS.flac, BINS.metaflac, BINS.vorbiscomment]) if (!(await hasBin(b))) return `${b} not found`
  return null
}
const ff = (...args: string[]) => execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args])
const expectedOf = async (f: string) => { const s = await stat(f); return { size: s.size, mtime: Math.floor(s.mtimeMs / 1000) } }
const raw = (id: string, body: Buffer): Id3Frame => ({ id, flags: Buffer.alloc(2), stored: body, body })
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const vorbisOf = async (f: string) => (await execFileP(BINS.metaflac, ['--export-tags-to=-', f])).stdout

async function withDir(name: string, fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), `gt-tf-safety-${name}-`))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
async function makeMp3(dir: string, name: string, extra: string[] = []) {
  const f = join(dir, name)
  await ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame', '-b:a', '128k', '-id3v2_version', '0', ...extra, f)
  return f
}
async function makeFlac(dir: string, name: string) {
  const f = join(dir, name)
  await ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', f)
  await execFileP(BINS.metaflac, ['--remove-all-tags', f])
  return f
}
async function png(dir: string, color: string) {
  const p = join(dir, `${color}.png`)
  await ff('-f', 'lavfi', '-i', `color=c=${color}:s=8x8`, '-frames:v', '1', p)
  return readFile(p)
}
const apic = (type: number, desc: string, data: Buffer) =>
  raw('APIC', Buffer.concat([Buffer.from([0]), Buffer.from('image/png\0', 'latin1'), Buffer.from([type]), Buffer.from(`${desc}\0`, 'latin1'), data]))

/** The pictures of a FLAC file: type, description and data hash, from metaflac's listing. */
async function flacPictures(f: string): Promise<string[]> {
  const out = (await execFileP(BINS.metaflac, ['--list', '--block-type=PICTURE', f], { maxBuffer: 64 << 20 })).stdout
  const pics: string[] = []
  for (const block of out.split(/METADATA block #/).slice(1)) {
    // The block's type (6, PICTURE) comes first, then the picture's
    const type = [...block.matchAll(/type: (\d+)/g)][1][1]
    const desc = block.match(/description: (.*)/)![1]
    pics.push(`${type}:${desc}`)
  }
  return pics.sort()
}

// --- 1. Blocks at the end: only stripped when they are what they claim ---

test('MP3: an APEv2 footer whose size is too large is a problem, never stripped; the file is not touched', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('ape', async dir => {
    const audio = await readFile(await makeMp3(dir, 'p.mp3'))
    const ape = apeBlock([['Artist', 'X']])
    const footer = Buffer.from(ape.subarray(ape.length - 32))
    footer.writeUInt32LE(footer.readUInt32LE(12) + 40000, 12)
    footer.writeUInt32LE(0, 20) // and no header flag
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([audio, ape.subarray(32, ape.length - 32), footer]))
    const before = await readFile(f)
    const layout = (await readTagLayout(f))!
    assert.deepEqual(layout.blocks, [])
    assert.match(layout.problem!, /APEv2/)
    const plan = await planTagFormats(f, ctx(f))
    assert.match(plan.skipped!, /^Skipped: .*APEv2/)
    await convertTagFormats(f, await expectedOf(f), ctx(f)).catch(() => {})
    assert.ok((await readFile(f)).equals(before))
  })
})

test('APEv2: the header flag, header and footer, and the items must all agree', async () => {
  const ape = apeBlock([['Artist', 'X'], ['Title', 'Y']])
  assert.equal(parseApe(ape).problem, undefined)
  assert.deepEqual(parseApe(ape).items.map(i => i.key), ['Artist', 'Title'])
  // The footer says three items: one is missing
  const count = Buffer.from(ape); count.writeUInt32LE(3, ape.length - 32 + 16); count.writeUInt32LE(3, 16)
  assert.match(parseApe(count).problem!, /item/)
  // An item running past the end
  const long = Buffer.from(ape); long.writeUInt32LE(9999, 32)
  assert.match(parseApe(long).problem!, /item/)
  // Header and footer disagree
  const header = Buffer.from(ape); header.writeUInt32LE(header.readUInt32LE(12) + 4, 12)
  assert.match(parseApe(header).problem!, /header/)
})

test('Ogg and MP3: "TAG" 128 bytes from the end inside the audio is not an ID3v1 tag', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('tag', async dir => {
    const ogg = join(dir, 'a.ogg')
    await ff('-f', 'lavfi', '-i', 'anoisesrc=d=3', '-c:a', 'libvorbis', ogg)
    const mp3 = await makeMp3(dir, 'a.mp3', ['-id3v2_version', '4', '-metadata', 'title=Real'])
    for (const f of [ogg, mp3]) {
      const d = await readFile(f)
      d.write('TAG', d.length - 128, 'latin1')
      await writeFile(f, d)
      assert.deepEqual((await readTagLayout(f))!.blocks.filter(b => b.at === 'end'), [], f)
      await convertTagFormats(f, await expectedOf(f), ctx(f)).catch(() => {})
      assert.ok((await readFile(f)).equals(d), `${f} changed`)
    }
  })
})

test('a real ID3v1 tag after the audio is still found (MP3, FLAC, Ogg)', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v1', async dir => {
    const ogg = join(dir, 'a.ogg')
    await ff('-f', 'lavfi', '-i', 'anoisesrc=d=2', '-c:a', 'libvorbis', ogg)
    for (const f of [await makeMp3(dir, 'a.mp3'), await makeFlac(dir, 'a.flac'), ogg]) {
      await writeFile(f, Buffer.concat([await readFile(f), apeBlock([['Artist', 'A']]), buildId3v1({ title: 'x' }).bytes]))
      assert.deepEqual((await readTagLayout(f))!.blocks.map(b => b.kind), ['apev2', 'id3v1'], f)
    }
  })
})

// --- 2. ID3v1 never wins ---

test('ID3v1 never wins a conflict, whatever the setting; its cut-down copy of a value is the same value', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v1c', async dir => {
    const mp3 = join(dir, 'a.mp3')
    const tags = { title: '東京事変 – 群青日和', artist: 'Tokyo Jihen', genre: 'J-Rock', tracknumber: '03' }
    await writeFile(mp3, Buffer.concat([
      id3Tag(4, [textFrame(4, 'TIT2', [tags.title]), textFrame(4, 'TPE1', [tags.artist]), textFrame(4, 'TCON', [tags.genre]), textFrame(4, 'TRCK', ['03'])]),
      await readFile(await makeMp3(dir, 'p.mp3')), buildId3v1(tags).bytes,
    ]))
    const c = ctx(mp3, { conflict: 'other' })
    const plan = await planTagFormats(mp3, c)
    assert.deepEqual(plan.fields, [])
    await convertTagFormats(mp3, await expectedOf(mp3), c)
    const t2 = parseId3(await readFile(mp3))
    assert.equal(readId3Tags(t2.frames, t2.version, K).title, tags.title)

    const flac = await makeFlac(dir, 'b.flac')
    await execFileP(BINS.metaflac, ['--no-utf8-convert', '--set-tag=TITLE=Ελληνικά τραγούδια', '--set-tag=GENRE=Indie Rock; Shoegaze', flac])
    await writeFile(flac, Buffer.concat([await readFile(flac), buildId3v1({ title: 'A different title', genre: 'Rock' }).bytes]))
    const fplan = await planTagFormats(flac, ctx(flac, { conflict: 'other' }))
    // Listed, but the main tag's value stays
    assert.deepEqual(fplan.fields.map(f => [f.key, f.action]), [['title', 'keep'], ['genre', 'keep']])
    await convertTagFormats(flac, await expectedOf(flac), ctx(flac, { conflict: 'other' }))
    const after = await drivers.readTags(flac)
    assert.equal(after.title, 'Ελληνικά τραγούδια')
    assert.equal(after.genre, 'Indie Rock; Shoegaze')
  })
})

test('an ID3v1 genre of Blues (0) or Other (12) is not moved: it is what an empty genre byte reads as', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('g0', async dir => {
    const flac = await makeFlac(dir, 'a.flac')
    const v1 = buildId3v1({ title: 'T' }).bytes
    v1[127] = 0
    await writeFile(flac, Buffer.concat([await readFile(flac), v1]))
    const plan = await planTagFormats(flac, ctx(flac))
    assert.deepEqual(plan.fields.map(f => f.key), ['title'])
  })
})

// --- 3. ID3v1 kept: values only it holds are not lost ---

const v1Of = async (f: string) => { const d = await readFile(f); return readId3v1(d.subarray(d.length - 128)) }
async function mp3OnlyInV1(dir: string, name: string) {
  const f = join(dir, name)
  await writeFile(f, Buffer.concat([
    id3Tag(3, [textFrame(3, 'TIT2', ['Song'])]), await readFile(await makeMp3(dir, `p-${name}`)),
    buildId3v1({ title: 'Song', artist: 'Only In V1', album: 'V1 Album', genre: 'Jazz' }).bytes,
  ]))
  return f
}

test('MP3, ID3v1 kept: values only ID3v1 holds go into ID3v2 first, and the preview says so', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('keep', async dir => {
    const f = await mp3OnlyInV1(dir, 'a.mp3')
    const c = ctx(f, { mp3: { id3v2: 4, id3v1: 'keep' } })
    const plan = await planTagFormats(f, c)
    assert.deepEqual(plan.fields.map(x => [x.key, x.from, x.action]), [['artist', 'ID3v1', 'add'], ['album', 'ID3v1', 'add'], ['genre', 'ID3v1', 'add']])
    await convertTagFormats(f, await expectedOf(f), c)
    const tag = parseId3(await readFile(f))
    const v2 = readId3Tags(tag.frames, tag.version, K)
    assert.equal(v2.artist, 'Only In V1')
    assert.equal(v2.album, 'V1 Album')
    assert.equal((await v1Of(f)).artist, 'Only In V1')
  })
})

test('MP3, ID3v1 kept: an unrelated tag edit keeps the values only ID3v1 holds', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('keepw', async dir => {
    const f = await mp3OnlyInV1(dir, 'b.mp3')
    setTagFormats({ mp3: { id3v1: 'keep' } })
    try {
      await drivers.writeTags(f, { comment: 'hello' })
      assert.equal((await v1Of(f)).artist, 'Only In V1')
      assert.equal((await v1Of(f)).comment, 'hello')
      // A field the edit clears is cleared from ID3v1 too
      await drivers.writeTags(f, { album: '' })
      assert.equal((await v1Of(f)).album, undefined)
    } finally { setTagFormats(undefined) }
  })
})

test('MP3 tag writes never treat "TAG" inside the audio as an ID3v1 tag', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('keepa', async dir => {
    const f = await makeMp3(dir, 'a.mp3', ['-id3v2_version', '4', '-metadata', 'title=Real'])
    const d = await readFile(f)
    d.write('TAG', d.length - 128, 'latin1')
    await writeFile(f, d)
    const tail = d.subarray(d.length - 128)
    setTagFormats({ mp3: { id3v1: 'keep' } })
    try { await drivers.writeTags(f, { comment: 'x' }) } finally { setTagFormats(undefined) }
    const after = await readFile(f)
    assert.ok(after.subarray(after.length - 128).equals(tail), 'the last 128 audio bytes were overwritten')
  })
})

// --- 4. Every picture, with its description ---

test('FLAC: every picture in the ID3 tag is moved with its description, several of one type too', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('pic', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const [red, blue, green] = [await png(dir, 'red'), await png(dir, 'blue'), await png(dir, 'green')]
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['t']), apic(0, 'booklet p1', red), apic(0, 'booklet p2', blue), apic(3, 'front', green)]), await readFile(base)]))
    const plan = await planTagFormats(f, ctx(f))
    assert.deepEqual(plan.pictures.map(p => [p.pictureType, p.description, p.action]), [[0, 'booklet p1', 'add'], [0, 'booklet p2', 'add'], [3, 'front', 'add']])
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    assert.deepEqual(await flacPictures(f), ['0:booklet p1', '0:booklet p2', '3:front'])
  })
})

test('MP3: a picture moved from APEv2 never removes an APIC already there', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('mp3pic', async dir => {
    const [red, blue, green] = [await png(dir, 'red'), await png(dir, 'blue'), await png(dir, 'green')]
    const coverItem = (data: Buffer) => {
      const value = Buffer.concat([Buffer.from('cover.png\0', 'latin1'), data])
      const head = Buffer.alloc(8); head.writeUInt32LE(value.length, 0); head.writeUInt32LE(2, 4)
      return Buffer.concat([head, Buffer.from('Cover Art (Front)\0', 'latin1'), value])
    }
    const item = coverItem(green)
    const ape = apeBlock([])
    const withItem = (b: Buffer) => { const c = Buffer.from(b); c.writeUInt32LE(c.readUInt32LE(12) + item.length, 12); c.writeUInt32LE(1, 16); return c }
    const block = Buffer.concat([withItem(ape.subarray(0, 32)), item, withItem(ape.subarray(32))])
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([
      id3Tag(4, [textFrame(4, 'TIT2', ['t']), apic(3, 'front a', red), apic(3, 'front b', blue)]),
      await readFile(await makeMp3(dir, 'p.mp3')), block,
    ]))
    await convertTagFormats(f, await expectedOf(f), ctx(f, { conflict: 'other' }))
    const tag = parseId3(await readFile(f))
    const apics = tag.frames.filter(fr => fr.id === 'APIC').map(fr => fr.body!)
    assert.equal(apics.length, 3)
    for (const img of [red, blue, green]) assert.ok(apics.some(body => sha(body.subarray(body.length - img.length)) === sha(img)))
  })
})

// --- 5. Frames moved under Picard's names, or the file skipped ---

test('FLAC: a rich ID3v2.4 tag moves under Picard\'s Vorbis names; frames with no place make the file skipped', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('rich', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const movable = [
      textFrame(4, 'TIT2', ['T']), textFrame(4, 'TPE1', ['A1', 'A2']), textFrame(4, 'TSOP', ['Sort']), textFrame(4, 'TDOR', ['1999']),
      textFrame(4, 'TLAN', ['eng']), textFrame(4, 'TSST', ['Disc one']), textFrame(4, 'TENC', ['Someone']),
      urlFrame('WOAR', 'http://artist.example'),
      describedFrame(4, 'TXXX', 'Dup', 'one'), describedFrame(4, 'TXXX', 'Dup', 'two'),
      ownerFrame('UFID', 'http://musicbrainz.org', Buffer.from('rec-id')),
      raw('POPM', Buffer.from('me@x\0\xC8\0\0\0\x05', 'latin1')),
      // ReplayGain in RVA2: master volume -7.00 dB, as Quod Libet maps it
      raw('RVA2', Buffer.concat([Buffer.from('track\0'), Buffer.from([1, 0xf2, 0x00, 0])])),
    ]
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([id3Tag(4, movable), await readFile(base)]))
    const plan = await planTagFormats(f, ctx(f))
    assert.deepEqual(plan.notMoved, [])
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    const out = await vorbisOf(f)
    for (const line of ['ARTISTSORT=Sort', 'ORIGINALDATE=1999', 'LANGUAGE=eng', 'DISCSUBTITLE=Disc one', 'ENCODEDBY=Someone',
      'WEBSITE=http://artist.example', 'DUP=one', 'DUP=two', 'MUSICBRAINZ_TRACKID=rec-id', 'ARTIST=A1', 'ARTIST=A2',
      'REPLAYGAIN_TRACK_GAIN=-7.00 dB']) {
      assert.ok(out.split('\n').includes(line), `${line} missing in:\n${out}`)
    }

    const g = join(dir, 'b2.flac')
    const unmovable = [textFrame(4, 'TIT2', ['T']), raw('MCDI', Buffer.from([1, 2, 3])), raw('SYLT', Buffer.from('\x00eng\x02\x01\x00hi\x00\x00\x00\x00\x10', 'latin1'))]
    await writeFile(g, Buffer.concat([id3Tag(4, unmovable), await readFile(base)]))
    const before = await readFile(g)
    const gp = await planTagFormats(g, ctx(g))
    assert.deepEqual(gp.notMoved, ['MCDI (ID3v2.4)', 'SYLT (ID3v2.4)'])
    assert.ok(gp.skipped)
    await convertTagFormats(g, await expectedOf(g), ctx(g))
    assert.ok((await readFile(g)).equals(before))
  })
})

test('MP3: APEv2 items move to the ID3 frames Picard uses (ARTISTSORT to TSOP, Weblink to WOAR)', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('apeid3', async dir => {
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([
      await readFile(await makeMp3(dir, 'p.mp3')),
      apeBlock([['Title', 'T'], ['ARTISTSORT', 'Sort'], ['Weblink', 'http://w.example'], ['DiscSubtitle', 'Disc A'], ['Language', 'eng']]),
    ]))
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    const tag = parseId3(await readFile(f))
    const ids = tag.frames.map(fr => fr.id)
    for (const id of ['TIT2', 'TSOP', 'WOAR', 'TSST', 'TLAN']) assert.ok(ids.includes(id), `${id} missing: ${ids}`)
    assert.ok(!tag.frames.some(fr => fr.id === 'TXXX'), 'no TXXX for names that have a frame')
  })
})

test('a partly unreadable ID3 or APEv2 tag makes the file skipped, never deleted whole', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('bad', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const tag = id3Tag(3, [textFrame(3, 'TIT2', ['T']), textFrame(3, 'TPE1', ['A'])])
    // The second frame's size runs past the tag
    const broken = Buffer.from(tag)
    const second = broken.indexOf('TPE1', 10, 'latin1')
    broken.writeUInt32BE(0x7fff, second + 4)
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([broken, await readFile(base)]))
    const plan = await planTagFormats(f, ctx(f))
    assert.ok(plan.skipped || plan.problem, JSON.stringify(plan))
    const before = await readFile(f)
    await convertTagFormats(f, await expectedOf(f), ctx(f)).catch(() => {})
    assert.ok((await readFile(f)).equals(before))
  })
})

// --- 6. ID3 version changes ---

test('ID3v2.4 to 2.3: descriptions keep their case, the date goes where v2.3 holds it, every change is listed', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v23', async dir => {
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([id3Tag(4, [
      textFrame(4, 'TIT2', ['Title']), textFrame(4, 'TPE1', ['Artist A', 'Artist B']),
      textFrame(4, 'TDRC', ['2001-05-06']), textFrame(4, 'TDOR', ['1999']), textFrame(4, 'TDRL', ['2002-01-01']),
      textFrame(4, 'TSST', ['Disc subtitle']), textFrame(4, 'TMOO', ['Calm']), textFrame(4, 'TIPL', ['producer', 'Bob']), textFrame(4, 'TMCL', ['guitar', 'Jimi']),
      describedFrame(4, 'TXXX', 'My Field', 'x'), describedFrame(4, 'TXXX', 'MusicBrainz Artist Id', 'id1\0id2'),
      langFrame(4, 'COMM', 'eng', 'iTunSMPB', ' 0000'), describedFrame(4, 'WXXX', 'Bandcamp', 'http://x.example'),
    ]), await readFile(await makeMp3(dir, 'p.mp3'))]))
    const before = parseId3(await readFile(f))
    const tagsBefore = readId3Tags(before.frames, 4, K)
    const c = ctx(f, { mp3: { id3v2: 3 } })
    const plan = await planTagFormats(f, c)
    assert.equal(plan.skipped, undefined)
    const lossy = plan.lossy.join('\n')
    assert.match(lossy, /TPE1: 2 values joined into one with "\/": .*can't be split back/)
    assert.match(lossy, /TXXX:MusicBrainz Artist Id: 2 values joined/)
    for (const id of ['TDRL', 'TSST', 'TMOO', 'TIPL', 'TMCL']) assert.match(lossy, new RegExp(`${id} kept as it is`))
    await convertTagFormats(f, await expectedOf(f), c)
    const tag = parseId3(await readFile(f))
    assert.equal(tag.version, 3)
    const ids = tag.frames.map(fr => fr.id)
    for (const id of ['TYER', 'TDAT', 'TORY', 'TDRL', 'TSST', 'TMOO', 'TIPL', 'TMCL']) assert.ok(ids.includes(id), `${id} missing: ${ids}`)
    for (const id of ['TDRC', 'TDOR']) assert.ok(!ids.includes(id), `${id} still there`)
    const descs = tag.frames.filter(fr => fr.id === 'TXXX' || fr.id === 'WXXX').map(fr => readDescribed(fr.id, fr.body!).desc)
    for (const d of ['My Field', 'Bandcamp', 'MusicBrainz Artist Id']) assert.ok(descs.includes(d), `${d} missing: ${descs}`)
    const comm = tag.frames.find(fr => fr.id === 'COMM')!
    assert.ok(comm.body!.includes(Buffer.from('iTunSMPB', 'utf16le')) || comm.body!.includes(Buffer.from('iTunSMPB', 'latin1')), 'COMM description changed case')
    // Graffiti reads the same values back, multi-values joined as Picard writes them in 2.3
    const after = readId3Tags(tag.frames, 3, K)
    for (const [k, v] of Object.entries(tagsBefore)) {
      const want = (Array.isArray(v) ? v : [v]).join('/')
      const got = after[k.replace('name:tdor', 'name:tory')]
      assert.equal((Array.isArray(got) ? got : [got]).join('/'), want, k)
    }
  })
})

test('ID3v2.3 to 2.4: TYER/TDAT, TORY and IPLS become TDRC, TDOR and TIPL; frames 2.4 has no place for skip the file', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v24', async dir => {
    const audio = await readFile(await makeMp3(dir, 'p.mp3'))
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['T']), textFrame(3, 'TYER', ['2001']), textFrame(3, 'TDAT', ['0302']),
      textFrame(3, 'TORY', ['1999']), raw('IPLS', Buffer.from('\0producer\0Bob', 'latin1'))]), audio]))
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    const tag = parseId3(await readFile(f))
    assert.equal(tag.version, 4)
    assert.deepEqual(tag.frames.map(fr => fr.id).sort(), ['TDOR', 'TDRC', 'TIPL', 'TIT2'])
    assert.equal(readId3Tags(tag.frames, 4, K).date, '2001-02-03')

    const g = join(dir, 'b.mp3')
    await writeFile(g, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['T']), textFrame(3, 'TRDA', ['Feb 3rd']), raw('RVAD', Buffer.from([3, 16, 0, 1, 0, 1]))]), audio]))
    const plan = await planTagFormats(g, ctx(g))
    assert.deepEqual(plan.notMoved, ['TRDA (ID3v2.3)', 'RVAD (ID3v2.3)'])
    assert.ok(plan.skipped)
  })
})

// --- 8. Files the conversion must not touch, and links ---

async function dirtyFlac(dir: string, name: string) {
  const f = join(dir, name)
  const base = await makeFlac(dir, `base-${name}`)
  await writeFile(f, Buffer.concat([await readFile(base), buildId3v1({ title: 'x' }).bytes]))
  return f
}

test('a symlink is followed: the file it points to is converted and the link stays a link', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('sym', async dir => {
    await mkdir(join(dir, 'real')); await mkdir(join(dir, 'lib'))
    const target = await dirtyFlac(join(dir, 'real'), 't.flac')
    const l = join(dir, 'lib', 'l.flac')
    await symlink(target, l)
    await convertTagFormats(l, await expectedOf(l), ctx(l))
    assert.ok((await lstat(l)).isSymbolicLink())
    assert.deepEqual((await readTagLayout(target))!.blocks, [])
  })
})

test('read-only files and files with more than one hard link are skipped and left alone', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('ro', async dir => {
    const ro = await dirtyFlac(dir, 'ro.flac')
    await chmod(ro, 0o444)
    const before = await readFile(ro)
    // root may write anyway: the mode decides
    const roPlan = await convertTagFormats(ro, await expectedOf(ro), ctx(ro))
    assert.match(roPlan.skipped!, /read-only/)
    assert.ok((await readFile(ro)).equals(before))

    const h = await dirtyFlac(dir, 'h.flac')
    await link(h, join(dir, 'h2.flac'))
    const hBefore = await readFile(h)
    const hPlan = await convertTagFormats(h, await expectedOf(h), ctx(h))
    assert.match(hPlan.skipped!, /hard link/)
    assert.ok((await readFile(h)).equals(hBefore))
  })
})

test('the converted file keeps its owner and group', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  if (process.getuid?.() !== 0) return t.skip('needs root to give the file another owner')
  await withDir('own', async dir => {
    const f = await dirtyFlac(dir, 'o.flac')
    await chown(f, 1234, 2345)
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    const s = await stat(f)
    assert.deepEqual([s.uid, s.gid], [1234, 2345])
    assert.deepEqual((await readTagLayout(f))!.blocks, [])
  })
})

// --- 9. The plan confirmed is the plan carried out ---

test('a conversion refuses when the file or the plan differs from the preview the user confirmed', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('fp', async dir => {
    const f = await dirtyFlac(dir, 'a.flac')
    const plan = await planTagFormats(f, ctx(f))
    assert.match(plan.fingerprint, /^[0-9a-f]{64}$/)
    // Other settings: another plan
    assert.notEqual((await planTagFormats(f, ctx(f, { conflict: 'other' }))).fingerprint, plan.fingerprint)
    const before = await readFile(f)
    await assert.rejects(convertTagFormats(f, await expectedOf(f), ctx(f, {}, { fingerprint: 'f'.repeat(64) })), /changed since the preview/)
    assert.ok((await readFile(f)).equals(before))
    await convertTagFormats(f, await expectedOf(f), ctx(f, {}, { fingerprint: plan.fingerprint }))
    assert.deepEqual((await readTagLayout(f))!.blocks, [])
  })
})

// --- 11. Ogg ---

test('Ogg: only Vorbis and Opus streams are converted; others are refused', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('oggflac', async dir => {
    const f = join(dir, 'a.ogg')
    await ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'flac', '-f', 'ogg', f)
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['T'])]), await readFile(f)]))
    const plan = await planTagFormats(f, ctx(f))
    assert.match(plan.problem ?? '', /Vorbis or Opus/)
  })
})

// --- Second review: ID3v1 on ordinary saves, blocks that disagree, names ---

const tagCount = (d: Buffer) => { let n = 0; for (let i = d.length - 128; i >= 0 && d.toString('latin1', i, i + 3) === 'TAG'; i -= 128) n++; return n }

test('MP3: an end that shows "TAG" or an APEv2 footer but does not check out is a problem; saves never add or rebuild ID3v1 there', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v1stack', async dir => {
    const plain = await readFile(await makeMp3(dir, 'p.mp3'))
    // The last frame cut short (a cut download), then ID3v1
    const cut = join(dir, 'cut.mp3')
    await writeFile(cut, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Song'])]), plain.subarray(0, plain.length - 100), buildId3v1({ title: 'Song', artist: 'Old' }).bytes]))
    // Lyrics3v2 between the audio and ID3v1
    const body = 'IND0000210LYR00005hello'
    const lyr = Buffer.from(`LYRICSBEGIN${body}${String(11 + body.length).padStart(6, '0')}LYRICS200`, 'latin1')
    const lyrics = join(dir, 'lyrics.mp3')
    await writeFile(lyrics, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Song'])]), plain, lyr, buildId3v1({ title: 'Song' }).bytes]))
    for (const f of [cut, lyrics]) {
      const layout = (await readTagLayout(f))!
      assert.deepEqual(layout.blocks.map(b => b.kind), ['id3v2'])
      assert.ok(layout.problem, 'a clean layout without the ID3v1 tag at the end')
      const tail = (await readFile(f)).subarray(-300)
      setTagFormats({ mp3: { id3v1: 'write' } })
      try {
        await drivers.writeTags(f, { album: 'One' })
        await drivers.writeTags(f, { album: 'Two' })
      } finally { setTagFormats(undefined) }
      const after = await readFile(f)
      assert.equal(tagCount(after), 1, 'ID3v1 tags stacked up')
      assert.ok(after.subarray(-300).equals(tail), 'the bytes at the end changed')
      assert.equal((await drivers.readTags(f)).album, 'Two')
      // The conversion leaves such a file alone, and says why
      const plan = await planTagFormats(f, ctx(f, { mp3: { id3v1: 'write' } }))
      assert.match(plan.skipped!, /^Skipped: /)
      const before = await readFile(f)
      await convertTagFormats(f, await expectedOf(f), ctx(f, { mp3: { id3v1: 'write' } }))
      assert.ok((await readFile(f)).equals(before))
    }
  })
})

test('the tag format check reports an end that does not check out as a problem, not as a missing ID3v1 tag', async () => {
  const { trackHealth, healthPolicy } = await import('../health.js')
  const facts = (tagLayout: unknown) => ({ pictureTypes: [], probes: { structure: { size: 1, mtime: 1, at: 1, tagLayout } } })
  const policy = healthPolicy({ tagSettings: {}, tagFormats: { mp3: { id3v1: 'write' } } })
  const issue = (tagLayout: unknown) => trackHealth({}, facts(tagLayout) as never, policy).issues.find(i => i.key === 'tag_formats')?.detail
  assert.match(issue({ container: 'mp3', blocks: [{ kind: 'id3v2', at: 'start', version: 4 }] })!, /No ID3v1/)
  const detail = issue({ container: 'mp3', blocks: [{ kind: 'id3v2', at: 'start', version: 4 }], problem: 'the audio does not end where the tags at its end would start' })!
  assert.match(detail, /can't be told apart from the audio/)
  assert.doesNotMatch(detail, /No ID3v1/)
})

test('MP3, ID3v1 kept: a value only ID3v1 holds is still saved to ID3v2', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v1only', async dir => {
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Song'])]), await readFile(await makeMp3(dir, 'p.mp3')),
      buildId3v1({ title: 'Song', artist: 'Queen', date: '1975' }).bytes]))
    setTagFormats({ mp3: { id3v1: 'keep' } })
    try { await drivers.writeTags(f, { artist: 'Queen', date: '1975', album: 'ANATO' }) } finally { setTagFormats(undefined) }
    const tag = parseId3(await readFile(f))
    const v2 = readId3Tags(tag.frames, tag.version, K)
    assert.equal(v2.artist, 'Queen')
    assert.equal(v2.date, '1975')
    assert.equal((await v1Of(f)).album, 'ANATO')
  })
})

test('MP3, ID3v1 kept: an edit of other fields leaves the ID3v1 bytes as they are (text in other code pages too)', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v1bytes', async dir => {
    const v1 = buildId3v1({ title: 'x', genre: 'Rock', tracknumber: '4' }).bytes
    Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]).copy(v1, 3) // "Привет" in cp1251
    v1.fill(0, 9, 33)
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Привет'])]), await readFile(await makeMp3(dir, 'p.mp3')), v1]))
    setTagFormats({ mp3: { id3v1: 'keep' } })
    try {
      await drivers.writeTags(f, { mood: 'Happy' })
      assert.ok((await readFile(f)).subarray(-128).equals(v1), 'ID3v1 changed though only mood was edited')
      // A field written changes in ID3v1, and only that field
      await drivers.writeTags(f, { album: 'New' })
      const now = (await readFile(f)).subarray(-128)
      assert.equal(readId3v1(now).album, 'New')
      const expected = Buffer.from(v1); Buffer.from('New'.padEnd(30, '\0'), 'latin1').copy(expected, 63)
      assert.ok(now.equals(expected))
    } finally { setTagFormats(undefined) }
  })
})

test('MP3 conversion with ID3v1 kept: every ID3v1 change and conflict is listed; a value of its own it would lose skips the file', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v1list', async dir => {
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['Song']), textFrame(3, 'TPE1', ['Artist A'])]),
      await readFile(await makeMp3(dir, 'p.mp3')), buildId3v1({ title: 'Song', artist: 'Totally Different' }).bytes]))
    const c = ctx(f, { mp3: { id3v2: 4, id3v1: 'keep' } })
    const plan = await planTagFormats(f, c)
    assert.deepEqual(plan.fields.map(x => [x.key, x.from, x.action]), [['artist', 'ID3v1', 'keep']])
    assert.ok(plan.lossy.includes('ID3v1 artist "Totally Different" becomes "Artist A"'), plan.lossy.join('\n'))
    // Rebuilding ID3v1 from ID3v2 would destroy "Totally Different": data that can't be moved
    assert.deepEqual(plan.notMoved, ['artist "Totally Different" (ID3v1: the main tag holds "Artist A")'])
    assert.equal(plan.skipped, SKIPPED)
    const before = await readFile(f)
    await convertTagFormats(f, await expectedOf(f), c)
    assert.ok((await readFile(f)).equals(before))
    await convertTagFormats(f, await expectedOf(f), { ...c, allowLoss: true })
    assert.equal((await v1Of(f)).artist, 'Artist A')
  })
})

test('FLAC: when two tags being removed disagree, the losing value is listed and the file skipped', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('disagree', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['Title from ID3'])]), await readFile(base), apeBlock([['Title', 'Title from APE'], ['Album', 'Only APE']])]))
    const plan = await planTagFormats(f, ctx(f))
    assert.deepEqual(plan.fields.find(x => x.from === 'APEv2' && x.key === 'title'), { key: 'title', value: ['Title from APE'], from: 'APEv2', current: ['Title from ID3'], action: 'keep' })
    assert.equal(plan.notMoved.length, 1)
    assert.match(plan.notMoved[0], /^title "Title from APE" \(APEv2/)
    assert.equal(plan.skipped, SKIPPED)
    // RVA2 or POPM against a TXXX holding the same field
    const g = join(dir, 'g.flac')
    await writeFile(g, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['T']), describedFrame(4, 'TXXX', 'REPLAYGAIN_TRACK_GAIN', '-3.00 dB'),
      raw('RVA2', Buffer.concat([Buffer.from('track\0'), Buffer.from([1, 0xf2, 0x00, 0])]))]), await readFile(base)]))
    const gp = await planTagFormats(g, ctx(g))
    assert.equal(gp.notMoved.length, 1)
    assert.match(gp.notMoved[0], /^RVA2 \(REPLAYGAIN_TRACK_GAIN "-7\.00 dB" disagrees with "-3\.00 dB"\)/)
  })
})

test('the lesser losses are listed: an ID3v1 genre byte of 0, a picture already there under another description', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('lesser', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    await execFileP(BINS.metaflac, ['--set-tag=TITLE=Song', base])
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([await readFile(base), buildId3v1({ title: 'Song', genre: 'Blues' }).bytes]))
    const plan = await planTagFormats(f, ctx(f))
    assert.ok(plan.lossy.some(l => /^ID3v1 genre "Blues" not moved/.test(l)), plan.lossy.join('\n'))
    const red = await png(dir, 'red')
    const g = join(dir, 'g.flac')
    await writeFile(g, Buffer.concat([id3Tag(3, [apic(0, 'booklet page 1', red), apic(0, 'booklet page 1 (scan 2)', red)]), await readFile(base)]))
    const gp = await planTagFormats(g, ctx(g))
    assert.equal(gp.pictures.length, 1)
    assert.ok(gp.lossy.some(l => l.includes('"booklet page 1 (scan 2)"') && l.includes('"booklet page 1"')), gp.lossy.join('\n'))
  })
})

test('ID3v2.4 to 2.3: chapters (CHAP, CTOC) are not rewritten; the file is skipped', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('chap', async dir => {
    const sub = Buffer.concat([Buffer.from([3]), Buffer.from('Chapter one, a long title '.repeat(8), 'utf8')])
    const subHdr = Buffer.alloc(10); subHdr.write('TIT2', 0, 'latin1')
    const n = sub.length; subHdr[4] = (n >> 21) & 0x7f; subHdr[5] = (n >> 14) & 0x7f; subHdr[6] = (n >> 7) & 0x7f; subHdr[7] = n & 0x7f
    const chap = Buffer.concat([Buffer.from('ch0\0', 'latin1'), Buffer.from([0, 0, 0, 0, 0, 0, 0x0b, 0xb8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), subHdr, sub])
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Book']), raw('CHAP', chap)]), await readFile(await makeMp3(dir, 'p.mp3'))]))
    const before = await readFile(f)
    const c = ctx(f, { mp3: { id3v2: 3 } })
    const plan = await planTagFormats(f, c)
    assert.deepEqual(plan.notMoved, ['CHAP (ID3v2.4)'])
    assert.equal(plan.skipped, SKIPPED)
    await convertTagFormats(f, await expectedOf(f), c)
    assert.ok((await readFile(f)).equals(before))
  })
})

test('movement frames follow Picard: MVNM is MOVEMENTNAME, MVIN is MOVEMENT and MOVEMENTTOTAL, and back', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('movement', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Sym 5']), raw('MVNM', Buffer.from('\x00Allegro con brio', 'latin1')),
      raw('MVIN', Buffer.from('\x001/4', 'latin1')), textFrame(4, 'TOFN', ['orig.wav'])]), await readFile(base)]))
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    const lines = (await vorbisOf(f)).split('\n')
    for (const line of ['MOVEMENTNAME=Allegro con brio', 'MOVEMENT=1', 'MOVEMENTTOTAL=4', 'ORIGINALFILENAME=orig.wav']) assert.ok(lines.includes(line), `${line} missing: ${lines}`)

    const m = join(dir, 'a.mp3')
    await writeFile(m, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Sym 5'])]), await readFile(await makeMp3(dir, 'p.mp3')),
      apeBlock([['MOVEMENT', '2'], ['MOVEMENTTOTAL', '4'], ['MOVEMENTNAME', 'Andante']])]))
    await convertTagFormats(m, await expectedOf(m), ctx(m))
    const tag = parseId3(await readFile(m))
    const text = (id: string) => tag.frames.find(fr => fr.id === id)?.body!.subarray(1).toString('latin1').replace(/\0+$/, '')
    assert.equal(text('MVNM'), 'Andante')
    assert.equal(text('MVIN'), '2/4')
  })
})

test('FLAC: ID3 frames Picard does not move to Vorbis comments under their own name are not moved (GRP1, podcast frames, described COMM)', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('notvorbis', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Ep 1']), raw('GRP1', Buffer.from('\x00Group', 'latin1')), textFrame(4, 'TCAT', ['Tech']),
      langFrame(4, 'COMM', 'eng', 'iTunNORM', ' 0000')]), await readFile(base)]))
    const plan = await planTagFormats(f, ctx(f))
    assert.deepEqual([...plan.notMoved].sort(), ['COMM:ITUNNORM:ENG (ID3v2.4)', 'GRP1 (ID3v2.4)', 'TCAT (ID3v2.4)'])
    assert.equal(plan.skipped, SKIPPED)
  })
})

test('ID3v2.4 to 2.3: a COMM with several values keeps the first; the others are listed', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('comm', async dir => {
    const f = join(dir, 'a.mp3')
    const comm = raw('COMM', Buffer.concat([Buffer.from([3]), Buffer.from('eng', 'latin1'), Buffer.from('\0first\0second', 'utf8')]))
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Ελληνικά']), comm]), await readFile(await makeMp3(dir, 'p.mp3'))]))
    const plan = await planTagFormats(f, ctx(f, { mp3: { id3v2: 3 } }))
    assert.ok(plan.lossy.includes('COMM: 2 values, ID3v2.3 holds one; dropped: "second"'), plan.lossy.join('\n'))
  })
})

// --- Third review ---

test('MP3, ID3v1.0 with a 30-byte comment: writing the track never cuts the comment; what ID3v1 can\'t hold is a warning', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('v10', async dir => {
    const COMMENT = 'Ripped by someone, cd1 track!!'
    const plain = await readFile(await makeMp3(dir, 'p.mp3'))
    const v10 = () => { const b = buildId3v1({ title: 'Song', artist: 'Artist' }).bytes; b.fill(0, 97, 127); b.write(COMMENT, 97, 30, 'latin1'); return b }
    const cases: Array<[Id3Frame[], Record<string, string>]> = [
      [[textFrame(4, 'TIT2', ['Song'])], { tracknumber: '5' }],
      [[textFrame(4, 'TIT2', ['Song'])], { tracknumber: '300' }],
      [[textFrame(4, 'TIT2', ['Song']), textFrame(4, 'TRCK', ['5'])], { tracknumber: '' }],
    ]
    for (const [i, [frames, write]] of cases.entries()) {
      const f = join(dir, `${i}.mp3`)
      await writeFile(f, Buffer.concat([id3Tag(4, frames), plain, v10()]))
      setTagFormats({ mp3: { id3v1: 'keep' } })
      let notes: unknown
      try { notes = await drivers.writeTags(f, write) } finally { setTagFormats(undefined) }
      assert.equal((await v1Of(f)).comment, COMMENT, JSON.stringify(write))
      assert.equal((await drivers.readTags(f)).tracknumber, write.tracknumber || undefined)
      if (write.tracknumber) assert.deepEqual(notes, { warnings: [`ID3v1 can't hold tracknumber "${write.tracknumber}"`] })
    }
    // The tag writer passes the warning on
    const { updateTags } = await import('../../tagWriter.js')
    const g = join(dir, 'g.mp3')
    await writeFile(g, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', ['Song'])]), plain, v10()]))
    setTagFormats({ mp3: { id3v1: 'keep' } })
    try {
      const r = await updateTags(g, { tracknumber: '7' }, { source: 'tags', reason: 'Tags written', driver: drivers.for(g) })
      assert.deepEqual(r.warnings, ['ID3v1 can\'t hold tracknumber "7"'])
    } finally { setTagFormats(undefined) }
  })
})

test('ID3v1: the extra values of a field, a track number it can\'t hold, and genres given by number', async () => {
  const { patchId3v1 } = await import('../../drivers/tagBlocks.js')
  const base = buildId3v1({ title: 'Old title', artist: 'Old artist', tracknumber: '7', genre: 'Jazz' }).bytes
  assert.deepEqual(patchId3v1(base, { artist: ['A', 'B'] }, ['artist']).losses, [{ key: 'artist', value: 'A; B', stored: 'A' }])
  for (const track of ['0', 'A1', '300']) {
    const r = patchId3v1(base, { tracknumber: track }, ['tracknumber'])
    assert.deepEqual(r.losses, [{ key: 'tracknumber', value: track, stored: '' }], track)
  }
  assert.deepEqual(patchId3v1(base, { tracknumber: '3/12' }, ['tracknumber']).losses, [])
  for (const genre of ['(17)', '17']) {
    const r = buildId3v1({ genre })
    assert.equal(r.bytes[127], 17, genre)
    assert.deepEqual(r.losses, [])
  }
})

test('FLAC: a partly unreadable ID3 tag is moved not at all; the plan names everything that goes with it', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  await withDir('partial', async dir => {
    const base = await makeFlac(dir, 'b.flac')
    const red = await png(dir, 'red')
    const good = id3Tag(3, [textFrame(3, 'TIT2', ['Only here']), textFrame(3, 'TPE1', ['Artist only here']), apic(3, '', red)])
    // The same tag, with junk where the padding would be
    const body = Buffer.concat([good.subarray(10), Buffer.from('junk junk junk junk junk junk junk junk ', 'latin1')])
    const hdr = Buffer.from(good.subarray(0, 10)); const n = body.length
    hdr[6] = (n >> 21) & 0x7f; hdr[7] = (n >> 14) & 0x7f; hdr[8] = (n >> 7) & 0x7f; hdr[9] = n & 0x7f
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([hdr, body, await readFile(base)]))
    const plan = await planTagFormats(f, ctx(f, {}, { allowLoss: true }))
    assert.deepEqual(plan.fields, [])
    assert.deepEqual(plan.pictures, [])
    assert.equal(plan.notMoved.length, 1)
    assert.match(plan.notMoved[0], /^the whole ID3v2\.3 tag \(TIT2, TPE1, APIC\): part of it can't be read/)
    assert.equal((await planTagFormats(f, ctx(f))).skipped, SKIPPED)
  })
})

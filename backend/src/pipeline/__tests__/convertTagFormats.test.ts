// The tag format fix on real files: FLAC with an ID3v2 tag in front (text
// frames, TXXX, APIC, PRIV) and ID3v1 at the end, conflicting values, MP3
// version changes and APEv2, Ogg with ID3. Each conversion must leave the
// audio as it was, move every value, and remove the blocks; a failure before
// the replace must leave the original untouched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, readdir, rm, copyFile, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin } from '../../__tests__/helpers.js'
import { convertTagFormats, planTagFormats, type ConvertContext } from '../convertTagFormats.js'
import { normalizeTagFormats, type TagFormatPrefs } from '../../tagFormats.js'
import { BUILT_IN_KEY_TABLES, TagDrivers } from '../../drivers/index.js'
import { readTagLayout, buildId3v1, readId3v1 } from '../../drivers/tagBlocks.js'
import { parseId3, textFrame, describedFrame, type Id3Frame } from '../../drivers/id3Tag.js'
import { readId3Tags } from '../../drivers/id3Tags.js'
import { extractAllFlacArt } from '../../art.js'
import { apeBlock, id3Tag } from '../../__tests__/tagFixtures.js'

const drivers = new TagDrivers({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment }, { keyTables: BUILT_IN_KEY_TABLES, batchFlac: false })
const bins = { metaflac: BINS.metaflac, flac: BINS.flac, ffmpeg: BINS.ffmpeg, vorbiscomment: BINS.vorbiscomment }
const ctx = (file: string, prefs: unknown = {}): ConvertContext => ({
  prefs: normalizeTagFormats(prefs), keys: BUILT_IN_KEY_TABLES, driver: drivers.for(file), bins,
})

const missingTools = async () => {
  for (const b of [BINS.ffmpeg, BINS.flac, BINS.metaflac]) if (!(await hasBin(b))) return `${b} not found`
  return null
}

const ff = (...args: string[]) => execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args])
const md5Of = async (f: string) => (await execFileP(BINS.metaflac, ['--show-md5sum', f])).stdout.trim()
const pcm = async (f: string) => (await execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-i', f, '-map', '0:a', '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 64 << 20 })).stdout as Buffer
const expectedOf = async (f: string) => { const s = await stat(f); return { size: s.size, mtime: Math.floor(s.mtimeMs / 1000) } }

const apic = (type: number, data: Buffer): Id3Frame => {
  const body = Buffer.concat([Buffer.from([0]), Buffer.from('image/png\0', 'latin1'), Buffer.from([type, 0]), data])
  return { id: 'APIC', flags: Buffer.alloc(2), stored: body, body }
}
const priv = (): Id3Frame => { const b = Buffer.from('com.example\0secret'); return { id: 'PRIV', flags: Buffer.alloc(2), stored: b, body: b } }
const frame = (id: string, body: Buffer): Id3Frame => ({ id, flags: Buffer.alloc(2), stored: body, body })
/** POPM: an email, a rating 0-255 and a play counter. */
const popm = (email: string, rating: number, count?: number) => {
  const counter = count === undefined ? Buffer.alloc(0) : Buffer.alloc(4)
  if (count !== undefined) counter.writeUInt32BE(count)
  return frame('POPM', Buffer.concat([Buffer.from(`${email}\0`, 'latin1'), Buffer.from([rating]), counter]))
}
const pcnt = (count: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(count); return frame('PCNT', b) }

interface Made { dir: string; base: string; png: Buffer; dirty: string }

/**
 * A FLAC file (native TITLE) with an ID3v2.3 tag in front and an ID3v1 tag
 * at the end. Its ratings and play count (POPM) have a standard place in
 * Vorbis comments; extra frames (PRIV) don't.
 */
async function makeDirtyFlac(extra: Id3Frame[] = []): Promise<Made> {
  const dir = await mkdtemp(join(tmpdir(), 'gt-tagformats-'))
  const base = join(dir, 'base.flac')
  await ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', base)
  await execFileP(BINS.metaflac, ['--remove-all-tags', '--set-tag=TITLE=White Riot (Remastered)', base])
  const pngPath = join(dir, 'cover.png')
  await ff('-f', 'lavfi', '-i', 'color=c=red:s=8x8', '-frames:v', '1', pngPath)
  const png = await readFile(pngPath)
  const v2 = id3Tag(3, [
    textFrame(3, 'TIT2', ['White Riot']), textFrame(3, 'TPE1', ['The Clash']), textFrame(3, 'TALB', ['The Clash']),
    textFrame(3, 'TRCK', ['1/14']), describedFrame(3, 'TXXX', 'CUSTOM', 'custom value'), textFrame(3, 'TENC', ['some encoder']),
    apic(3, png), popm('users@musicbrainz.org', 204, 42), popm('', 255),
    ...extra,
  ])
  const v1 = buildId3v1({ title: 'White Riot', artist: 'The Clash', genre: 'Punk', date: '1977' }).bytes
  const dirty = join(dir, '1-01 White Riot.flac')
  await writeFile(dirty, Buffer.concat([v2, await readFile(base), v1]))
  return { dir, base, png, dirty }
}

const workFiles = async (dir: string) => (await readdir(dir)).filter(n => n.includes('.gt-work-'))

test('FLAC with ID3v2 and ID3v1: the preview lists the fields, the conflict and what is not moved', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    const plan = await planTagFormats(m.dirty, ctx(m.dirty))
    assert.deepEqual(plan.reasons, ['ID3v2.3 tag before the FLAC data', 'ID3v1 tag after the FLAC data'])
    assert.deepEqual(plan.remove, ['ID3v2.3', 'ID3v1'])
    const byKey = Object.fromEntries(plan.fields.map(f => [f.key, f]))
    assert.equal(byKey.artist.action, 'add')
    assert.equal(byKey.tracktotal.action, 'add')
    assert.equal(byKey.custom.action, 'add')
    assert.equal(byKey.encodedby.action, 'add')
    // ID3v1 adds what ID3v2 lacks (genre, date)
    assert.equal(byKey.genre.from, 'ID3v1')
    assert.equal(byKey.date.from, 'ID3v1')
    // The title is in both: the native one stays by default
    assert.deepEqual(byKey.title, { key: 'title', value: ['White Riot'], from: 'ID3v2.3', current: ['White Riot (Remastered)'], action: 'keep' })
    assert.deepEqual(plan.pictures.map(p => [p.pictureType, p.action]), [[3, 'add']])
    // Ratings and play counts go where Picard and Quod Libet keep them
    assert.deepEqual(byKey['rating:users@musicbrainz.org'].value, ['0.8'])
    assert.deepEqual(byKey['playcount:users@musicbrainz.org'].value, ['42'])
    assert.deepEqual(byKey.rating.value, ['1.0'])
    assert.deepEqual(plan.notMoved, [])
    assert.equal(plan.skipped, undefined)
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('FLAC with ID3v2 and ID3v1: converted, audio unchanged, every value moved, blocks gone', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    const before = await md5Of(m.base)
    await convertTagFormats(m.dirty, await expectedOf(m.dirty), ctx(m.dirty))
    const bytes = await readFile(m.dirty)
    assert.equal(bytes.toString('latin1', 0, 4), 'fLaC')
    assert.deepEqual((await readTagLayout(m.dirty))!.blocks, [])
    assert.equal(await md5Of(m.dirty), before)
    await execFileP(BINS.flac, ['-t', '-s', m.dirty])
    const tags = await drivers.readTags(m.dirty)
    assert.equal(tags.title, 'White Riot (Remastered)')
    assert.equal(tags.artist, 'The Clash')
    assert.equal(tags.album, 'The Clash')
    assert.equal(tags.tracknumber, '1')
    assert.equal(tags.tracktotal, '14')
    assert.equal(tags.custom, 'custom value')
    assert.equal(tags.encodedby, 'some encoder')
    assert.equal(tags.genre, 'Punk')
    assert.equal(tags.date, '1977')
    assert.equal(tags['rating:users@musicbrainz.org'], '0.8')
    assert.equal(tags['playcount:users@musicbrainz.org'], '42')
    const raw = (await execFileP(BINS.metaflac, ['--export-tags-to=-', m.dirty])).stdout
    assert.match(raw, /^RATING:users@musicbrainz\.org=0\.8$/im)
    assert.match(raw, /^PLAYCOUNT:users@musicbrainz\.org=42$/im)
    assert.match(raw, /^RATING=1\.0$/im)
    const art = await extractAllFlacArt(m.dirty)
    assert.equal(art.length, 1)
    assert.equal(art[0].pictureType, 3)
    assert.ok(art[0].data.equals(m.png))
    assert.deepEqual(await workFiles(m.dir), [])
    // Converted: nothing left to do
    assert.deepEqual((await planTagFormats(m.dirty, ctx(m.dirty))).reasons, [])
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('FLAC with data no Vorbis comment can hold: skipped by default, unchanged; converted only when its loss is accepted', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac([priv(), pcnt(7), frame('GEOB', Buffer.from('\0application/x-foo\0f.bin\0desc\0data'))])
  try {
    const original = await readFile(m.dirty)
    const plan = await planTagFormats(m.dirty, ctx(m.dirty))
    assert.deepEqual(plan.notMoved, ['PRIV (ID3v2.3)', 'GEOB (ID3v2.3)'])
    assert.equal(plan.skipped, "Skipped: has data that can't be moved")
    // PCNT has a place: playcount
    assert.deepEqual(plan.fields.find(f => f.key === 'playcount')!.value, ['7'])
    const done = await convertTagFormats(m.dirty, await expectedOf(m.dirty), ctx(m.dirty))
    assert.equal(done.skipped, "Skipped: has data that can't be moved")
    assert.ok((await readFile(m.dirty)).equals(original), 'a skipped file is not touched')
    assert.deepEqual(await workFiles(m.dir), [])

    const lossy = { ...ctx(m.dirty), allowLoss: true }
    assert.equal((await planTagFormats(m.dirty, lossy)).skipped, undefined)
    const converted = await convertTagFormats(m.dirty, await expectedOf(m.dirty), lossy)
    assert.deepEqual(converted.notMoved, ['PRIV (ID3v2.3)', 'GEOB (ID3v2.3)'])
    assert.deepEqual((await readTagLayout(m.dirty))!.blocks, [])
    assert.equal((await drivers.readTags(m.dirty)).playcount, '7')
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('APEv2 items that are not text are unmovable too', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    // A binary APE item (flag bits 1) after the FLAC data
    const value = Buffer.from([1, 2, 3])
    const head = Buffer.alloc(8); head.writeUInt32LE(value.length, 0); head.writeUInt32LE(2, 4)
    const body = Buffer.concat([head, Buffer.from('Blob\0', 'latin1'), value])
    const ape = apeBlock([['Artist', 'A']])
    const footer = ape.subarray(ape.length - 32)
    const withBlob = (b: Buffer) => { const c = Buffer.from(b); c.writeUInt32LE(c.readUInt32LE(12) + body.length, 12); c.writeUInt32LE(2, 16); return c }
    const block = Buffer.concat([withBlob(ape.subarray(0, 32)), ape.subarray(32, ape.length - 32), body, withBlob(footer)])
    const flac = await readFile(m.base)
    await writeFile(m.dirty, Buffer.concat([flac, block]))
    const plan = await planTagFormats(m.dirty, ctx(m.dirty))
    assert.deepEqual(plan.notMoved, ['Blob (APEv2)'])
    assert.equal(plan.skipped, "Skipped: has data that can't be moved")
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('FLAC: with "use the other value", the ID3 title replaces the native one', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    const plan = await convertTagFormats(m.dirty, await expectedOf(m.dirty), ctx(m.dirty, { conflict: 'other' }))
    assert.equal(plan.fields.find(f => f.key === 'title')!.action, 'replace')
    assert.equal((await drivers.readTags(m.dirty)).title, 'White Riot')
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('FLAC: ID3 kept when the preference says so', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    assert.deepEqual((await planTagFormats(m.dirty, ctx(m.dirty, { flac: { other: 'keep' } }))).reasons, [])
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('a failure between writing and replacing leaves the original as it was, and no work file', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    const original = await readFile(m.dirty)
    let seenWork = ''
    await assert.rejects(convertTagFormats(m.dirty, await expectedOf(m.dirty), ctx(m.dirty), {
      beforeReplace: async work => {
        seenWork = work
        // The work file is complete and checked by now
        assert.equal((await readFile(work)).toString('latin1', 0, 4), 'fLaC')
        throw new Error('power cut')
      },
    }), /power cut/)
    assert.ok(seenWork.includes('.gt-work-'))
    assert.ok((await readFile(m.dirty)).equals(original))
    assert.deepEqual(await workFiles(m.dir), [])
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('the original changing while the work file is written: refused, original kept', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    const expected = await expectedOf(m.dirty)
    // A file changed since the scan is refused before anything is written
    await assert.rejects(convertTagFormats(m.dirty, { ...expected, size: expected.size + 1 }, ctx(m.dirty)), /changed since it was scanned/)
    // A change during the work: the check before the rename catches it
    const original = await readFile(m.dirty)
    const ctxSlow = ctx(m.dirty)
    const realWrite = ctxSlow.driver.writeTags.bind(ctxSlow.driver)
    ctxSlow.driver = Object.assign(Object.create(Object.getPrototypeOf(ctxSlow.driver)), ctxSlow.driver, {
      writeTags: async (work: string, tags: Record<string, string | string[]>) => {
        await realWrite(work, tags)
        // Someone else writes the original meanwhile
        await utimes(m.dirty, new Date(), new Date(Date.now() + 5000))
      },
    })
    await assert.rejects(convertTagFormats(m.dirty, expected, ctxSlow), /changed while it was converted/)
    assert.ok((await readFile(m.dirty)).equals(original))
    assert.deepEqual(await workFiles(m.dir), [])
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

test('a work file whose audio differs is never put in place', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const m = await makeDirtyFlac()
  try {
    const original = await readFile(m.dirty)
    const c = ctx(m.dirty)
    const realWrite = c.driver.writeTags.bind(c.driver)
    c.driver = Object.assign(Object.create(Object.getPrototypeOf(c.driver)), c.driver, {
      writeTags: async (work: string, tags: Record<string, string | string[]>) => {
        await realWrite(work, tags)
        // A bug that damages the audio in the work file
        const b = await readFile(work)
        b[b.length - 100] ^= 0xff
        await writeFile(work, b)
      },
    })
    await assert.rejects(convertTagFormats(m.dirty, await expectedOf(m.dirty), c), /audio frames differ/)
    assert.ok((await readFile(m.dirty)).equals(original))
    assert.deepEqual(await workFiles(m.dir), [])
  } finally { await rm(m.dir, { recursive: true, force: true }) }
})

async function makeMp3(dir: string, name: string): Promise<string> {
  const f = join(dir, name)
  await ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libmp3lame', '-b:a', '128k', '-id3v2_version', '0', '-write_xing', '0', f)
  return f
}

/** The MP3 audio frames: after the ID3v2 tag, before any tag at the end. */
async function mp3Audio(f: string): Promise<Buffer> {
  const layout = (await readTagLayout(f))!
  const start = Math.max(0, ...layout.blocks.filter(b => b.at === 'start').map(b => b.end))
  const end = Math.min(layout.size, ...layout.blocks.filter(b => b.at === 'end').map(b => b.start))
  return (await readFile(f)).subarray(start, end)
}

test('MP3: ID3v2.3, APEv2 and ID3v1 become one ID3v2.4 tag; the audio frames are the same bytes', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const dir = await mkdtemp(join(tmpdir(), 'gt-tagformats-mp3-'))
  try {
    const plain = await makeMp3(dir, 'plain.mp3')
    const audio = await readFile(plain)
    const f = join(dir, 'a.mp3')
    await writeFile(f, Buffer.concat([
      id3Tag(3, [textFrame(3, 'TIT2', ['Title']), textFrame(3, 'TYER', ['1979']), priv()]),
      audio,
      apeBlock([['Artist', 'Ape Artist'], ['Album', 'Ape Album'], ['Title', 'Ape Title']]),
      buildId3v1({ title: 'Ape Title', comment: 'v1 comment' }).bytes,
    ]))
    const audioBefore = await mp3Audio(f)
    const plan = await convertTagFormats(f, await expectedOf(f), ctx(f))
    assert.deepEqual(plan.remove, ['APEv2', 'ID3v1'])
    assert.equal(plan.id3v2Version, 4)
    assert.deepEqual(plan.fields.find(x => x.key === 'title')!.action, 'keep')
    const layout = (await readTagLayout(f))!
    assert.deepEqual(layout.blocks.map(b => [b.kind, b.version]), [['id3v2', 4]])
    assert.ok((await mp3Audio(f)).equals(audioBefore))
    const tag = parseId3(await readFile(f))
    const tags = readId3Tags(tag.frames, tag.version, BUILT_IN_KEY_TABLES.id3)
    assert.equal(tags.title, 'Title')
    assert.equal(tags.date, '1979')
    assert.equal(tags.artist, 'Ape Artist')
    assert.equal(tags.album, 'Ape Album')
    assert.equal(tags.comment, 'v1 comment')
    // Binary frames come along in the new version
    assert.ok(tag.frames.some(fr => fr.id === 'PRIV'))
    assert.deepEqual(await workFiles(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('MP3 for an old player: ID3v2.4 becomes 2.3 with an ID3v1 tag, and the preview says what ID3v1 cuts', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const dir = await mkdtemp(join(tmpdir(), 'gt-tagformats-mp3-'))
  try {
    const plain = await makeMp3(dir, 'plain.mp3')
    const f = join(dir, 'b.mp3')
    const long = 'A Title Much Longer Than Thirty Characters'
    await writeFile(f, Buffer.concat([id3Tag(4, [textFrame(4, 'TIT2', [long]), textFrame(4, 'TDRC', ['1980-12-12'])]), await readFile(plain)]))
    const audioBefore = await mp3Audio(f)
    const prefs: Partial<TagFormatPrefs> = { mp3: { id3v2: 3, id3v1: 'write', apev2: 'remove' } }
    const preview = await planTagFormats(f, ctx(f, prefs))
    assert.equal(preview.id3v1, 'add')
    assert.deepEqual(preview.id3v1Losses.map(l => l.key), ['title', 'date'])
    await convertTagFormats(f, await expectedOf(f), ctx(f, prefs))
    const layout = (await readTagLayout(f))!
    assert.deepEqual(layout.blocks.map(b => [b.kind, b.version]), [['id3v2', 3], ['id3v1', undefined]])
    assert.ok((await mp3Audio(f)).equals(audioBefore))
    const bytes = await readFile(f)
    assert.equal(readId3v1(bytes.subarray(bytes.length - 128)).title, long.slice(0, 30))
    const tag = parseId3(bytes)
    assert.equal(readId3Tags(tag.frames, 3, BUILT_IN_KEY_TABLES.id3).date, '1980-12-12')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Ogg with an ID3v2 tag in front: stripped, the values moved, the audio packets the same', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  if (!(await hasBin(BINS.vorbiscomment))) return t.skip('vorbiscomment not found')
  const dir = await mkdtemp(join(tmpdir(), 'gt-tagformats-ogg-'))
  try {
    const plain = join(dir, 'plain.ogg')
    await ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libvorbis', plain)
    const f = join(dir, 'a.ogg')
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TPE1', ['Ogg Artist'])]), await readFile(plain)]))
    const plainPcm = await pcm(plain)
    await convertTagFormats(f, await expectedOf(f), ctx(f))
    assert.equal((await readFile(f)).toString('latin1', 0, 4), 'OggS')
    // ffmpeg trims the end by the header pages' granules, which vorbiscomment
    // rewrites: the samples it gives are the same, up to that trim
    const after = await pcm(f)
    assert.ok(after.length > plainPcm.length - 4096 && plainPcm.subarray(0, after.length).equals(after.subarray(0, plainPcm.length)))
    assert.equal((await drivers.readTags(f)).artist, 'Ogg Artist')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('MP3 tag writes follow the preference: a new tag in the preferred version, ID3v1 when wanted', async t => {
  const why = await missingTools(); if (why) return t.skip(why)
  const { setTagFormats } = await import('../../tagFormats.js')
  const dir = await mkdtemp(join(tmpdir(), 'gt-tagformats-write-'))
  try {
    const f = await makeMp3(dir, 'w.mp3')
    const g = join(dir, 'x.mp3')
    await copyFile(f, g)
    setTagFormats({ mp3: { id3v2: 3, id3v1: 'write' } })
    await drivers.writeTags(f, { title: 'New', artist: 'Someone' })
    const layout = (await readTagLayout(f))!
    assert.deepEqual(layout.blocks.map(b => [b.kind, b.version]), [['id3v2', 3], ['id3v1', undefined]])
    const bytes = await readFile(f)
    assert.equal(readId3v1(bytes.subarray(bytes.length - 128)).artist, 'Someone')
    // A second write brings the ID3v1 tag up to date, and adds no second one
    await drivers.writeTags(f, { artist: 'Other' })
    const again = await readFile(f)
    assert.equal(readId3v1(again.subarray(again.length - 128)).artist, 'Other')
    assert.equal((await readTagLayout(f))!.blocks.length, 2)
    setTagFormats(undefined)
    await drivers.writeTags(g, { title: 'New' })
    assert.deepEqual((await readTagLayout(g))!.blocks.map(b => [b.kind, b.version]), [['id3v2', 4]])
  } finally {
    setTagFormats(undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

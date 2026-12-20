// Per-format keys: a tag stored under different names in different formats
// (FLAC MYTAG, MP3 TXXX:My Tag) read as one key, and written back to each
// file's own name. Real files in all four formats, checked with each
// format's own tools where it matters.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentM4a, makeSilentMp3, makeSilentOgg } from '../../__tests__/helpers.js'
import { BUILT_IN_KEY_TABLES, TagDrivers } from '../index.js'
import { buildKeyTables, formatKeyProblem, keyFormatOf, parseFormatKey, rekeyStoredTags, type KeyFormat, type KeyTables } from '../keyTables.js'
import { buildId3File, describedFrame, parseId3, readDescribed, readText, textFrame } from '../id3Tag.js'

const UTF8 = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
const bins = { metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley }

// MYTAG in FLAC and OGG (its own name), TXXX:My Tag in MP3, ----:My Tag in M4A
const MAPPED = buildKeyTables(BUILT_IN_KEY_TABLES, [
  { key: 'mytag', format: 'id3', name: 'TXXX:My Tag' },
  { key: 'mytag', format: 'mp4', name: 'My Tag' },
])
const builtIn = new TagDrivers(bins, { keyTables: BUILT_IN_KEY_TABLES })
const mapped = new TagDrivers(bins, { keyTables: MAPPED })

let dir: string
before(async () => { dir = await mkdtemp(join(tmpdir(), 'gt-keytables-')) })
after(async () => { await rm(dir, { recursive: true, force: true }) })
let n = 0

// --- Making files with tags as other software writes them ---

async function flac(comments: string[]): Promise<string> {
  const f = join(dir, `t${n++}.flac`)
  await makeSilentFlac(f)
  await execFileP(BINS.metaflac, ['--remove-all-tags', ...comments.map(c => `--set-tag=${c}`), f], { env: UTF8 })
  return f
}
async function ogg(comments: string[]): Promise<string> {
  const f = join(dir, `t${n++}.ogg`)
  await makeSilentOgg(f)
  await execFileP(BINS.vorbiscomment, ['-w', '-R', ...comments.flatMap(c => ['-t', c]), f])
  return f
}
async function mp3(frames: Array<[string, string, string?]>): Promise<string> {
  const f = join(dir, `t${n++}.mp3`)
  await makeSilentMp3(f)
  const file = await readFile(f)
  const tag = parseId3(file)
  tag.frames = frames.map(([id, a, b]) => id === 'TXXX' ? describedFrame(tag.version, 'TXXX', a, b!) : textFrame(tag.version, id, [a]))
  await writeFile(f, buildId3File(file, tag))
  return f
}
async function m4a(freeform: Array<[string, string]>): Promise<string> {
  const f = join(dir, `t${n++}.m4a`)
  await makeSilentM4a(f)
  await execFileP(BINS.AtomicParsley, [f, ...freeform.flatMap(([name, v]) => ['--rDNSatom', v, `name=${name}`, 'domain=com.apple.iTunes']), '--overWrite'])
  return f
}

// --- Reading them with each format's own tools ---

const flacComments = async (f: string) => (await execFileP(BINS.metaflac, ['--export-tags-to=-', f], { env: UTF8 })).stdout.trim().split('\n')
const oggComments = async (f: string) => (await execFileP(BINS.vorbiscomment, ['-l', '-R', f])).stdout.trim().split('\n')
const mp3Txxx = async (f: string) => parseId3(await readFile(f)).frames.filter(x => x.id === 'TXXX').map(x => readDescribed('TXXX', x.body!))
const mp3Text = async (f: string, id: string) => parseId3(await readFile(f)).frames.filter(x => x.id === id).map(x => readText(x.body!))
const m4aAtoms = async (f: string) => (await execFileP(BINS.AtomicParsley, [f, '-t'])).stdout

async function haveTools(t: { skip: (m: string) => void }): Promise<boolean> {
  for (const b of [BINS.ffmpeg, BINS.metaflac, BINS.vorbiscomment, BINS.AtomicParsley]) {
    if (!(await hasBin(b))) { t.skip(`${b} required`); return false }
  }
  return true
}

const format = (f: string): KeyFormat => keyFormatOf(f.slice(f.lastIndexOf('.') + 1))!

/** Reading with one table and moving the keys to another gives what reading with the other gives. */
async function assertRekeys(f: string, from: KeyTables, to: KeyTables) {
  const fromDrivers = new TagDrivers(bins, { keyTables: from })
  const toDrivers = new TagDrivers(bins, { keyTables: to })
  assert.deepEqual(rekeyStoredTags(await fromDrivers.readTags(f), format(f), from, to), await toDrivers.readTags(f), f)
}

describe('a tag mapped across formats', () => {
  test('reads as one key in all four formats', async t => {
    if (!(await haveTools(t))) return
    const files = [
      await flac(['MYTAG=flac value']),
      await ogg(['MYTAG=ogg value']),
      await mp3([['TXXX', 'My Tag', 'mp3 value']]),
      await m4a([['My Tag', 'm4a value']]),
    ]
    const read = await Promise.all(files.map(f => mapped.readTags(f)))
    assert.deepEqual(read.map(r => r.mytag), ['flac value', 'ogg value', 'mp3 value', 'm4a value'])
    for (const r of read) assert.equal(r['my tag'], undefined)
  })

  test('unmapped, the same files hold two tags', async t => {
    if (!(await haveTools(t))) return
    const f1 = await flac(['MYTAG=a'])
    const f2 = await mp3([['TXXX', 'My Tag', 'b']])
    const f3 = await m4a([['My Tag', 'c']])
    assert.deepEqual(await builtIn.readTags(f1), { mytag: 'a' })
    assert.deepEqual(await builtIn.readTags(f2), { 'my tag': 'b' })
    assert.equal((await builtIn.readTags(f3))['my tag'], 'c')
  })

  test("a write goes to each file's own name for the key", async t => {
    if (!(await haveTools(t))) return
    const [f1, f2, f3, f4] = [await flac(['MYTAG=a']), await ogg(['MYTAG=a']), await mp3([['TXXX', 'My Tag', 'a']]), await m4a([['My Tag', 'a']])]
    for (const f of [f1, f2, f3, f4]) await mapped.writeTags(f, { mytag: 'new' })
    assert.deepEqual(await flacComments(f1), ['MYTAG=new'])
    assert.deepEqual(await oggComments(f2), ['MYTAG=new'])
    assert.deepEqual(await mp3Txxx(f3), [{ desc: 'My Tag', value: 'new' }])
    const atoms = await m4aAtoms(f4)
    assert.match(atoms, /\[com\.apple\.iTunes;My Tag\] contains: new/)
    assert.doesNotMatch(atoms, /;MYTAG\]/)
    // A file that has no value yet gets the mapped name too
    const empty = await mp3([])
    await mapped.writeTags(empty, { mytag: 'x' })
    assert.deepEqual(await mp3Txxx(empty), [{ desc: 'My Tag', value: 'x' }])
  })

  test('a file with values under both names shows both, and a write leaves the other name alone', async t => {
    if (!(await haveTools(t))) return
    const f = await mp3([['TXXX', 'MYTAG', 'old name'], ['TXXX', 'My Tag', 'mapped name']])
    assert.deepEqual(await mapped.readTags(f), { mytag: 'mapped name', 'name:mytag': 'old name' })
    await mapped.writeTags(f, { mytag: 'changed' })
    assert.deepEqual(await mp3Txxx(f), [{ desc: 'MYTAG', value: 'old name' }, { desc: 'My Tag', value: 'changed' }])
    assert.deepEqual(await builtIn.readTags(f), { mytag: 'old name', 'my tag': 'changed' })

    const g = await m4a([['MYTAG', 'old name'], ['My Tag', 'mapped name']])
    const read = await mapped.readTags(g)
    assert.equal(read.mytag, 'mapped name')
    assert.equal(read['name:mytag'], 'old name')
    await mapped.writeTags(g, { mytag: 'changed' })
    assert.match(await m4aAtoms(g), /;MYTAG\] contains: old name/)
  })

  test('a built-in tag can be read from another name: MP3 TXXX:MOOD as Mood', async t => {
    if (!(await haveTools(t))) return
    const tables = buildKeyTables(BUILT_IN_KEY_TABLES, [{ key: 'mood', format: 'id3', name: 'TXXX:MOOD' }])
    const drivers = new TagDrivers(bins, { keyTables: tables })
    const f = await mp3([['TMOO', 'from TMOO'], ['TXXX', 'MOOD', 'from TXXX']])
    assert.deepEqual(await builtIn.readTags(f), { mood: 'from TMOO', 'name:mood': 'from TXXX' })
    assert.deepEqual(await drivers.readTags(f), { mood: 'from TXXX', 'name:tmoo': 'from TMOO' })
    await drivers.writeTags(f, { mood: 'Calm' })
    assert.deepEqual(await mp3Txxx(f), [{ desc: 'MOOD', value: 'Calm' }])
    assert.deepEqual(await mp3Text(f, 'TMOO'), ['from TMOO'])
    // FLAC MOOD is Mood with both tables
    const g = await flac(['MOOD=Happy'])
    assert.deepEqual(await drivers.readTags(g), { mood: 'Happy' })
    await assertRekeys(f, BUILT_IN_KEY_TABLES, tables)
    await assertRekeys(f, tables, BUILT_IN_KEY_TABLES)
  })

  test('stored tags move to a new table as a re-read would key them, and back', async t => {
    if (!(await haveTools(t))) return
    const files = [
      await flac(['MYTAG=a', 'MY TAG=b', 'TITLE=t', 'MUSICBRAINZ_RECORDINGID=x']),
      await ogg(['MYTAG=a', 'OTHER=o']),
      await mp3([['TXXX', 'MYTAG', 'a'], ['TXXX', 'My Tag', 'b'], ['TIT2', 't'], ['TENC', 'e'], ['TXXX', 'LYRICS', 'l']]),
      await m4a([['MYTAG', 'a'], ['My Tag', 'b'], ['LYRICS', 'l']]),
    ]
    const other = buildKeyTables(BUILT_IN_KEY_TABLES, [
      { key: 'mytag', format: 'vorbis', name: 'MY TAG' },
      { key: 'mood', format: 'id3', name: 'TENC' },
      { key: 'newtag', format: 'mp4', name: 'MYTAG' },
    ])
    for (const f of files) {
      await assertRekeys(f, BUILT_IN_KEY_TABLES, MAPPED)
      await assertRekeys(f, MAPPED, BUILT_IN_KEY_TABLES)
      await assertRekeys(f, MAPPED, other)
      await assertRekeys(f, other, BUILT_IN_KEY_TABLES)
    }
  })
})

describe('per-format key names', () => {
  test('no mappings gives the built-in tables, entry for entry', () => {
    const tables = buildKeyTables(BUILT_IN_KEY_TABLES, [])
    for (const f of ['vorbis', 'id3', 'mp4'] as const) assert.deepEqual(tables[f].entries, BUILT_IN_KEY_TABLES[f].entries)
  })

  test('names are read in each format\'s own form', () => {
    assert.deepEqual(parseFormatKey('vorbis', 'my tag'), { spec: ['MY TAG'] })
    assert.deepEqual(parseFormatKey('id3', 'TXXX:My Tag'), { spec: { kind: 'txxx', desc: 'My Tag' } })
    assert.deepEqual(parseFormatKey('id3', 'tmoo'), { spec: { kind: 'text', id: 'TMOO' } })
    assert.deepEqual(parseFormatKey('mp4', '----:com.apple.iTunes:My Tag'), { spec: { kind: 'freeform', name: 'My Tag' } })
    assert.ok('error' in parseFormatKey('vorbis', 'A=B'))
    assert.ok('error' in parseFormatKey('id3', 'TRCK'))
    assert.ok('error' in parseFormatKey('id3', 'My Tag'))
    assert.ok('error' in parseFormatKey('mp4', ''))
  })

  test('a name that holds another key, or a key stored its own way, is refused', () => {
    const t = BUILT_IN_KEY_TABLES
    assert.match(formatKeyProblem(t, 'mytag', 'vorbis', 'MOOD')!, /"mood"/)
    assert.match(formatKeyProblem(t, 'mytag', 'id3', 'TMOO')!, /"mood"/)
    assert.match(formatKeyProblem(t, 'mytag', 'id3', 'TXXX:catalognumber')!, /"catalognumber"/)
    assert.match(formatKeyProblem(t, 'mytag', 'id3', 'TYER')!, /TXXX/)
    assert.match(formatKeyProblem(t, 'mytag', 'mp4', 'mood')!, /"mood"/)
    assert.match(formatKeyProblem(t, 'tracknumber', 'id3', 'TXXX:Track')!, /own way/)
    assert.match(formatKeyProblem(t, 'title', 'mp4', 'Title')!, /own way/)
    assert.equal(formatKeyProblem(t, 'mood', 'id3', 'TXXX:MOOD'), undefined)
    assert.equal(formatKeyProblem(t, 'mytag', 'id3', 'TXXX:My Tag'), undefined)
    assert.equal(formatKeyProblem(t, 'mood', 'vorbis', 'MOOD'), undefined)
  })
})

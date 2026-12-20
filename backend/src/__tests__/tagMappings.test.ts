// "Same tag as…": merging a tag found in MP3 files (TXXX:My Tag) into one
// found in FLAC files (MYTAG). The library's stored tags move to the new
// keys without the files being read or written; writes go to each file's
// own name; unmerging puts everything back. Real files in all four formats.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentM4a, makeSilentMp3, makeSilentOgg } from './helpers.js'
import { initDrivers, BUILT_IN_KEY_TABLES, currentKeyTables, setKeyTables, TagDrivers } from '../drivers/index.js'
import { buildId3File, describedFrame, parseId3, readDescribed } from '../drivers/id3Tag.js'
import { getDb, getTagSchema, TagSchemaError, upsertTrack } from '../db.js'
import { applyMappingChange, applyStoredMappings, mergeProposal, previewMappingChange } from '../tagMappings.js'
import { updateTags } from '../tagWriter.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-tag-mappings-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
after(() => { getDb().close(); setKeyTables(BUILT_IN_KEY_TABLES) })

const UTF8 = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
const bins = { metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley }

async function haveTools(t: { skip: (m: string) => void }): Promise<boolean> {
  for (const b of [BINS.ffmpeg, BINS.metaflac, BINS.vorbiscomment, BINS.AtomicParsley]) {
    if (!(await hasBin(b))) { t.skip(`${b} required`); return false }
  }
  return true
}

let n = 0
async function mp3(txxx: Array<[string, string]>): Promise<string> {
  const f = join(dir, `t${n++}.mp3`)
  await makeSilentMp3(f)
  const file = await readFile(f)
  const tag = parseId3(file)
  tag.frames = txxx.map(([d, v]) => describedFrame(tag.version, 'TXXX', d, v))
  await writeFile(f, buildId3File(file, tag))
  return f
}
const mp3Txxx = async (f: string) => parseId3(await readFile(f)).frames.filter(x => x.id === 'TXXX').map(x => readDescribed('TXXX', x.body!))

/** Reads a file with the tables in use and stores it, as a scan does. */
async function scan(f: string): Promise<void> {
  const tags = await new TagDrivers(bins).readTags(f)
  upsertTrack(getDb(), {
    path: f, format: f.slice(f.lastIndexOf('.') + 1), file_size: 0, file_mtime: 0, file_birthtime: 0,
    title: null, artist: null, albumartist: null, album: null, tracknumber: null, discnumber: null, date: null, genre: null,
    duration: null, tags_json: JSON.stringify(tags), health_score: 100, has_cover_art: 0,
  })
}
const stored = (f: string) => JSON.parse((getDb().prepare('SELECT tags_json FROM tracks WHERE path = ?').get(f) as { tags_json: string }).tags_json)
const schemaTag = (key: string) => getTagSchema(getDb()).tags.find(t => t.key === key)

test('merging, writing, conflicts and unmerging, in all four formats', async t => {
  if (!(await haveTools(t))) return
  initDrivers(bins)
  applyStoredMappings(getDb())

  const flac = join(dir, 'a.flac'); await makeSilentFlac(flac)
  await execFileP(BINS.metaflac, ['--remove-all-tags', '--set-tag=MYTAG=from flac', flac], { env: UTF8 })
  const ogg = join(dir, 'a.ogg'); await makeSilentOgg(ogg)
  await execFileP(BINS.vorbiscomment, ['-w', '-R', '-t', 'MYTAG=from ogg', ogg])
  const m4a = join(dir, 'a.m4a'); await makeSilentM4a(m4a)
  await execFileP(BINS.AtomicParsley, [m4a, '--rDNSatom', 'from m4a', 'name=My Tag', 'domain=com.apple.iTunes', '--overWrite'])
  const plain = await mp3([['My Tag', 'from mp3']])
  const both = await mp3([['MYTAG', 'old name'], ['My Tag', 'mapped name']])
  const files = [flac, ogg, m4a, plain, both]
  for (const f of files) await scan(f)
  const bytes = await Promise.all(files.map(f => readFile(f)))

  // Two tags before: "mytag" from FLAC and OGG, "my tag" from MP3 and M4A
  assert.deepEqual(stored(flac), { mytag: 'from flac' })
  assert.deepEqual(stored(plain), { 'my tag': 'from mp3' })
  assert.equal(schemaTag('my tag')?.group, 'other')

  // The merge takes "my tag"'s names where it is found: MP3 and M4A
  const keys = mergeProposal(getDb(), 'my tag', 'mytag')
  assert.deepEqual(keys, { vorbis: 'MYTAG', id3: 'TXXX:MY TAG', mp4: 'MY TAG' })
  const change = { kind: 'set' as const, key: 'mytag', keys, mergedFrom: 'my tag' }

  const preview = previewMappingChange(getDb(), change)
  assert.deepEqual(preview.formats.map(f => [f.format, f.from, f.to]), [['id3', 'TXXX:MYTAG', 'TXXX:MY TAG'], ['mp4', 'MYTAG', 'MY TAG']])
  assert.deepEqual(preview.moves.sort((a, b) => a.from.localeCompare(b.from)), [
    { from: 'my tag', to: 'mytag', files: 3 },
    { from: 'mytag', to: 'name:mytag', files: 1 },
  ])
  assert.equal(preview.fileCount, 3)
  // The file with both names: both values shown, neither dropped
  assert.equal(preview.conflictCount, 1)
  assert.deepEqual(preview.conflicts, [{ path: both, key: 'mytag', values: [{ key: 'mytag', value: 'mapped name' }, { key: 'name:mytag', value: 'old name' }] }])
  // A preview changes nothing
  assert.deepEqual(stored(plain), { 'my tag': 'from mp3' })

  const result = applyMappingChange(getDb(), change)
  assert.equal(result.tracks, 3)
  // One key in every format, without reading the files again: what is
  // stored is what a fresh read with the new tables gives
  for (const f of files) assert.deepEqual(stored(f), await new TagDrivers(bins).readTags(f), f)
  assert.deepEqual(stored(plain), { mytag: 'from mp3' })
  assert.deepEqual(stored(m4a).mytag, 'from m4a')
  assert.deepEqual(stored(both), { mytag: 'mapped name', 'name:mytag': 'old name' })
  // Merging never touches the files
  for (const [i, f] of files.entries()) assert.deepEqual(await readFile(f), bytes[i], f)
  // The schema: one tag, stored under each format's name; the merged tag says where it went
  assert.equal(schemaTag('my tag')?.mergedInto, 'mytag')
  assert.deepEqual(schemaTag('mytag')?.storage?.map(s => s.name), ['MYTAG', 'TXXX:MY TAG', '----:com.apple.iTunes:MY TAG'])
  assert.deepEqual(schemaTag('mytag')?.formatKeys?.id3, { name: 'TXXX:MY TAG', editable: true, mapped: true })
  // The other name in the file with both is a tag of its own, listed in Other
  assert.equal(schemaTag('name:mytag')?.group, 'other')
  assert.equal(schemaTag('name:mytag')?.alternateOf, 'mytag')

  // A write goes to the file's own name for the tag, and only there
  await updateTags(both, { mytag: 'written' }, { source: 'tags', reason: 'Tags written' })
  assert.deepEqual(await mp3Txxx(both), [{ desc: 'MYTAG', value: 'old name' }, { desc: 'My Tag', value: 'written' }])
  await updateTags(flac, { mytag: 'written' }, { source: 'tags', reason: 'Tags written' })
  assert.match((await execFileP(BINS.metaflac, ['--export-tags-to=-', flac], { env: UTF8 })).stdout, /^MYTAG=written$/m)
  await scan(both)
  await scan(flac)

  // The mappings are loaded again at startup
  setKeyTables(BUILT_IN_KEY_TABLES)
  applyStoredMappings(getDb())
  assert.equal(currentKeyTables().id3.spec('mytag')?.kind, 'txxx')

  // Unmerge: two tags again, as a fresh read with the built-in tables gives
  applyMappingChange(getDb(), { kind: 'reset', mergedFrom: 'my tag' })
  for (const f of files) assert.deepEqual(stored(f), await new TagDrivers(bins, { keyTables: BUILT_IN_KEY_TABLES }).readTags(f), f)
  assert.deepEqual(stored(plain), { 'my tag': 'from mp3' })
  assert.deepEqual(stored(both), { mytag: 'old name', 'my tag': 'written' })
  assert.equal(schemaTag('my tag')?.mergedInto, undefined)
  assert.equal(schemaTag('mytag')?.formatKeys?.id3?.mapped, false)
})

test('changes that would hide or take over another tag are refused', () => {
  const db = getDb()
  assert.throws(() => previewMappingChange(db, { kind: 'set', key: 'title', keys: { id3: 'TXXX:Name' } }), TagSchemaError)
  assert.throws(() => previewMappingChange(db, { kind: 'set', key: 'mytag', keys: { id3: 'TMOO' } }), /"mood"/)
  assert.throws(() => previewMappingChange(db, { kind: 'set', key: 'name:mytag', keys: { id3: 'TXXX:x' } }), TagSchemaError)
  assert.throws(() => previewMappingChange(db, { kind: 'set', key: 'mytag', keys: {}, mergedFrom: 'mytag' }), TagSchemaError)
  assert.throws(() => previewMappingChange(db, { kind: 'set', key: 'rg_track_gain', keys: { id3: 'TXXX:x' } }), TagSchemaError)
})

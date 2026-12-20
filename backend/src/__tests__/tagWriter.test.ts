import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, hasBin, makeSilentFlac, makeSilentM4a, makeSilentMp3, makeSilentOgg } from './helpers.js'
import { BaseTagDriver, type FileInfo, type TagMap } from '../drivers/ITagDriver.js'
import { BUILT_IN_KEY_TABLES, initDrivers, TagDrivers } from '../drivers/index.js'
import { buildKeyTables } from '../drivers/keyTables.js'
import { getDb } from '../db.js'
import { queryEvents } from '../eventLog.js'
import { removeTags, updateTags } from '../tagWriter.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-tag-writer-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
after(() => getDb().close())

const latestEventId = () => queryEvents(getDb(), { limit: 1 }).events[0]?.id ?? 0
const eventsAfter = (id: number) => queryEvents(getDb(), { limit: 50 }).events.filter(e => e.id > id)

/** A driver whose reads fail and whose writes are counted. */
class UnreadableDriver extends BaseTagDriver {
  readonly name = 'unreadable'
  writes = 0
  canHandle() { return true }
  async readTags(): Promise<TagMap> { throw new Error('read failed') }
  async writeTags() { this.writes++ }
  async removeTags() { this.writes++ }
  async readFileInfo(p: string): Promise<FileInfo> { return { path: p, format: 'unknown' } }
}

test('a failed read stops the write and leaves the file as it was', async () => {
  const file = join(dir, 'unreadable.mp3')
  await makeSilentMp3(file)
  const bytes = await readFile(file)
  const driver = new UnreadableDriver()
  await assert.rejects(updateTags(file, { title: 'New' }, { source: 'tags', reason: 'Tags written', driver }),
    /current tags could not be read: read failed/)
  await assert.rejects(removeTags(file, ['title'], { source: 'tags', reason: 'Tags removed', driver }),
    /current tags could not be read/)
  assert.equal(driver.writes, 0)
  assert.deepEqual(await readFile(file), bytes)
})

test('a file whose tags cannot be read is not written (real file)', async t => {
  if (!(await hasBin(BINS.metaflac))) return t.skip('metaflac required')
  initDrivers({ metaflac: BINS.metaflac })
  const file = join(dir, 'broken.flac')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(file, 'not a flac file')
  await assert.rejects(updateTags(file, { title: 'New' }, { source: 'tags', reason: 'Tags written' }))
  assert.equal(await readFile(file, 'utf8'), 'not a flac file')
})

test('only the keys whose value changes are written, and one event says what changed', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const drivers = new TagDrivers({ metaflac: BINS.metaflac })
  const file = join(dir, 'changed.flac')
  await makeSilentFlac(file)
  await drivers.writeTags(file, { title: 'Same', album: 'Old album', mood: 'Calm' })

  // Count what reaches the driver
  const written: TagMap[] = []
  const flac = drivers.for(file)
  const spy = Object.create(flac) as typeof flac
  spy.writeTags = async (p: string, tags: TagMap) => { written.push(tags); return flac.writeTags(p, tags) }

  const before = latestEventId()
  const result = await updateTags(file, { title: 'Same', album: 'New album', genre: 'Jazz' },
    { source: 'tags', reason: 'Tags written', driver: spy })

  assert.deepEqual(written, [{ album: 'New album', genre: 'Jazz' }])
  assert.deepEqual(result.changes, [
    { key: 'album', from: 'Old album', to: 'New album' },
    { key: 'genre', from: undefined, to: 'Jazz' },
  ])
  const tags = await drivers.readTags(file)
  assert.equal(tags.title, 'Same')
  assert.equal(tags.album, 'New album')
  assert.equal(tags.mood, 'Calm', 'keys not given are left alone')
  assert.deepEqual(result.after, tags)

  const events = eventsAfter(before)
  assert.equal(events.length, 1)
  assert.equal(events[0].level, 'info')
  assert.equal(events[0].source, 'tags')
  assert.equal(events[0].message, 'Tags written')
  assert.equal(events[0].path, file)
  assert.deepEqual(events[0].details?.keys, ['album', 'genre'])
  assert.deepEqual(events[0].details?.changes, [
    { key: 'album', from: 'Old album', to: 'New album' },
    { key: 'genre', to: 'Jazz' },
  ])

  // Nothing to change: no write, no event
  const quiet = latestEventId()
  const none = await updateTags(file, { title: 'Same', album: 'New album' }, { source: 'tags', reason: 'Tags written', driver: spy })
  assert.deepEqual(none.changes, [])
  assert.equal(written.length, 1)
  assert.equal(eventsAfter(quiet).length, 0)
})

test('long values are cut short in the event', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const file = join(dir, 'long.flac')
  await makeSilentFlac(file)
  const before = latestEventId()
  await updateTags(file, { lyrics: 'la '.repeat(500) }, { source: 'tags', reason: 'Tags written' })
  const [event] = eventsAfter(before)
  const change = (event.details?.changes as Array<{ to: string }>)[0]
  assert.ok(change.to.length <= 201)
  assert.ok(change.to.endsWith('…'))
})

test('writes to the same file run one at a time, so none is lost', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const file = join(dir, 'concurrent.flac')
  await makeSilentFlac(file)
  // Each FLAC write works on a copy renamed over the file: without the lock
  // the later rename would drop the earlier write
  const keys = ['title', 'artist', 'album', 'genre', 'composer', 'mood', 'label', 'media']
  await Promise.all(keys.map(k => updateTags(file, { [k]: `${k} value` }, { source: 'tags', reason: 'Tags written' })))
  const tags = await new TagDrivers({ metaflac: BINS.metaflac }).readTags(file)
  for (const k of keys) assert.equal(tags[k], `${k} value`, k)
})

test('a function update sees the tags read under the lock', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const file = join(dir, 'count.flac')
  await makeSilentFlac(file)
  const bump = () => updateTags(file, current => ({ comment: String(Number(current.comment ?? 0) + 1) }),
    { source: 'tags', reason: 'Tags written' })
  await Promise.all([bump(), bump(), bump(), bump()])
  assert.equal((await new TagDrivers({ metaflac: BINS.metaflac }).readTags(file)).comment, '4')
})

test('removeTags removes only keys the file has, and logs them', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac and ffmpeg required')
  initDrivers({ metaflac: BINS.metaflac })
  const drivers = new TagDrivers({ metaflac: BINS.metaflac })
  const file = join(dir, 'remove.flac')
  await makeSilentFlac(file)
  await drivers.writeTags(file, { title: 'Keep', mood: 'Gone' })
  const before = latestEventId()
  const result = await removeTags(file, ['mood', 'genre'], { source: 'tags', reason: 'Tags removed' })
  assert.deepEqual(result.changes, [{ key: 'mood', from: 'Gone' }])
  const tags = await drivers.readTags(file)
  assert.equal(tags.mood, undefined)
  assert.equal(tags.title, 'Keep')
  const events = eventsAfter(before)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].details?.keys, ['mood'])
})

test('writing back every tag a file has leaves it byte for byte the same, in every format', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('ffmpeg required')
  const bins = { metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley }
  initDrivers(bins)
  const drivers = new TagDrivers(bins)
  const formats: Array<[string, (p: string) => Promise<void>, string]> = [
    ['flac', makeSilentFlac, BINS.metaflac],
    ['ogg', makeSilentOgg, BINS.vorbiscomment],
    ['mp3', makeSilentMp3, BINS.ffmpeg],
    ['m4a', makeSilentM4a, BINS.AtomicParsley],
  ]
  for (const [ext, make, bin] of formats) {
    if (!(await hasBin(bin))) continue
    const file = join(dir, `same.${ext}`)
    await make(file)
    await drivers.writeTags(file, { title: 'Song', artist: 'Artist', tracknumber: '3', tracktotal: '12', mycustom: 'x' })
    const bytes = await readFile(file)
    const result = await updateTags(file, await drivers.readTags(file), { source: 'tags', reason: 'Tags written' })
    assert.deepEqual(result.changes, [], ext)
    assert.deepEqual(await readFile(file), bytes, ext)
  }
})

test('with per-format keys, writing back every tag a file has leaves it byte for byte the same', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('ffmpeg required')
  const bins = { metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley }
  const keyTables = buildKeyTables(BUILT_IN_KEY_TABLES, [
    { key: 'mytag', format: 'id3', name: 'TXXX:My Tag' },
    { key: 'mytag', format: 'mp4', name: 'My Tag' },
    { key: 'mood', format: 'vorbis', name: 'FEELING' },
  ])
  const plain = new TagDrivers(bins, { keyTables: BUILT_IN_KEY_TABLES })
  const driver = new TagDrivers(bins, { keyTables })
  const formats: Array<[string, (p: string) => Promise<void>, string]> = [
    ['flac', makeSilentFlac, BINS.metaflac],
    ['ogg', makeSilentOgg, BINS.vorbiscomment],
    ['mp3', makeSilentMp3, BINS.ffmpeg],
    ['m4a', makeSilentM4a, BINS.AtomicParsley],
  ]
  for (const [ext, make, bin] of formats) {
    if (!(await hasBin(bin))) continue
    const file = join(dir, `same-mapped.${ext}`)
    await make(file)
    // Values under the mapped names and under the names they had before
    await plain.writeTags(file, { title: 'Song', mytag: 'a', 'my tag': 'b', mood: 'c', feeling: 'd' })
    const bytes = await readFile(file)
    const result = await updateTags(file, await driver.readTags(file), { source: 'tags', reason: 'Tags written', driver })
    assert.deepEqual(result.changes, [], ext)
    assert.deepEqual(await readFile(file), bytes, ext)
  }
})

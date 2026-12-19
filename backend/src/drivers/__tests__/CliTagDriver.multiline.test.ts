import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BINS, hasBin, execFileP, makeSilentFlac, makeSilentMp3, makeSilentOgg, makeSilentM4a,
} from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'

// Lyrics with a blank line, a line that looks like a tag, a backslash and CRLF.
const LYRICS = 'First line\nTITLE=Not a tag\n\nBack\\slash and ünïcode\r\nLast line'
const COMMENT = 'Comment line 1\nComment line 2'
const UNSYNCED = 'Verse one\n\nChorus'

const driver = new CliTagDriver({
  metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley,
})

let tmpDir: string
before(async () => { tmpDir = await mkdtemp(join(tmpdir(), 'gt-multiline-test-')) })
after(async () => { await rm(tmpDir, { recursive: true, force: true }) })

let n = 0
const file = (ext: string) => join(tmpDir, `track-${n++}${ext}`)

async function have(...bins: string[]): Promise<boolean> {
  for (const b of bins) if (!(await hasBin(b))) return false
  return true
}

async function assertRoundTrip(f: string): Promise<void> {
  await driver.writeTags(f, { title: 'Real Title', lyrics: LYRICS, comment: COMMENT, unsyncedlyrics: UNSYNCED })
  const first = await driver.readTags(f)
  assert.equal(first.title, 'Real Title')
  assert.equal(first.lyrics, LYRICS)
  assert.equal(first.comment, COMMENT)
  assert.equal(first.unsyncedlyrics, UNSYNCED)

  // Write back what was read, then read again: nothing may change.
  await driver.writeTags(f, first)
  const second = await driver.readTags(f)
  assert.deepEqual(second, first)
}

describe('CliTagDriver — multi-line values', () => {
  test('FLAC: multi-line values round-trip', async t => {
    if (!(await have(BINS.metaflac, BINS.ffmpeg))) { t.skip('metaflac and ffmpeg required'); return }
    const f = file('.flac')
    await makeSilentFlac(f)
    await assertRoundTrip(f)
  })

  test('FLAC: writing a multi-line value creates no extra tags', async t => {
    if (!(await have(BINS.metaflac, BINS.ffmpeg))) { t.skip('metaflac and ffmpeg required'); return }
    const f = file('.flac')
    await makeSilentFlac(f)
    await driver.writeTags(f, { title: 'Real Title', lyrics: LYRICS })
    const { stdout } = await execFileP(BINS.metaflac, ['--show-tag=TITLE', f])
    assert.equal(stdout, 'TITLE=Real Title\n')
  })

  test('FLAC: reads multi-line values written by another tool', async t => {
    if (!(await have(BINS.metaflac, BINS.ffmpeg))) { t.skip('metaflac and ffmpeg required'); return }
    const f = file('.flac')
    await makeSilentFlac(f)
    await execFileP(BINS.metaflac, [`--set-tag=LYRICS=${LYRICS}`, '--set-tag=TITLE=Real Title', f],
      { env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } })
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, LYRICS)
    assert.equal(tags.title, 'Real Title')
  })

  test('FLAC batch: multi-line values read across files', async t => {
    if (!(await have(BINS.metaflac, BINS.ffmpeg))) { t.skip('metaflac and ffmpeg required'); return }
    const files = [file('.flac'), file('.flac'), file('.flac')]
    for (const f of files) await makeSilentFlac(f)
    for (const f of files) await driver.writeTags(f, { album: 'Shared', comment: COMMENT })
    // Lines that look like metaflac's own --list output must stay inside the value.
    const fake0 = `${LYRICS}\n${files[1]}:METADATA block #1`
    const fake2 = `${files[2]}:    comment[9]: x\n${UNSYNCED}`
    await driver.writeTags(files[0], { title: 'One', lyrics: fake0 })
    await driver.writeTags(files[2], { title: 'Three', lyrics: fake2 })

    const batch = await driver.readTagsBatch(files)
    for (const f of files) assert.deepEqual(batch.get(f), await driver.readTags(f))
    assert.equal(batch.get(files[0])!.lyrics, fake0)
    assert.equal(batch.get(files[0])!.title, 'One')
    assert.equal(batch.get(files[1])!.title, undefined)
    assert.equal(batch.get(files[1])!.comment, COMMENT)
    assert.equal(batch.get(files[2])!.lyrics, fake2)
    assert.equal(batch.get(files[2])!.title, 'Three')
  })

  test('OGG: multi-line values round-trip', async t => {
    if (!(await have(BINS.vorbiscomment, BINS.ffmpeg))) { t.skip('vorbiscomment and ffmpeg required'); return }
    const f = file('.ogg')
    await makeSilentOgg(f)
    await assertRoundTrip(f)
    // A later write of another tag keeps the multi-line value intact.
    await driver.writeTags(f, { title: 'New Title' })
    assert.equal((await driver.readTags(f)).lyrics, LYRICS)
  })

  test('MP3: multi-line values round-trip', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    await assertRoundTrip(f)
  })

  test('M4A: multi-line values round-trip', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    await assertRoundTrip(f)
  })
})

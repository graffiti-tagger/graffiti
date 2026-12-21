import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apeToTags, buildId3v1, parseApe, readId3v1, readTagLayout } from '../tagBlocks.js'
import { DEFAULT_TAG_FORMATS, formatChanges, normalizeTagFormats, tagFormatsProblem } from '../../tagFormats.js'
import { buildId3File, parseId3, textFrame, describedFrame } from '../id3Tag.js'
import { apeBlock, id3Tag } from '../../__tests__/tagFixtures.js'
import { readId3Tags } from '../id3Tags.js'
import { convertId3 } from '../id3Convert.js'
import { BUILT_IN_KEY_TABLES } from '../keyTables.js'
import { BINS, execFileP, hasBin } from '../../__tests__/helpers.js'

const tmp = async () => mkdtemp(join(tmpdir(), 'gt-tagblocks-'))

/** Real audio: tag blocks at the end count only right after the end of the audio stream. */
async function audio(dir: string, ext: 'flac' | 'mp3'): Promise<Buffer> {
  const f = join(dir, `audio.${ext}`)
  await execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    ...(ext === 'mp3' ? ['-c:a', 'libmp3lame', '-id3v2_version', '0', '-write_xing', '0'] : ['-fflags', '+bitexact']), f])
  return readFile(f)
}

test('readTagLayout finds ID3v2 in front of a FLAC file, and APEv2 and ID3v1 after it', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('ffmpeg not found')
  const dir = await tmp()
  try {
    const flacBody = await audio(dir, 'flac')
    const v2 = id3Tag(3, [textFrame(3, 'TIT2', ['x'])])
    const ape = apeBlock([['Artist', 'A']])
    const { bytes: v1 } = buildId3v1({ title: 't' })
    const f = join(dir, 'a.flac')
    await writeFile(f, Buffer.concat([v2, flacBody, ape, v1]))
    const layout = await readTagLayout(f)
    assert.deepEqual(layout!.blocks.map(b => [b.kind, b.at, b.start, b.end, b.version]), [
      ['id3v2', 'start', 0, v2.length, 3],
      ['apev2', 'end', v2.length + flacBody.length, v2.length + flacBody.length + ape.length, undefined],
      ['id3v1', 'end', v2.length + flacBody.length + ape.length, v2.length + flacBody.length + ape.length + 128, undefined],
    ])
    // Not a FLAC file after the tag: no layout
    await writeFile(f, Buffer.concat([v2, Buffer.from('nope'), Buffer.alloc(100)]))
    assert.equal(await readTagLayout(f), null)
    // A plain FLAC file: no blocks
    await writeFile(f, flacBody)
    assert.deepEqual((await readTagLayout(f))!.blocks, [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('readTagLayout: an MP3 has one ID3v2 tag of its own, then audio', async t => {
  if (!(await hasBin(BINS.ffmpeg))) return t.skip('ffmpeg not found')
  const dir = await tmp()
  try {
    const f = join(dir, 'a.mp3')
    const v2 = id3Tag(4, [textFrame(4, 'TIT2', ['x'])])
    await writeFile(f, Buffer.concat([v2, await audio(dir, 'mp3'), buildId3v1({ title: 't' }).bytes]))
    const layout = (await readTagLayout(f))!
    assert.deepEqual(layout.blocks.map(b => [b.kind, b.version]), [['id3v2', 4], ['id3v1', undefined]])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('ID3v1: read, written, and what it cannot hold', () => {
  const { bytes, losses } = buildId3v1({
    title: 'White Riot (Remastered 2013 Version, Extended)', artist: 'The Clash', album: 'The Clash',
    date: '1977-04-08', comment: 'c', tracknumber: '1', genre: 'Punk',
  })
  assert.equal(bytes.length, 128)
  assert.deepEqual(readId3v1(bytes), {
    title: 'White Riot (Remastered 2013 Ve', artist: 'The Clash', album: 'The Clash', date: '1977', comment: 'c', tracknumber: '1', genre: 'Punk',
  })
  assert.deepEqual(losses.map(l => l.key), ['title', 'date'])
  // A genre not in the list is lost
  assert.deepEqual(buildId3v1({ genre: 'Post-Hardcore Revival' }).losses.map(l => l.key), ['genre'])
})

test('APEv2: Picard names map to the same fields as everywhere else', () => {
  const { items, problem } = parseApe(apeBlock([
    ['Title', 'T'], ['Artist', 'A'], ['Album Artist', 'AA'], ['Year', '1977'], ['Track', '3/12'], ['Disc', '1/2'],
    ['MUSICBRAINZ_TRACKID', 'rec-id'], ['MyCustom', 'x'], ['Genre', 'Punk\0Rock'],
  ]))
  assert.equal(problem, undefined)
  const { tags } = apeToTags(items, BUILT_IN_KEY_TABLES.vorbis)
  assert.deepEqual(tags, {
    title: 'T', artist: 'A', albumartist: 'AA', date: '1977', tracknumber: '3', tracktotal: '12', discnumber: '1', disctotal: '2',
    musicbrainz_recordingid: 'rec-id', mycustom: 'x', genre: ['Punk', 'Rock'],
  })
})

test('the default preference: Vorbis only on FLAC and Ogg; ID3v2.4 only on MP3', () => {
  const p = DEFAULT_TAG_FORMATS
  assert.deepEqual(formatChanges('flac', [{ kind: 'id3v2', at: 'start', version: 3 }, { kind: 'id3v1', at: 'end' }], p), {
    remove: [0, 1], reasons: ['ID3v2.3 tag before the FLAC data', 'ID3v1 tag after the FLAC data'],
  })
  assert.deepEqual(formatChanges('flac', [], p).reasons, [])
  assert.deepEqual(formatChanges('ogg', [{ kind: 'apev2', at: 'end' }], p).reasons, ['APEv2 tag after the Ogg data'])
  assert.deepEqual(formatChanges('mp3', [{ kind: 'id3v2', at: 'start', version: 4 }], p).reasons, [])
  assert.deepEqual(formatChanges('mp3', [{ kind: 'id3v2', at: 'start', version: 3 }, { kind: 'apev2', at: 'end' }, { kind: 'id3v1', at: 'end' }], p), {
    remove: [1, 2], id3v2Version: 4, reasons: ['ID3v2.3 tag (preferred: ID3v2.4)', 'APEv2 tag', 'ID3v1 tag'],
  })
  // An MP3 with only an ID3v1 tag gets an ID3v2 tag for its values
  assert.equal(formatChanges('mp3', [{ kind: 'id3v1', at: 'end' }], p).id3v2Version, 4)
})

test('a preference for old players: ID3v2.3 and ID3v1; ID3 kept on FLAC', () => {
  const p = normalizeTagFormats({ mp3: { id3v2: 3, id3v1: 'write' }, flac: { other: 'keep' } })
  assert.deepEqual(formatChanges('mp3', [{ kind: 'id3v2', at: 'start', version: 4 }], p), {
    remove: [], id3v2Version: 3, addId3v1: true, reasons: ['ID3v2.4 tag (preferred: ID3v2.3)', 'No ID3v1 tag (preferred: add one)'],
  })
  assert.deepEqual(formatChanges('mp3', [{ kind: 'id3v2', at: 'start', version: 3 }, { kind: 'id3v1', at: 'end' }], p).reasons, [])
  assert.deepEqual(formatChanges('flac', [{ kind: 'id3v2', at: 'start', version: 3 }], p).reasons, [])
  // A file with no tags at all is not asked for an ID3v1 tag
  assert.deepEqual(formatChanges('mp3', [], p).reasons, [])
})

test('tagFormats settings: unknown values fall back, bad ones are refused', () => {
  assert.deepEqual(normalizeTagFormats({ mp3: { id3v2: 5 }, conflict: 'x' }), DEFAULT_TAG_FORMATS)
  assert.equal(tagFormatsProblem(undefined), null)
  assert.equal(tagFormatsProblem({ mp3: { id3v2: 3, id3v1: 'keep' }, conflict: 'other' }), null)
  assert.match(tagFormatsProblem({ mp3: { id3v2: 2 } })!, /tagFormats\.mp3\.id3v2/)
  assert.match(tagFormatsProblem({ flac: { other: 'write' } })!, /tagFormats\.flac\.other/)
  assert.match(tagFormatsProblem({ conflict: 'mine' })!, /conflict/)
})

test('convertId3: 2.4 to 2.3 and back keeps every value, the date, and binary frames', () => {
  const keys = BUILT_IN_KEY_TABLES.id3
  const priv = { id: 'PRIV', flags: Buffer.alloc(2), stored: Buffer.from('owner\0data'), body: Buffer.from('owner\0data') }
  const v24 = parseId3(id3Tag(4, [
    textFrame(4, 'TIT2', ['Título']), textFrame(4, 'TPE1', ['A', 'B']), textFrame(4, 'TDRC', ['1977-04-08']),
    textFrame(4, 'TENC', ['enc']), describedFrame(4, 'TXXX', 'MY FIELD', 'v'), priv,
  ]))
  const conv = convertId3(v24, 3)
  const v23 = conv.tag
  assert.equal(v23.version, 3)
  assert.deepEqual(conv.notMoved, [])
  assert.deepEqual(conv.lossy, ['TPE1: 2 values joined into one with "/": ID3v2.3 holds one value per frame, and the join can\'t be split back (a value may hold "/")'])
  const back = parseId3(buildId3File(Buffer.alloc(0), v23))
  assert.equal(back.version, 3)
  const tags = readId3Tags(back.frames, 3, keys)
  assert.equal(tags.title, 'Título')
  // v2.3 has one value per frame: joined with "/", as Picard does
  assert.equal(tags.artist, 'A/B')
  assert.equal(tags.date, '1977-04-08')
  assert.ok(back.frames.some(f => f.id === 'TYER') && back.frames.some(f => f.id === 'TDAT'))
  assert.equal(tags['name:tenc'], 'enc')
  // The description keeps its case
  assert.ok(back.frames.some(f => f.id === 'TXXX' && (f.body!.includes(Buffer.from('MY FIELD', 'latin1')) || f.body!.includes(Buffer.from('MY FIELD', 'utf16le')))))
  assert.equal(tags['my field'], 'v')
  assert.ok(back.frames.some(f => f.id === 'PRIV' && f.body!.equals(priv.body)))
  const again = readId3Tags(convertId3(back, 4).tag.frames, 4, keys)
  assert.equal(again.date, '1977-04-08')
  assert.equal(again.title, 'Título')
})

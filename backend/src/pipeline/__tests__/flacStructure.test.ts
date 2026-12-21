import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readFlacLayout, tagsAtEnd, NotFlacError } from '../flacStructure.js'
import { apeTag, damagedFlacFixtures, damagedFlacProblem } from '../../__tests__/damagedFlac.js'

test('a whole FLAC file: metadata, every frame, nothing around it', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const buf = await readFile(f.good)
  const l = readFlacLayout(buf)
  assert.equal(l.id3v2Length, 0)
  assert.equal(l.junkBefore, 0)
  assert.equal(l.streamStart, 0)
  assert.equal(l.streamInfo!.totalSamples, 882000)
  assert.equal(l.streamInfo!.md5Set, true)
  assert.deepEqual(l.blocks.map(b => [b.name, b.problem]), [
    ['STREAMINFO', null], ['SEEKTABLE', null], ['VORBIS_COMMENT', null], ['PICTURE', null], ['PADDING', null],
  ])
  assert.equal(l.metadataProblem, null)
  assert.equal(l.validSamples, 882000)
  assert.deepEqual(l.damaged, [])
  assert.equal(l.missingAtEnd, 0)
  assert.equal(l.trailing, null)
  assert.deepEqual(l.lastFrameEnds, [buf.length])
  assert.equal(l.audioEnd, buf.length)
})

test('extra bytes before the stream; an ID3v2 tag is not junk', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const junk = readFlacLayout(await readFile(f.junkBefore))
  assert.equal(junk.junkBefore, 300)
  assert.equal(junk.streamStart, 300)
  assert.equal(junk.validSamples, 882000)
  const id3 = readFlacLayout(await readFile(f.id3v2))
  assert.ok(id3.id3v2Length > 10)
  assert.equal(id3.junkBefore, 0)
})

test('extra bytes after the stream, by kind', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const good = (await readFile(f.good)).length
  const junk = readFlacLayout(await readFile(f.junkAfter))
  assert.deepEqual(junk.trailing, { offset: good, length: 350, tags: [], junk: 350, junkZeros: false })
  assert.ok(junk.lastFrameEnds.includes(good))
  assert.equal(junk.validSamples, 882000)
  // Tag blocks of other formats are tag data, not junk
  assert.deepEqual(readFlacLayout(await readFile(f.id3v1)).trailing,
    { offset: good, length: 128, tags: [{ kind: 'id3v1', offset: good, length: 128 }], junk: 0, junkZeros: false })
  const ape = f.tags.apev2.length
  assert.deepEqual(readFlacLayout(await readFile(f.apev2)).trailing,
    { offset: good, length: ape, tags: [{ kind: 'apev2', offset: good, length: ape }], junk: 0, junkZeros: false })
  // Junk, then an APEv2 and an ID3v1 tag: only the junk is junk
  const both = readFlacLayout(await readFile(f.junkAndTags))
  assert.deepEqual(both.trailing, {
    offset: good, length: 350 + ape + 128, junk: 350, junkZeros: false,
    tags: [{ kind: 'apev2', offset: good + 350, length: ape }, { kind: 'id3v1', offset: good + 350 + ape, length: 128 }],
  })
  assert.equal(both.validSamples, 882000)
})

test('tag blocks at the end of any bytes: ID3v1, APEv2, Lyrics3, an ID3v2 tag appended', () => {
  const v1 = Buffer.alloc(128); v1.write('TAG')
  const ape = apeTag({ Title: 'x' })
  const lyricsBody = 'LYRICSBEGININD0000210'
  const lyrics = Buffer.from(`${lyricsBody}${String(lyricsBody.length).padStart(6, '0')}LYRICS200`, 'latin1')
  const id3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 4]), Buffer.alloc(4)])
  const audio = Buffer.alloc(100, 0x55)
  const at = (...parts: Buffer[]) => tagsAtEnd(Buffer.concat([audio, ...parts]), audio.length)
  assert.deepEqual(at(v1).tags.map(t => t.kind), ['id3v1'])
  assert.deepEqual(at(ape, v1).tags.map(t => t.kind), ['apev2', 'id3v1'])
  assert.deepEqual(at(lyrics, v1).tags.map(t => t.kind), ['lyrics3', 'id3v1'])
  // An appended ID3v2 tag only when its size ends it exactly where the next block starts
  assert.deepEqual(at(id3, v1), { tags: [{ kind: 'id3v2', offset: 100, length: 14 }, { kind: 'id3v1', offset: 114, length: 128 }], junk: 0, junkZeros: false })
  assert.deepEqual(at(id3, Buffer.from('junk'), v1), { tags: [{ kind: 'id3v1', offset: 118, length: 128 }], junk: 18, junkZeros: false })
  assert.deepEqual(at(Buffer.alloc(4), id3), { tags: [], junk: 18, junkZeros: false })
  assert.deepEqual(at(Buffer.alloc(9)), { tags: [], junk: 9, junkZeros: true })
  // A footer whose size points before the audio's end is not a tag
  const bad = Buffer.from(ape); bad.writeUInt32LE(5000, bad.length - 32 + 12)
  assert.deepEqual(at(bad).tags, [])
})

test('in front: everything from an ID3v2 tag at the start to the stream is kept as one stretch', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const n = f.tags.id3v2.length
  const stacked = readFlacLayout(await readFile(f.id3v2Stacked))
  assert.equal(stacked.id3v2Length, 2 * n)
  assert.equal(stacked.junkBefore, 0)
  // Bytes after the tag may be its own data (a size field written wrong): never taken for junk
  const junk = readFlacLayout(await readFile(f.id3v2Junk))
  assert.deepEqual(junk.frontTags, [{ kind: 'id3v2', offset: 0, length: n + 100 }])
  assert.equal(junk.junkBefore, 0)
})

test('damaged metadata: a bad comment block, and lengths that miss the audio', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const comment = readFlacLayout(await readFile(f.badComment))
  const vc = comment.blocks.find(b => b.name === 'VORBIS_COMMENT')!
  assert.match(vc.problem!, /damaged/)
  // Only the vendor length is wrong: every comment is recovered
  assert.deepEqual(vc.comments, ['TITLE=Meanest Man', 'ARTIST=Test Artist', 'ALBUM=Test Album'])
  assert.equal(vc.commentsComplete, true)
  assert.equal(comment.validSamples, 882000)
  const lengths = readFlacLayout(await readFile(f.badBlockLength))
  assert.match(lengths.metadataProblem!, /length/)
  // The audio is found all the same
  assert.equal(lengths.validSamples, 882000)
  assert.equal(lengths.audioStart, readFlacLayout(await readFile(f.good)).audioStart)
})

test('a file cut short and flipped bits are measured as lost audio', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const cut = readFlacLayout(await readFile(f.truncated))
  assert.ok(cut.missingAtEnd > 300000, String(cut.missingAtEnd))
  assert.equal(cut.validSamples + cut.missingAtEnd, 882000)
  assert.equal(cut.trailing, null)
  const flip = readFlacLayout(await readFile(f.bitFlip))
  assert.equal(flip.damaged.length, 1)
  assert.equal(flip.damaged[0].samples, 4096)
  assert.equal(flip.validSamples, 882000 - 4096)
  assert.equal(flip.missingAtEnd, 0)
})

test('not FLAC at all', () => {
  assert.throws(() => readFlacLayout(Buffer.from('ID3 not a flac file at all')), NotFlacError)
})

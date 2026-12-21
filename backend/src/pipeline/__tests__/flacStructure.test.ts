import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readFlacLayout, NotFlacError } from '../flacStructure.js'
import { damagedFlacFixtures, damagedFlacProblem } from '../../__tests__/damagedFlac.js'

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
  assert.deepEqual(junk.trailing, { offset: good, length: 350, kind: 'unknown' })
  assert.ok(junk.lastFrameEnds.includes(good))
  assert.equal(junk.validSamples, 882000)
  assert.equal(readFlacLayout(await readFile(f.id3v1)).trailing!.kind, 'id3v1')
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

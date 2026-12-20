import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { crc16, flacMd5State, m4aStructureProblem, mp3LameCrc, structureFacts } from '../structureChecks.js'
import { fixtures, fixturesProblem } from '../../__tests__/integrityFixtures.js'

const ALL = { mp3: true, flacMd5: true, m4a: true }

test('crc16 is the LAME tag CRC (CRC-16/ARC)', () => {
  // The standard check value of CRC-16/ARC
  assert.equal(crc16(Buffer.from('123456789')), 0xbb3d)
})

test('MP3: the LAME tag CRC passes a whole file and catches a bit flip and a cut-short file', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  const good = mp3LameCrc(await readFile(f.mp3))
  assert.equal(good.status, 'ok')
  assert.match((good as { encoder: string }).encoder, /^(Lavc|LAME)/)
  const flip = mp3LameCrc(await readFile(f.mp3Flip))
  assert.equal(flip.status, 'mismatch')
  assert.match((flip as { detail: string }).detail, /mp3gain/)
  const trunc = mp3LameCrc(await readFile(f.mp3Trunc))
  assert.equal(trunc.status, 'truncated')
  assert.match((trunc as { detail: string }).detail, /Cut short: \d+ bytes/)
  // No Xing/Info frame: nothing to check against, so not a failure
  assert.deepEqual(mp3LameCrc(await readFile(f.mp3NoTag)), { status: 'none' })
  assert.deepEqual(mp3LameCrc(Buffer.alloc(4096, 0xab)), { status: 'none' })
})

test('FLAC: STREAMINFO with and without an MD5', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  assert.equal(flacMd5State(await readFile(f.flac)), 'set')
  assert.equal(flacMd5State(await readFile(f.flacNoMd5)), 'unset')
  assert.equal(flacMd5State(Buffer.from('not a flac file at all, just some text here....')), null)
  assert.deepEqual(await structureFacts(f.flacNoMd5, ALL), { flacMd5: 'unset' })
  // Turned off: not read
  assert.deepEqual(await structureFacts(f.flacNoMd5, { ...ALL, flacMd5: false }), {})
})

test('M4A: the box walk passes whole files and catches files cut short, moov first or last, AAC or ALAC', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  for (const whole of [f.m4a, f.m4aFast, f.alac]) assert.equal(await m4aStructureProblem(whole), null, whole)
  for (const cut of [f.m4aTrunc, f.m4aFastTrunc, f.alacTrunc]) assert.match((await m4aStructureProblem(cut))!, /cut short/, cut)
  // A bit flip in the audio leaves the boxes whole: the decode check is for that
  assert.deepEqual(await structureFacts(f.m4a, ALL), { m4a: null })
})

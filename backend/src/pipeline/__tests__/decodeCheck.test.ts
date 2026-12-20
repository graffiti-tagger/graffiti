import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFacts, parseDecodeOutput, type DecodeFacts } from '../decodeCheck.js'
import { checkIntegrity } from '../integrity.js'
import { healthPolicy, trackHealth } from '../health.js'
import { BINS, hasBin } from '../../__tests__/helpers.js'
import { fixtures, fixturesProblem } from '../../__tests__/integrityFixtures.js'

const bins = { ffmpeg: BINS.ffmpeg, flac: BINS.flac }
const stamp = { size: 1, mtime: 1, at: 1 }

/** The integrity issues a track with these decode facts has under the default checks. */
const hits = (decode: DecodeFacts, healthChecks?: unknown) =>
  trackHealth({}, { pictureTypes: [], probes: { decode: { ...stamp, ...decode } } }, healthPolicy({ tagSettings: {}, healthChecks }))
    .issues.map(i => [i.key, i.detail])

test('parseDecodeOutput reads errors, lengths, peak and bit depth from ffmpeg', () => {
  const out = [
    '[info]   Duration: 00:04:00.00, start: 0.000000, bitrate: 996 kb/s',
    '[info]   Stream #0:0: Audio: flac, 44100 Hz, stereo, s32 (24 bit)',
    '[info]   Stream #0:0: Audio: pcm_s16le, 44100 Hz, stereo, s16, 1411 kb/s',
    '[flac @ 0x5585125a6940] [error] invalid residual',
    '[Parsed_astats_0 @ 0x5585125a6940] [info] Peak level dB: -18.5',
    '[Parsed_astats_0 @ 0x5585125a6940] [info] Bit depth: 16/16',
    '[Parsed_astats_0 @ 0x5585125a6940] [info] Number of samples: 7408800',
  ].join('\n')
  assert.deepEqual(parseDecodeOutput(out), {
    error: 'invalid residual', headerSec: 240, storedBits: 24, decodedSec: 168, peakDb: -18.5, usedBits: 16,
  })
  // An estimated length is no header length; silence has no peak
  const vbr = parseDecodeOutput('[warning] Estimating duration from bitrate, this may be inaccurate\n[info]   Duration: 00:01:00.00\n[info] Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp\nPeak level dB: -inf')
  assert.equal(vbr.headerSec, null)
  assert.equal(vbr.peakDb, null)
  assert.equal(vbr.storedBits, null)
})

test('full decode: FLAC bit flips, cuts and MD5 mismatches are errors; a whole file passes', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  if (!(await hasBin(bins.flac))) return t.skip('flac not found')
  const f = (await fixtures())!
  const good = await decodeFacts(f.flac, bins)
  assert.equal(good.error, undefined)
  assert.equal(good.md5, 'ok')
  assert.ok(Math.abs(good.decodedSec! - 20) < 0.1)
  assert.deepEqual(hits(good), [])
  assert.ok((await decodeFacts(f.flacFlip, bins)).error)
  assert.ok((await decodeFacts(f.flacTrunc, bins)).error)
  const bad = await decodeFacts(f.flacBadMd5, bins)
  assert.equal(bad.md5, 'mismatch')
  assert.deepEqual(hits(bad), [['decode', 'The audio does not match the MD5 stored in the file']])
  assert.equal((await decodeFacts(f.flacNoMd5, bins)).md5, 'unset')
})

test('full decode: other formats', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  // Ogg pages carry a CRC; M4A cut short has no index
  assert.match((await decodeFacts(f.oggFlip, bins)).error!, /.+/)
  assert.match((await decodeFacts(f.m4aTrunc, bins)).error!, /moov atom not found/)
  // A cut-short MP3 decodes without error, but its header (Xing) still gives the full length
  const mp3 = await decodeFacts(f.mp3Trunc, bins)
  assert.equal(mp3.error, undefined)
  assert.deepEqual(hits(mp3).map(h => h[0]), ['length_mismatch'])
  assert.match(hits(mp3)[0][1]!, /^The header says 0:20, the audio is 0:1\d$/)
  // Its tolerance is a setting
  assert.deepEqual(hits(mp3, { integrity: { length_mismatch: { toleranceSeconds: 30 } } }), [])
  assert.deepEqual(hits(await decodeFacts(f.ogg, bins)), [])
})

test('full decode: silent files and fake 24-bit', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  assert.deepEqual(hits(await decodeFacts(f.flacSilent, { ffmpeg: BINS.ffmpeg })), [['silent', 'Digital silence']])
  // 16-bit audio padded to 24: some ffmpeg builds' noise leaves the lowest bits unused too
  const pad = hits(await decodeFacts(f.flacPad24, { ffmpeg: BINS.ffmpeg }))
  assert.deepEqual(pad.map(h => h[0]), ['fake_24bit'])
  assert.match(pad[0][1]!, /^Stored as 24-bit, but the samples use 1[0-6] bits$/)
  assert.deepEqual(hits(await decodeFacts(f.flac24, { ffmpeg: BINS.ffmpeg })), [])
  // Turned off, they are not checked
  assert.deepEqual(hits(await decodeFacts(f.flacSilent, { ffmpeg: BINS.ffmpeg }), { integrity: { silent: { enabled: false } } }), [])
})

test('inbox files: the full decode runs for every format; a decode error stops processing, other hits are warnings', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  const b = { ffprobe: BINS.ffprobe, ffmpeg: BINS.ffmpeg, flac: bins.flac }
  assert.deepEqual(await checkIntegrity(f.mp3, b), { ok: true, warnings: [] })
  // Before, only FLAC was decoded in full; ffprobe passed these
  assert.equal((await checkIntegrity(f.oggFlip, b)).ok, false)
  const mp3 = await checkIntegrity(f.mp3Trunc, b)
  assert.equal(mp3.ok, true)
  assert.deepEqual(mp3.warnings!.map(w => w.split(':')[0]), ['Header length matches the audio', 'MP3 LAME tag CRC'])
  assert.deepEqual((await checkIntegrity(f.mp3Flip, b)).warnings, ['MP3 LAME tag CRC: The audio does not match the CRC in the LAME tag: the file may be damaged, or a tool such as mp3gain changed it'])
  // With the decode checks off, ffprobe only reads the header
  const off = { integrity: Object.fromEntries(['decode', 'length_mismatch', 'silent', 'fake_24bit', 'mp3_crc'].map(id => [id, { enabled: false }])) }
  assert.deepEqual(await checkIntegrity(f.oggFlip, b, off), { ok: true, warnings: [] })
  assert.deepEqual(await checkIntegrity(f.flacFlip, { ...b, ffmpeg: '/nonexistent/ffmpeg' }), { ok: false, toolMissing: true, message: 'ffmpeg not found. Check Settings > Backend Tools' })
})

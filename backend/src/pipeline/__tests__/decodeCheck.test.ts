import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFacts, parseDecodeOutput, type DecodeFacts } from '../decodeCheck.js'
import { checkIntegrity } from '../integrity.js'
import { healthPolicy, storedTrackHealth, trackHealth } from '../health.js'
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
  assert.deepEqual(mp3.warnings!.map(w => w.split(':')[0]), ['Header length differs from the audio', 'MP3 audio does not match its CRC'])
  assert.deepEqual((await checkIntegrity(f.mp3Flip, b)).warnings, ['MP3 audio does not match its CRC: The audio does not match the CRC in the LAME tag: the file may be damaged, or a tool such as mp3gain changed it'])
  // With the decode checks off, ffprobe only reads the header
  const off = { integrity: Object.fromEntries(['decode', 'length_mismatch', 'silent', 'fake_24bit', 'mp3_crc'].map(id => [id, { enabled: false }])) }
  assert.deepEqual(await checkIntegrity(f.oggFlip, b, off), { ok: true, warnings: [] })
  assert.deepEqual(await checkIntegrity(f.flacFlip, { ...b, ffmpeg: '/nonexistent/ffmpeg' }), { ok: false, toolMissing: true, message: 'ffmpeg not found. Check Settings > Backend Tools' })
})

test('flac warnings are not errors: an ID3v2 warning before the real error is skipped', async () => {
  const { flacErrorLine } = await import('../decodeCheck.js')
  const out = [
    '1-01 White Riot.flac: WARNING, ID3v2 tag found. This is non-standard and strongly discouraged',
    '1-01 White Riot.flac: *** Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC',
  ].join('\n')
  assert.equal(flacErrorLine(out, '/music/A/1-01 White Riot.flac'), 'Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC')
  assert.equal(flacErrorLine('x.flac: WARNING, ID3v2 tag found. This is non-standard and strongly discouraged\n', '/m/x.flac'), null)
})

test('full decode: a FLAC file with ID3v2 in front and ID3v1 and APEv2 at the end decodes cleanly', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  if (!(await hasBin(bins.flac))) return t.skip('flac not found')
  const { readFile, writeFile } = await import('node:fs/promises')
  const { buildId3v1 } = await import('../../drivers/tagBlocks.js')
  const { apeBlock, id3Tag } = await import('../../__tests__/tagFixtures.js')
  const { textFrame } = await import('../../drivers/id3Tag.js')
  const f = (await fixtures())!
  const tagged = f.flac.replace(/\.flac$/, '-tagged.flac')
  await writeFile(tagged, Buffer.concat([
    id3Tag(3, [textFrame(3, 'TIT2', ['White Riot'])]), await readFile(f.flac), apeBlock([['Artist', 'A']]), buildId3v1({ title: 'White Riot' }).bytes,
  ]))
  const facts = await decodeFacts(tagged, bins)
  assert.equal(facts.error, undefined)
  assert.equal(facts.md5, 'ok')
  assert.deepEqual(hits(facts), [])
  // Damage is still found in such a file
  const buf = await readFile(tagged)
  buf[Math.floor(buf.length / 2)] ^= 0xff
  await writeFile(tagged, buf)
  assert.ok((await decodeFacts(tagged, bins)).error || (await decodeFacts(tagged, bins)).md5 === 'mismatch')
})

test('full decode: damage at the end is found even under a forged APEv2 footer', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  if (!(await hasBin(bins.flac))) return t.skip('flac not found')
  const { readFile, writeFile } = await import('node:fs/promises')
  const { apeBlock } = await import('../../__tests__/tagFixtures.js')
  const f = (await fixtures())!
  // Garbage over the last 40% of the audio, then an APEv2 footer (no
  // header) whose size claims all of it: it must not hide the damage
  const g = Buffer.from(await readFile(f.flac))
  const from = Math.floor(g.length * 0.6)
  for (let i = from; i < g.length; i += 7) g[i] ^= 0x55
  const ape = apeBlock([['Artist', 'X']]).subarray(32)
  const footer = ape.subarray(ape.length - 32)
  footer.writeUInt32LE(footer.readUInt32LE(12) + (g.length - from), 12)
  footer.writeUInt32LE(0, 20)
  const forged = f.flac.replace(/\.flac$/, '-forged.flac')
  await writeFile(forged, Buffer.concat([g, ape]))
  const facts = await decodeFacts(forged, bins)
  assert.ok(facts.error || facts.md5 === 'mismatch', JSON.stringify(facts))
})

test('a stored decode result whose "error" was flac\'s ID3v2 warning is marked for a re-check, not dropped', () => {
  const warning = '1-01 White Riot.flac: WARNING, ID3v2 tag found. This is non-standard and strongly discouraged'
  const row = (error: string) => ({
    tags_json: '{}', picture_types: '[3]', duration: '4:00', file_size: 1, file_mtime: 1,
    integrity_json: JSON.stringify({ decode: { ...stamp, error } }),
  })
  const policy = healthPolicy({ tagSettings: {} })
  assert.deepEqual(storedTrackHealth(row(warning), policy).issues.map(i => i.key), ['decode'])
  assert.match(storedTrackHealth(row(warning), policy).issues[0].detail!, /Needs a new decode check/)
  // A real error still counts
  assert.deepEqual(storedTrackHealth(row('invalid residual'), policy).issues.map(i => [i.key, i.detail]), [['decode', 'Decode error: invalid residual']])
})

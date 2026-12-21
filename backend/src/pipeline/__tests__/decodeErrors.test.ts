import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DECODE_CAUSES, classifyDecode, decodeAdvice, decodeIssueHint, mayBeTagBlocks, type DecodeCause } from '../decodeErrors.js'
import type { DecodeFacts } from '../decodeCheck.js'

const flac = (facts: DecodeFacts) => classifyDecode(facts, 'flac')

test('flac -t error codes map to a cause', () => {
  const line = (code: string) => `13 Meanest Man.flac: *** Got error code ${code}`
  assert.equal(flac({ error: line('2:FLAC__STREAM_DECODER_ERROR_STATUS_FRAME_CRC_MISMATCH') }), 'corrupt_frames')
  assert.equal(flac({ error: line('3:FLAC__STREAM_DECODER_ERROR_STATUS_UNPARSEABLE_STREAM') }), 'corrupt_frames')
  assert.equal(flac({ error: line('1:FLAC__STREAM_DECODER_ERROR_STATUS_BAD_HEADER') }), 'corrupt_frames')
  assert.equal(flac({ error: line('4:FLAC__STREAM_DECODER_ERROR_STATUS_BAD_METADATA') }), 'bad_metadata')
  assert.equal(flac({ error: 'ERROR while decoding metadata' }), 'bad_metadata')
  // Lost sync: the lengths tell a cut-short file from extra data around whole audio
  const lost = line('0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC')
  assert.equal(flac({ error: lost, headerSec: 20, decodedSec: 11.9 }), 'truncated')
  assert.equal(flac({ error: lost, headerSec: 20, decodedSec: 20 }), 'extra_data')
  assert.equal(flac({ error: lost }), 'lost_sync')
  // MD5
  assert.equal(flac({ md5: 'mismatch' }), 'md5_mismatch')
  assert.equal(flac({ md5: 'unset' }), 'md5_unset')
  assert.equal(flac({ md5: 'ok' }), null)
})

test('ffmpeg errors map to a cause, by format where the text is shared', () => {
  assert.equal(flac({ error: 'invalid residual', headerSec: 20, decodedSec: 12 }), 'truncated')
  // ffmpeg words junk after the audio as it does a damaged frame: Repair's preview tells them apart
  assert.equal(flac({ error: 'invalid coding type', headerSec: 20, decodedSec: 19.9 }), 'lost_sync')
  assert.equal(flac({ error: 'Error submitting packet to decoder: Invalid data found when processing input', headerSec: 20, decodedSec: 20 }), 'lost_sync')
  // ffmpeg could not open the file at all
  assert.equal(flac({ error: '/music/a.flac: Invalid data found when processing input' }), 'bad_metadata')
  assert.equal(flac({ error: 'Error opening input: Invalid data found when processing input' }), 'bad_metadata')
  assert.equal(classifyDecode({ error: 'Header missing' }, 'mp3'), 'mp3_junk')
  assert.equal(classifyDecode({ error: 'invalid new backstep -1' }, 'mp3'), 'mp3_frames')
  assert.equal(classifyDecode({ error: 'overread, skip -5 enddists: -3 -3' }, 'mp3'), 'mp3_frames')
  assert.equal(classifyDecode({ error: 'CRC mismatch 1234!' }, 'mp3'), 'mp3_frames')
  assert.equal(classifyDecode({ error: 'CRC mismatch!' }, 'ogg'), 'ogg_crc')
  assert.equal(classifyDecode({ error: 'CRC mismatch!' }, 'opus'), 'ogg_crc')
  assert.equal(classifyDecode({ error: 'moov atom not found' }, 'm4a'), 'm4a_index')
  assert.equal(classifyDecode({ error: 'Number of bands (48) exceeds limit (44).' }, 'm4a'), 'aac_frames')
  assert.equal(classifyDecode({ error: 'ffmpeg decoded no audio' }, 'mp3'), 'no_audio')
  assert.equal(classifyDecode({ error: 'ffmpeg timed out after 120s on /x.mp3' }, 'mp3'), 'tool_failed')
  assert.equal(classifyDecode({ error: 'something new' }, 'mp3'), 'unknown')
})

test('every cause says what happened, whether the audio is hurt, and what to do', () => {
  for (const [id, c] of Object.entries(DECODE_CAUSES)) {
    assert.ok(c.title && c.explanation && c.actionText, id)
    assert.ok(['intact', 'damaged', 'unknown'].includes(c.audio), id)
    assert.ok(['repair', 'replace', 'check', 'tags', 'none'].includes(c.action), id)
    // A lossless repair is only offered where the audio is intact or unknown (the preview proves it)
    if (c.action === 'repair') assert.notEqual(c.audio, 'damaged', id)
  }
  // Damaged audio frames: replace or re-rip; salvage only as an option
  for (const id of ['corrupt_frames', 'truncated'] as DecodeCause[]) {
    assert.equal(DECODE_CAUSES[id].action, 'replace')
    assert.equal(DECODE_CAUSES[id].salvage, true)
  }
  for (const id of ['extra_data', 'bad_metadata', 'md5_unset'] as DecodeCause[]) {
    assert.equal(DECODE_CAUSES[id].action, 'repair')
    assert.equal(DECODE_CAUSES[id].audio, 'intact')
  }
})

test('tag blocks of other formats are their own cause, left to Convert tag formats…', () => {
  const c = DECODE_CAUSES.nonstandard_tags
  assert.equal(c.title, 'Non-standard tags (audio intact)')
  assert.equal(c.audio, 'intact')
  assert.equal(c.action, 'tags')
  assert.match(c.actionText, /^Convert tag formats…/)
  // Repair never removes tag data, so it is not the fix here
  assert.equal(c.repairable, false)
  assert.equal(c.salvage, false)
})

const row = (format: string, decode: Partial<DecodeFacts> | null, structure?: object) => ({
  path: `/music/a.${format}`, format, file_size: 10, file_mtime: 5,
  integrity_json: JSON.stringify({
    ...(decode ? { decode: { size: 10, mtime: 5, at: 1, ...decode } } : {}),
    ...(structure ? { structure: { size: 10, mtime: 5, at: 1, ...structure } } : {}),
  }),
})

test('decodeAdvice: per file, with the raw line kept and repairs only for FLAC', () => {
  const lost = '*** Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC'
  const a = decodeAdvice('decode', row('flac', { error: lost, headerSec: 20, decodedSec: 20 })).advice!
  assert.equal(a.cause, 'extra_data')
  assert.equal(a.raw, lost)
  assert.equal(a.repair, true)
  assert.equal(a.salvage, false)
  const cut = decodeAdvice('decode', row('flac', { error: lost, headerSec: 20, decodedSec: 9 })).advice!
  assert.equal(cut.cause, 'truncated')
  assert.equal(cut.repair, false)
  assert.equal(cut.salvage, true)
  // The same cause on MP3: no repair here
  const mp3 = decodeAdvice('decode', row('mp3', { error: 'invalid new backstep -1' })).advice!
  assert.equal(mp3.repair, false)
  assert.equal(mp3.salvage, false)
  // The FLAC MD5 check: filled from the audio
  const md5 = decodeAdvice('flac_md5', row('flac', null, { flacMd5: 'unset' })).advice!
  assert.equal(md5.cause, 'md5_unset')
  assert.equal(md5.repair, true)
  // A file cut short, from the length check
  assert.equal(decodeAdvice('length_mismatch', row('flac', { headerSec: 20, decodedSec: 9 })).advice!.cause, 'truncated')
  // Other checks, and stale probes, get none
  assert.deepEqual(decodeAdvice('silent', row('flac', { peakDb: null })), {})
  assert.deepEqual(decodeAdvice('decode', { ...row('flac', { error: lost }), file_size: 11 }), {})
})

test('decodeAdvice: extra data that is a tag block at the end is non-standard tags, not junk', () => {
  const lost = 'Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC'
  const whole = { error: lost, headerSec: 20, decodedSec: 20 }
  // Read from the file's last bytes (the route does)
  const a = decodeAdvice('decode', row('flac', whole), ['id3v1']).advice!
  assert.equal(a.cause, 'nonstandard_tags')
  assert.equal(a.repair, false)
  assert.equal(a.raw, lost)
  assert.equal(decodeAdvice('decode', row('flac', { error: 'invalid sync code' }), ['apev2']).advice!.cause, 'nonstandard_tags')
  // Or from the tag blocks the scan found (the tag format check)
  const scanned = (blocks: object[]) => decodeAdvice('decode', row('flac', whole, { tagLayout: { container: 'flac', blocks } })).advice!.cause
  assert.equal(scanned([{ kind: 'apev2', at: 'end' }]), 'nonstandard_tags')
  // An ID3v2 tag in front makes no decode error: the error is elsewhere
  assert.equal(scanned([{ kind: 'id3v2', at: 'start', version: 3 }]), 'extra_data')
  // No tags at the end, or damage: as before
  assert.equal(decodeAdvice('decode', row('flac', whole), []).advice!.cause, 'extra_data')
  assert.equal(decodeAdvice('decode', row('flac', { error: lost, headerSec: 20, decodedSec: 9 }), ['id3v1']).advice!.cause, 'truncated')
  // MP3 has ID3v1 and APEv2 of its own
  assert.equal(decodeAdvice('decode', row('mp3', { error: 'Header missing' }), ['id3v1']).advice!.cause, 'mp3_junk')
  // Which advice is worth reading the file's ends for
  assert.equal(mayBeTagBlocks(decodeAdvice('decode', row('flac', whole)).advice), true)
  assert.equal(mayBeTagBlocks(decodeAdvice('decode', row('flac', { error: 'invalid sync code' })).advice), true)
  assert.equal(mayBeTagBlocks(decodeAdvice('decode', row('flac', { error: lost, headerSec: 20, decodedSec: 9 })).advice), false)
  assert.equal(mayBeTagBlocks(undefined), false)
})

test('decodeIssueHint sums up the files by what to do', () => {
  const adv = (format: string, decode: Partial<DecodeFacts>) => decodeAdvice('decode', row(format, decode)).advice!
  const lost = 'Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC'
  const hint = decodeIssueHint([
    adv('flac', { error: lost, headerSec: 20, decodedSec: 20 }),
    adv('flac', { error: 'Got error code 2:FLAC__STREAM_DECODER_ERROR_STATUS_FRAME_CRC_MISMATCH' }),
    adv('flac', { error: 'Got error code 2:FLAC__STREAM_DECODER_ERROR_STATUS_FRAME_CRC_MISMATCH' }),
  ])!
  assert.match(hint, /1 file can be repaired without changing the audio/)
  assert.match(hint, /2 files have damaged audio: replace or re-rip/)
  const tags = decodeIssueHint([decodeAdvice('decode', row('flac', { error: lost, headerSec: 20, decodedSec: 20 }), ['id3v1']).advice!])!
  assert.match(tags, /^1 file has non-standard tags \(audio intact\): Convert tag formats…/)
  assert.equal(decodeIssueHint([]), null)
})

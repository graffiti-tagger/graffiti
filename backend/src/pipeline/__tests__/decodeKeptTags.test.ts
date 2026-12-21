// A decode error that is only a tag block after a FLAC file's audio: its
// advice and its score follow the user's Tag formats setting. Removed (the
// default): Convert tag formats… is offered. Kept: nothing to do, and it is
// not damage.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeAdvice, decodeIssueHint, decodeKeptTags } from '../decodeErrors.js'
import { healthIssues, healthPolicy, storedTrackHealth } from '../health.js'
import { issueActions } from '../healthFixes.js'
import { normalizeTagFormats } from '../../tagFormats.js'
import type { DecodeFacts } from '../decodeCheck.js'

const LOST = 'Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC'
const WHOLE = { error: LOST, headerSec: 20, decodedSec: 20 }
const KEEP = normalizeTagFormats({ flac: { other: 'keep' } })
const REMOVE = normalizeTagFormats(undefined)

const row = (decode: Partial<DecodeFacts>, endBlocks: string[] = ['id3v1'], path = '/music/a.flac') => ({
  path, format: 'flac', file_size: 10, file_mtime: 5, tags_json: '{}', picture_types: '[]', duration: '0:20',
  integrity_json: JSON.stringify({
    decode: { size: 10, mtime: 5, at: 1, ...decode },
    structure: { size: 10, mtime: 5, at: 1, tagLayout: { container: 'flac', blocks: endBlocks.map(kind => ({ kind, at: 'end' })) } },
  }),
})

test('non-standard tags the setting removes: Convert tag formats… is offered for the file', () => {
  const a = decodeAdvice('decode', row(WHOLE), null, REMOVE).advice!
  assert.equal(a.cause, 'nonstandard_tags')
  assert.equal(a.convert, true)
  assert.equal(a.repair, false)
  // The decode issue's actions include the per-file convert
  assert.ok(issueActions({ kind: 'decode', key: 'decode' }).includes('convert_file_tags'))
  // Other causes don't offer it
  assert.equal(decodeAdvice('decode', row(WHOLE, []), null, REMOVE).advice!.convert, false)
})

test('non-standard tags the setting keeps: no action needed, with where to change it', () => {
  const a = decodeAdvice('decode', row(WHOLE), null, KEEP).advice!
  assert.equal(a.cause, 'kept_tags')
  assert.equal(a.audio, 'intact')
  assert.equal(a.action, 'none')
  assert.equal(a.convert, false)
  assert.equal(a.repair, false)
  assert.equal(a.salvage, false)
  assert.match(a.actionText, /Tag formats setting keeps/)
  assert.match(a.actionText, /no action is needed/i)
  assert.match(a.actionText, /Settings → Tags → Tag formats/)
  // From the file's last bytes too (the route reads them)
  assert.equal(decodeAdvice('decode', row(WHOLE, []), ['apev2'], KEEP).advice!.cause, 'kept_tags')
  // Damage is damage whatever the setting
  assert.equal(decodeAdvice('decode', row({ error: LOST, headerSec: 20, decodedSec: 9 }), null, KEEP).advice!.cause, 'truncated')
  assert.equal(decodeAdvice('decode', row(WHOLE, []), null, KEEP).advice!.cause, 'extra_data')
  // The issue's hint says so
  assert.match(decodeIssueHint([a])!, /^1 file has non-standard tags kept by your Tag formats setting \(audio intact\): no action needed/)
})

test('decodeKeptTags: only a tag block the setting keeps, after whole audio', () => {
  const probes = (r: ReturnType<typeof row>) => JSON.parse(r.integrity_json)
  assert.equal(decodeKeptTags(probes(row(WHOLE)), KEEP), true)
  assert.equal(decodeKeptTags(probes(row(WHOLE)), REMOVE), false)
  assert.equal(decodeKeptTags(probes(row(WHOLE, [])), KEEP), false)
  assert.equal(decodeKeptTags(probes(row({ error: LOST, headerSec: 20, decodedSec: 9 })), KEEP), false)
  assert.equal(decodeKeptTags(probes(row({ error: 'Got error code 2:FLAC__STREAM_DECODER_ERROR_STATUS_FRAME_CRC_MISMATCH' })), KEEP), false)
  assert.equal(decodeKeptTags(undefined, KEEP), false)
})

test('health: a decode error from tags the setting keeps is not scored as damage', () => {
  const keep = healthPolicy({ tagSettings: {}, tagFormats: { flac: { other: 'keep' } } })
  const remove = healthPolicy({ tagSettings: {} })
  const kept = storedTrackHealth(row(WHOLE), keep)
  assert.equal(kept.score, 100)
  const hit = kept.issues.find(i => i.key === 'decode')!
  assert.equal(hit.severity, 'info')
  // Removed by the setting: the decode error counts (and the Tag formats check flags it too)
  const counted = storedTrackHealth(row(WHOLE), remove)
  assert.ok(counted.score < 100)
  assert.equal(counted.issues.find(i => i.key === 'decode')!.severity, 'error')
  // Real damage counts whatever the setting
  assert.ok(storedTrackHealth(row({ error: LOST, headerSec: 20, decodedSec: 9 }), keep).score < 100)
})

test('healthIssues: the decode issue is info when every file has only kept tags', () => {
  const keep = healthPolicy({ tagSettings: {}, tagFormats: { flac: { other: 'keep' } } })
  const album = (r: ReturnType<typeof row>) => ({ ...r, album: 'A', albumartist: 'B' })
  const only = healthIssues([album(row(WHOLE, ['id3v1'], '/m/1.flac')), album(row(WHOLE, ['apev2'], '/m/2.flac'))], keep).issues.find(i => i.key === 'decode')!
  assert.equal(only.missing, 2)
  assert.equal(only.severity, 'info')
  // One damaged file among them: the issue counts
  const mixed = healthIssues([album(row(WHOLE, ['id3v1'], '/m/1.flac')), album(row({ error: LOST, headerSec: 20, decodedSec: 9 }, [], '/m/2.flac'))], keep).issues.find(i => i.key === 'decode')!
  assert.equal(mixed.severity, undefined)
})

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeFailure, logProcessEvent, reviewReason, reviewSummary } from '../process.js'
import { getDb } from '../../db.js'
import { queryEvents, setLogLevel } from '../../eventLog.js'

process.env.GT_DATA_DIR = await mkdtemp(join(tmpdir(), 'gt-process-log-'))
after(() => getDb().close())

const base = { acoustidMatches: [], tagIssues: [], artPresent: true, existingTags: {}, mbSearchCandidates: [], duplicatePath: null, isDuplicate: false }
const match = { id: 'rec', title: 'Keys To Your Heart', artist: 'The 101ers', artistId: 'a', durationMs: null, genres: [], releases: [] }

test('why a file was left for review', () => {
  // Confidence and threshold are fractions, as AcoustID and config.json have them
  assert.match(reviewReason({ ...base, bestMatch: match, confidence: 0.62 }, 0.85)!, /confidence 62% is below the 85% threshold/)
  assert.match(reviewReason({ ...base, bestMatch: null, confidence: 0 }, 0.85)!, /no AcoustID\/MusicBrainz match/)
  assert.match(reviewReason({ ...base, bestMatch: match, confidence: 0.99, isDuplicate: true, duplicatePath: '/music/A/01.flac' }, 0.85)!, /already in the library at \/music\/A\/01\.flac/)
  assert.match(reviewReason({ ...base, bestMatch: match, confidence: 0.99, albumMismatch: true }, 0.85)!, /album/)
  assert.equal(reviewReason({ ...base, bestMatch: match, confidence: 0.99 }, 0.85), null)
})

test('processing outcomes go to the event log', () => {
  setLogLevel('debug')
  const db = getDb()
  logProcessEvent({ path: '/inbox/a.flac', phase: 'done', result: { ...base, bestMatch: match, confidence: 0.97 } }, 0.85)
  logProcessEvent({ path: '/inbox/b.flac', phase: 'needs-review', result: { ...base, bestMatch: match, confidence: 0.62 } }, 0.85)
  logProcessEvent({ path: '/inbox/c.flac', phase: 'error', error: 'Integrity check failed: truncated' }, 85)
  logProcessEvent({ path: '/inbox/d.flac', step: 'acoustid', status: 'error', message: 'AcoustID 503' }, 85)
  logProcessEvent({ path: '/inbox/e.flac', phase: 'running' }, 85)
  const byPath = new Map(queryEvents(db, { source: 'process' }).events.map(e => [e.path, e]))
  assert.equal(byPath.get('/inbox/a.flac')?.level, 'info')
  assert.match(byPath.get('/inbox/a.flac')!.message, /Keys To Your Heart.*97%/)
  assert.equal(byPath.get('/inbox/b.flac')?.level, 'warn')
  assert.match(byPath.get('/inbox/b.flac')!.message, /review.*62% is below the 85% threshold/)
  assert.equal(byPath.get('/inbox/c.flac')?.level, 'error')
  assert.match(byPath.get('/inbox/c.flac')!.message, /truncated/)
  assert.equal(byPath.get('/inbox/d.flac')?.level, 'warn')
  assert.match(byPath.get('/inbox/d.flac')!.message, /acoustid.*AcoustID 503/)
  assert.equal(byPath.has('/inbox/e.flac'), false, '"running" is not an outcome')
  setLogLevel('info')
})

test('a tool failure becomes a short sentence, with the raw output as detail', () => {
  const err = Object.assign(new Error('Command failed: /usr/bin/fpcalc -json /inbox/a.flac\nERROR: Error decoding audio frame (Invalid data found)\n    at foo (bar.js:1)'), {
    code: 1, stderr: 'ERROR: Error decoding audio frame (Invalid data found when processing input)\n',
  })
  const f = describeFailure('Could not fingerprint the audio', err)
  assert.equal(f.message, 'Could not fingerprint the audio')
  assert.match(f.detail!, /Error decoding audio frame/)
  assert.match(f.detail!, /Command failed/)
})

test('stderr already in the error message is not repeated', () => {
  const stderr = 'ERROR: Error decoding audio frame\n'
  const err = Object.assign(new Error(`Command failed: fpcalc -json a.flac\n${stderr}`), { code: 3, stderr })
  const f = describeFailure('Could not fingerprint the audio', err)
  assert.equal(f.detail, 'Command failed: fpcalc -json a.flac\nERROR: Error decoding audio frame')
})

test('a missing tool says which one and where to set it', () => {
  const err = Object.assign(new Error('spawn /opt/bin/fpcalc ENOENT'), { code: 'ENOENT', path: '/opt/bin/fpcalc' })
  const f = describeFailure('Could not fingerprint the audio', err)
  assert.equal(f.message, 'fpcalc not found. Check Settings > Backend Tools')
  assert.match(f.detail!, /ENOENT/)
})

test('a failure detail is capped so a huge stderr dump stays readable', () => {
  const f = describeFailure('Could not read tags', Object.assign(new Error('boom'), { stderr: 'x'.repeat(20_000) }))
  assert.ok(f.detail!.length <= 4000)
})

test('a short reason for review, for the panel', () => {
  assert.equal(reviewSummary({ ...base, bestMatch: match, confidence: 0.62 }, 0.85), 'Match confidence 62% is below 85%')
  assert.equal(reviewSummary({ ...base, bestMatch: null, confidence: 0 }, 0.85), 'No match found')
  assert.equal(reviewSummary({ ...base, bestMatch: match, confidence: 0.99, isDuplicate: true, duplicatePath: '/music/A/01.flac' }, 0.85), 'Already in the library')
  assert.equal(reviewSummary({ ...base, bestMatch: match, confidence: 0.99, albumMismatch: true }, 0.85), 'Match is from a different album')
  assert.equal(reviewSummary({ ...base, bestMatch: match, confidence: 0.99, idMismatch: [{ key: 'musicbrainz_releaseid', file: 'a', match: 'b' }] }, 0.85), 'Match differs from the file\'s MusicBrainz IDs')
  assert.equal(reviewSummary({ ...base, bestMatch: match, confidence: 0.99 }, 0.85), null)
})

test('step failures keep their full detail in the event log', () => {
  const db = getDb()
  logProcessEvent({ path: '/inbox/f.flac', step: 'fingerprint', status: 'warn', message: 'Could not fingerprint the audio', detail: 'fpcalc: ERROR: decoding failed' }, 0.85)
  logProcessEvent({ path: '/inbox/g.flac', phase: 'error', error: 'The file is damaged or can\'t be decoded', detail: '[flac] frame CRC mismatch' }, 0.85)
  const byPath = new Map(queryEvents(db, { source: 'process' }).events.map(e => [e.path, e]))
  const f = byPath.get('/inbox/f.flac')!
  assert.equal(f.level, 'warn', 'a failed step is logged at the default level')
  assert.match(f.message, /fingerprint: Could not fingerprint the audio/)
  assert.equal(f.details?.detail, 'fpcalc: ERROR: decoding failed')
  const g = byPath.get('/inbox/g.flac')!
  assert.equal(g.level, 'error')
  assert.equal(g.details?.detail, '[flac] frame CRC mismatch')
})

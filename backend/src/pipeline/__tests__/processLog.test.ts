import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logProcessEvent, reviewReason } from '../process.js'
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

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  cancelFile,
  blankFileStatus, applyProcessEvent, failFile, fileOutcome, statusBadge, summarizeOutcomes, stepText, resultHealth, acceptedResult,
} from './processStatus.js'

const run = (...events) => events.reduce((fs, e) => applyProcessEvent(fs, e), { ...blankFileStatus(), phase: 'running' })
const P = '/inbox/A/01.flac'

test('a step keeps its short message and its raw detail apart', () => {
  const fs = run({ path: P, step: 'fingerprint', status: 'warn', message: 'Could not fingerprint the audio', detail: 'fpcalc: ERROR decoding' })
  assert.deepEqual(fs.steps.fingerprint, { status: 'warn', message: 'Could not fingerprint the audio', detail: 'fpcalc: ERROR decoding' })
})

test('a later event for a step replaces its old detail', () => {
  const fs = run(
    { path: P, step: 'musicbrainz', status: 'warn', message: 'MusicBrainz lookup failed', detail: 'HTTP 503' },
    { path: P, step: 'musicbrainz', status: 'ok', message: 'Artist - Title' },
  )
  assert.equal(fs.steps.musicbrainz.detail, null)
})

test('a failed file keeps the error, its detail, and stops showing steps as running', () => {
  const fs = run(
    { path: P, step: 'integrity', status: 'running' },
    { path: P, phase: 'error', error: 'The file is damaged or can\'t be decoded', detail: '[flac] CRC mismatch' },
  )
  assert.equal(fs.error, 'The file is damaged or can\'t be decoded')
  assert.equal(fs.errorDetail, '[flac] CRC mismatch')
  assert.equal(fs.steps.integrity.status, 'skipped')
  assert.equal(fileOutcome(fs), 'failed')
})

test('a file needing review keeps the reason', () => {
  const fs = run({ path: P, phase: 'needs-review', reason: 'No match found', result: { tagIssues: [] } })
  assert.equal(fs.reason, 'No match found')
  assert.equal(fileOutcome(fs), 'review')
})

test('any step error makes the file failed, whatever its phase says', () => {
  const fs = run(
    { path: P, step: 'integrity', status: 'error', message: 'The file is damaged or can\'t be decoded' },
    { path: P, phase: 'done', result: {} },
  )
  assert.equal(fileOutcome(fs), 'failed')
  assert.deepEqual(statusBadge(fs), { label: 'FAILED', tone: 'error' })
})

test('warnings alone do not fail a file', () => {
  const fs = run(
    { path: P, step: 'art', status: 'warn', message: 'No embedded cover art' },
    { path: P, phase: 'done', result: {} },
  )
  assert.equal(fileOutcome(fs), 'ready')
  assert.deepEqual(statusBadge(fs), { label: 'READY', tone: 'ok' })
})

test('a file left for review shows REVIEW', () => {
  assert.equal(fileOutcome({ ...blankFileStatus(), phase: 'needs-review' }), 'review')
  assert.equal(statusBadge({ ...blankFileStatus(), phase: 'needs-review' }).label, 'REVIEW')
})

test('tagged, ReplayGain and promoted files are ready, with their own labels', () => {
  assert.equal(fileOutcome({ ...blankFileStatus(), phase: 'tagged' }), 'ready')
  assert.equal(statusBadge({ ...blankFileStatus(), phase: 'tagged' }).label, 'TAGGED')
  assert.equal(statusBadge({ ...blankFileStatus(), phase: 'rg-done' }).label, 'RG DONE')
  assert.equal(statusBadge({ ...blankFileStatus(), phase: 'promoted' }).label, 'PROMOTED')
  assert.equal(fileOutcome({ ...blankFileStatus(), phase: 'running' }), 'running')
  assert.equal(fileOutcome(blankFileStatus()), 'idle')
})

test('a file that failed to promote is failed even though it was tagged', () => {
  const fs = failFile({ ...blankFileStatus(), phase: 'rg-done' }, 'A file already exists at /music/A/01.flac')
  assert.equal(fileOutcome(fs), 'failed')
  assert.equal(fs.error, 'A file already exists at /music/A/01.flac')
})

test('the overall summary counts ready, review and failed files', () => {
  const statuses = [
    { ...blankFileStatus(), phase: 'done' },
    { ...blankFileStatus(), phase: 'tagged' },
    { ...blankFileStatus(), phase: 'needs-review' },
    run({ path: P, step: 'integrity', status: 'error', message: 'x' }, { path: P, phase: 'error', error: 'x' }),
  ]
  const s = summarizeOutcomes(statuses)
  assert.equal(s.ready, 2)
  assert.equal(s.review, 1)
  assert.equal(s.failed, 1)
  assert.equal(s.text, '2 ready · 1 needs review · 1 failed')
})

test('the summary leaves out zero counts and says when work is still running', () => {
  assert.equal(summarizeOutcomes([{ ...blankFileStatus(), phase: 'done' }]).text, '1 ready')
  assert.equal(summarizeOutcomes([{ ...blankFileStatus(), phase: 'running' }, { ...blankFileStatus(), phase: 'done' }]).text, '1 running · 1 ready')
  assert.equal(summarizeOutcomes([blankFileStatus()]).text, '')
  assert.equal(summarizeOutcomes([{ ...blankFileStatus(), phase: 'needs-review' }, { ...blankFileStatus(), phase: 'needs-review' }]).text, '2 need review')
})

test('a long or multi-line message without detail is cut to its first line, with the rest as detail', () => {
  const raw = 'Command failed: /usr/bin/metaflac --export-tags-to=- /inbox/a.flac\n/inbox/a.flac: ERROR: reading metadata, status = "FLAC__METADATA_CHAIN_STATUS_NOT_A_FLAC_FILE"'
  const t = stepText({ status: 'warn', message: raw, detail: null })
  assert.equal(t.message, 'Command failed: /usr/bin/metaflac --export-tags-to=- /inbox/a.flac')
  assert.equal(t.detail, raw)
  const long = 'x'.repeat(200)
  const t2 = stepText({ status: 'warn', message: long, detail: null })
  assert.ok(t2.message.length <= 100)
  assert.equal(t2.detail, long)
})

test('a short message with detail is left as it is', () => {
  assert.deepEqual(stepText({ status: 'warn', message: 'Could not read the tags', detail: 'boom' }), { message: 'Could not read the tags', detail: 'boom' })
  assert.deepEqual(stepText({ status: 'ok', message: null, detail: null }), { message: null, detail: null })
})

test('a file cancelled part way is idle again, with a note, and its running step stops', () => {
  let fs = blankFileStatus()
  fs = applyProcessEvent(fs, { path: 'a', phase: 'running' })
  fs = applyProcessEvent(fs, { path: 'a', step: 'fingerprint', status: 'running' })
  fs = applyProcessEvent(fs, { path: 'a', phase: 'cancelled' })
  assert.equal(fs.phase, 'idle')
  assert.equal(fileOutcome(fs), 'idle')
  assert.equal(statusBadge(fs).label, 'IDLE')
  assert.equal(fs.note, 'Cancelled before this file finished')
  assert.equal(fs.steps.fingerprint.status, 'skipped')
  assert.equal(cancelFile({ ...blankFileStatus(), phase: 'running' }).phase, 'idle')
})

test('the health score is the backend\'s, from the tag settings', () => {
  assert.equal(resultHealth({ tagIssues: ['genre'], artPresent: true, health: 50, healthOnceTagged: 100 }), 50)
  assert.equal(resultHealth({ tagIssues: [], artPresent: true }), null, 'no score: the panel falls back to the steps')
  assert.equal(resultHealth(undefined), null)
  assert.equal(resultHealth({ health: 0 }), 0)
})

test('accepting a release clears the missing tags and takes the tagged score', () => {
  const result = { tagIssues: ['title', 'genre'], artPresent: false, health: 0, healthOnceTagged: 67 }
  assert.deepEqual(acceptedResult(result), { tagIssues: [], artPresent: false, health: 67, healthOnceTagged: 67 })
  assert.equal(acceptedResult(undefined), undefined)
})

test('art added after an accepted match marks the art step done; art not found says why', async () => {
  const { withAcceptedArt } = await import('./processStatus.js')
  const fs = run({ path: P, step: 'art', status: 'warn', message: 'No embedded cover art' }, { path: P, phase: 'needs-review', result: { artPresent: false } })
  const added = withAcceptedArt(fs, { added: [P], had: [], notFound: false }, P)
  assert.equal(added.steps.art.status, 'ok')
  assert.equal(added.steps.art.message, 'Added for the accepted release')
  assert.equal(added.result.artPresent, true)
  const missing = withAcceptedArt(fs, { added: [], had: [], notFound: true }, P)
  assert.equal(missing.steps.art.status, 'warn')
  assert.match(missing.steps.art.message, /no art for this release/)
  // A file that already had art is left as it was
  assert.equal(withAcceptedArt(fs, { added: [], had: [P], notFound: false }, P), fs)
})

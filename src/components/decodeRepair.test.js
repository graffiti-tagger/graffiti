import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AUDIO_WORD, ACTION_WORD, adviceGroups, adviceLink, previewRepair, runRepair, repairOutcome, salvageWarning } from './decodeRepair.js'

const advice = (cause, extra = {}) => ({
  cause, title: `Title of ${cause}`, explanation: 'why', audio: 'intact', action: 'repair', actionText: 'do this', raw: `raw ${cause}`, repair: true, salvage: false, ...extra,
})
const hit = (path, key, a) => ({ path, key, label: key, detail: `Decode error: ${a?.raw ?? ''}`, ...(a ? { advice: a } : {}) })

test('adviceGroups: files grouped by cause, most needing replacement first; hits without advice apart', () => {
  const hits = [
    hit('/m/a.flac', 'decode', advice('extra_data')),
    hit('/m/b.flac', 'decode', advice('corrupt_frames', { audio: 'damaged', action: 'replace', repair: false, salvage: true })),
    hit('/m/c.flac', 'decode', advice('extra_data')),
    hit('/m/d.mp3', 'decode', advice('mp3_frames', { audio: 'damaged', action: 'replace', repair: false })),
    hit('/m/e.flac', 'fake_lossless'),
  ]
  const { groups, other } = adviceGroups(hits)
  assert.deepEqual(groups.map(g => g.cause), ['corrupt_frames', 'mp3_frames', 'extra_data'])
  // Non-standard tags come after the files to replace or check
  const withTags = adviceGroups([...hits, hit('/m/t.flac', 'decode', advice('nonstandard_tags', { action: 'tags', repair: false }))])
  assert.deepEqual(withTags.groups.map(g => g.cause), ['corrupt_frames', 'mp3_frames', 'nonstandard_tags', 'extra_data'])
  assert.deepEqual(withTags.groups[2].repairPaths, [])
  const extra = groups.find(g => g.cause === 'extra_data')
  assert.deepEqual(extra.files.map(f => f.path), ['/m/a.flac', '/m/c.flac'])
  assert.deepEqual(extra.repairPaths, ['/m/a.flac', '/m/c.flac'])
  assert.deepEqual(extra.salvagePaths, [])
  assert.deepEqual(groups[0].salvagePaths, ['/m/b.flac'])
  assert.deepEqual(groups[1].repairPaths, [])
  assert.deepEqual(other.map(h => h.path), ['/m/e.flac'])
  // One file in two checks with the same cause is listed once
  const twice = adviceGroups([hit('/m/x.flac', 'decode', advice('truncated')), hit('/m/x.flac', 'length_mismatch', advice('truncated'))])
  assert.equal(twice.groups[0].files.length, 1)
})

test('every audio state and action has words', () => {
  for (const a of ['intact', 'damaged', 'unknown']) assert.ok(AUDIO_WORD[a])
  for (const a of ['repair', 'replace', 'check', 'tags']) assert.ok(ACTION_WORD[a])
  assert.equal(ACTION_WORD.tags, 'Convert tag formats…')
})

test('previewRepair and runRepair send only files the preview accepted, as previewed', async () => {
  const calls = []
  const sendJSON = async (url, method, body) => {
    calls.push([url, body])
    return { files: [
      { path: '/m/a.flac', size: 10, mtime: 5, refused: null, changes: ['x'], dropped: [], token: 'a'.repeat(64) },
      { path: '/m/b.flac', size: 0, mtime: 0, refused: 'damaged', changes: [], dropped: [], token: null },
    ] }
  }
  const plans = await previewRepair(sendJSON, ['/m/a.flac', '/m/b.flac'], 'lossless')
  assert.deepEqual(calls[0], ['/api/integrity/repair/preview', { paths: ['/m/a.flac', '/m/b.flac'], mode: 'lossless' }])
  const jobs = []
  await runRepair(async (url, body) => { jobs.push([url, body]); return { repaired: [], refused: [] } }, plans, 'lossless', true)
  // Each file goes with its preview token: the repair runs only on the bytes and plan previewed
  assert.deepEqual(jobs, [['/api/integrity/repair', { files: [{ path: '/m/a.flac', size: 10, mtime: 5, token: 'a'.repeat(64) }], mode: 'lossless', keepOriginal: true, confirmed: true }]])
  await assert.rejects(runRepair(async () => ({}), [plans[1]], 'lossless', true), /Nothing to repair/)
  await assert.rejects(previewRepair(async () => ({}), ['/m/a.flac'], 'lossless'), /Unexpected response/)
})

test('salvageWarning names the audio lost, per file and in total', () => {
  const text = salvageWarning([
    { path: '/m/a.flac', refused: null, loss: { seconds: 0.09, text: '0.09 s of damaged audio becomes silence at 0:06.' } },
    { path: '/m/b.flac', refused: null, loss: { seconds: 8.1, text: 'The last 8.1 s are missing.' } },
    { path: '/m/c.flac', refused: 'no', loss: null },
  ])
  assert.match(text, /about 8\.2 s of audio/)
  assert.match(text, /2 files/)
  assert.match(text, /holding folder/)
})

test('previewRepair asks for at most 50 files at a time, in order', async () => {
  const asked = []
  const sendJSON = async (url, method, body) => {
    asked.push(body.paths.length)
    return { files: body.paths.map(path => ({ path, refused: null })) }
  }
  const paths = Array.from({ length: 120 }, (_, i) => `/m/${i}.flac`)
  const plans = await previewRepair(sendJSON, paths, 'lossless')
  assert.deepEqual(asked, [50, 50, 20])
  assert.deepEqual(plans.map(p => p.path), paths)
})

test('repairOutcome: one line for the toast', () => {
  assert.equal(repairOutcome({ repaired: [{ path: '/m/a.flac' }], refused: [] }, 'lossless'), 'Repaired 1 file')
  assert.equal(repairOutcome({ repaired: [{}, {}], refused: [{ path: '/m/c.flac', error: 'changed since the preview' }] }, 'salvage'),
    'Salvaged 2 files; 1 not changed: c.flac: changed since the preview')
  // A copy left in the holding folder is named, so the user can find it
  const held = repairOutcome({ repaired: [], refused: [{ path: '/m/c.flac', error: 'not swapped', heldAt: '/m/.graffiti-duplicates/c.flac' }] }, 'lossless')
  assert.match(held, /A copy of the original is in the holding folder: \/m\/\.graffiti-duplicates\/c\.flac/)
})

test('non-standard tags: the files the tag format fix converts; tags kept by the setting: no action, a link to it', () => {
  const { groups } = adviceGroups([
    hit('/m/t.flac', 'decode', advice('nonstandard_tags', { action: 'tags', repair: false, convert: true })),
    hit('/m/k.flac', 'decode', advice('kept_tags', { action: 'none', repair: false, convert: false })),
    hit('/m/a.flac', 'decode', advice('extra_data')),
  ])
  assert.deepEqual(groups.map(g => g.cause), ['nonstandard_tags', 'extra_data', 'kept_tags'])
  assert.deepEqual(groups[0].convertPaths, ['/m/t.flac'])
  assert.deepEqual(groups[1].convertPaths, [])
  assert.deepEqual(groups[2].convertPaths, [])
  assert.equal(ACTION_WORD.none, 'No action needed')
  assert.deepEqual(adviceLink(groups[2].advice), { to: '/settings', state: { section: 'tags' }, label: 'Settings → Tags → Tag formats' })
  assert.equal(adviceLink(groups[0].advice), null)
})

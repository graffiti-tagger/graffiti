import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTION_LABEL, FIX_INFO, directFix, fixButtonLabel, groupButtons, loadFixes, musicBrainzCanFix, recheckTarget, runFixAction,
  surplusFiles, moveSurplusOut,
} from './healthFixes.js'

// Issues and groups as POST /api/library/health-issues sends them (healthFixes.ts)
const GAIN = { key: 'album_gain_differs', kind: 'album_gain_differs', missing: 3, total: 3, fix: 'replaygain', actions: ['replaygain'] }
const RG_TAG = { key: 'rg_track_gain', kind: 'missing_tag', missing: 1, total: 3, fix: 'replaygain', actions: ['replaygain'] }
const COVER = { key: 'cover_art', kind: 'missing_art', missing: 3, total: 3, fix: 'art', actions: ['art'] }
const DATE = { key: 'date', kind: 'missing_tag', missing: 3, total: 3, fix: 'musicbrainz', actions: ['musicbrainz'] }
const DECODE = { key: 'decode', kind: 'decode', missing: 1, total: 3, fix: 'file', actions: ['recheck'], severity: 'error' }
const MD5 = { key: 'flac_md5', kind: 'flac_md5', missing: 1, total: 3, fix: 'file', actions: ['recheck'], severity: 'info' }

const response = (issues, fixes, extra = {}) => ({ total: 3, issues, fixes, hasReleaseId: true, tracks: [], ...extra })
const PATHS = ['/m/A/01.flac', '/m/A/02.flac', '/m/A/03.flac']

// A fake sendJSON that logs every request and answers like the server
function fakeServer(healthIssues) {
  const log = []
  const sendJSON = async (url, method, body) => {
    log.push(url)
    if (url === '/api/library/health-issues') return healthIssues
    if (url === '/api/library/replaygain') return { ok: true }
    if (url === '/api/integrity/recheck') return { checked: body.paths.length, failed: [] }
    throw new Error(`unexpected request ${url}`)
  }
  return { log, sendJSON }
}

const MUSICBRAINZ_URL = /musicbrainz|\/api\/library\/fix\b|refetch|acoustid/

// What the Fix dialog does: load the issues, then the user runs every button it offers
async function openAndRunEverything(healthIssues) {
  const { log, sendJSON } = fakeServer(healthIssues)
  const opened = []
  const { fixes, tracks } = await loadFixes(sendJSON, PATHS)
  for (const group of fixes) {
    for (const action of groupButtons(group)) {
      await runFixAction(action, { sendJSON, group, tracks, paths: PATHS, open: a => opened.push(a) })
    }
  }
  return { log, opened, fixes }
}

test('Fix with only album gain issues runs ReplayGain and makes no MusicBrainz request', async () => {
  const { log, opened } = await openAndRunEverything(response([GAIN, RG_TAG], [{ fix: 'replaygain', keys: ['album_gain_differs', 'rg_track_gain'], actions: ['replaygain'] }]))
  assert.deepEqual(log, ['/api/library/health-issues', '/api/library/replaygain'])
  assert.deepEqual(opened, [])
})

test('Fix with only missing art opens the art step and makes no MusicBrainz request', async () => {
  const { log, opened } = await openAndRunEverything(response([COVER], [{ fix: 'art', keys: ['cover_art'], actions: ['art'] }]))
  assert.deepEqual(log, ['/api/library/health-issues'])
  assert.deepEqual(opened, ['art'])
})

test('Fix with missing art and album gain: the art step and ReplayGain, no MusicBrainz', async () => {
  const { log, opened } = await openAndRunEverything(response([GAIN, COVER], [
    { fix: 'art', keys: ['cover_art'], actions: ['art'] },
    { fix: 'replaygain', keys: ['album_gain_differs'], actions: ['replaygain'] },
  ]))
  assert.ok(!log.some(url => MUSICBRAINZ_URL.test(url)), log.join(', '))
  assert.deepEqual(opened, ['art'])
})

test('art without a release ID: MusicBrainz is a separate choice, never run with the art step', async () => {
  const fixes = [{ fix: 'art', keys: ['cover_art'], actions: ['art', 'find_release'], note: 'no MusicBrainz release ID' }]
  const { sendJSON, log } = fakeServer(response([COVER], fixes, { hasReleaseId: false }))
  const opened = []
  const { fixes: groups } = await loadFixes(sendJSON, PATHS)
  await runFixAction('art', { sendJSON, group: groups[0], paths: PATHS, open: a => opened.push(a) })
  assert.deepEqual(opened, ['art'])
  assert.deepEqual(log, ['/api/library/health-issues'])
  assert.deepEqual(groupButtons(groups[0]), ['art', 'find_release'])
})

test('a missing date offers only the MusicBrainz step', async () => {
  const { opened, fixes } = await openAndRunEverything(response([DATE], [{ fix: 'musicbrainz', keys: ['date'], actions: ['musicbrainz'] }]))
  assert.deepEqual(fixes.map(g => g.fix), ['musicbrainz'])
  assert.deepEqual(opened, ['musicbrainz'])
})

test('Re-check covers the files that fail the group\'s checks, and only those checks', async () => {
  const tracks = [{ path: PATHS[1], key: 'decode' }, { path: PATHS[2], key: 'fake_lossless' }]
  assert.deepEqual(recheckTarget({ keys: ['decode'] }, tracks, PATHS), { paths: [PATHS[1]], checks: ['decode'] })
  // No file is named (an album check): all of them
  assert.deepEqual(recheckTarget({ keys: ['x'] }, tracks, PATHS), { paths: PATHS, checks: ['x'] })
  const { log } = await openAndRunEverything(response([DECODE], [{ fix: 'file', keys: ['decode'], actions: ['recheck', 'open_library'] }], { tracks }))
  assert.deepEqual(log, ['/api/library/health-issues', '/api/integrity/recheck'])
})

test('spectrogram, repair and salvage are shown per file, not as group buttons', () => {
  assert.deepEqual(groupButtons({ actions: ['recheck', 'spectrogram', 'open_library'] }), ['recheck', 'open_library'])
  assert.deepEqual(groupButtons({ actions: ['recheck', 'repair_file', 'salvage_file', 'open_library'] }), ['recheck', 'open_library'])
})

test('directFix and fixButtonLabel: ReplayGain or art straight away when that is all there is', () => {
  assert.equal(directFix([GAIN]), 'replaygain')
  assert.equal(directFix([GAIN, RG_TAG]), 'replaygain')
  assert.equal(fixButtonLabel([GAIN]), 'Run ReplayGain')
  assert.equal(fixButtonLabel([GAIN], true), 'ReplayGain running…')
  assert.equal(directFix([COVER]), 'art')
  assert.equal(fixButtonLabel([COVER]), 'Add cover art')
  // Info hits don't count
  assert.equal(directFix([GAIN, MD5]), 'replaygain')
  assert.equal(directFix([GAIN, COVER]), null)
  assert.equal(fixButtonLabel([GAIN, COVER]), 'Fix…')
  assert.equal(directFix([DATE]), null)
  assert.equal(directFix([]), null)
  assert.equal(directFix(null), null)
})

test('musicBrainzCanFix: only issues a lookup fills', () => {
  assert.equal(musicBrainzCanFix([GAIN, COVER, DECODE]), false)
  assert.equal(musicBrainzCanFix([GAIN, DATE]), true)
  assert.equal(musicBrainzCanFix(undefined), false)
})

test('every fix and action the server can send has a title and a label', () => {
  for (const fix of ['musicbrainz', 'art', 'replaygain', 'manual', 'duplicates', 'file']) assert.ok(FIX_INFO[fix]?.title, fix)
  for (const a of ['musicbrainz', 'art', 'find_release', 'replaygain', 'edit_tags', 'recheck', 'spectrogram', 'review_match', 'open_library', 'review_duplicates', 'repair_file', 'salvage_file']) {
    assert.ok(ACTION_LABEL[a], a)
  }
})

test('loadFixes refuses an unexpected answer', async () => {
  await assert.rejects(loadFixes(async () => ({}), PATHS), /Unexpected response/)
})

test('the ReplayGain fix runs once over the whole album as Health counts it (album: true)', async () => {
  const bodies = []
  const runJob = async (url, body) => { bodies.push([url, body]); return undefined }
  const message = await runFixAction('replaygain', { runJob, paths: PATHS })
  assert.deepEqual(bodies, [['/api/library/replaygain', { paths: PATHS, album: true }]])
  assert.equal(message, 'ReplayGain written to 3 tracks')
})

test('a ReplayGain fix that leaves the album gain differing says why', async () => {
  const runJob = async () => ({ warning: '"A": album gain still differs. 2 different album gains.' })
  assert.equal(await runFixAction('replaygain', { runJob, paths: PATHS }), '"A": album gain still differs. 2 different album gains.')
})

test('ignored issues decide no fix', () => {
  const gain = { key: 'album_gain_differs', fix: 'replaygain' }
  const date = { key: 'date', fix: 'musicbrainz', ignored: true }
  assert.equal(directFix([gain, date]), 'replaygain')
  assert.equal(fixButtonLabel([gain, date]), 'Run ReplayGain')
  assert.equal(musicBrainzCanFix([gain, date]), false)
  assert.equal(directFix([date]), null)
})

test('surplus files: each with its own choices; moving out only once confirmed', async () => {
  const group = { fix: 'surplus', keys: ['surplus_tracks'], actions: ['keep_surplus', 'move_surplus', 'retag_surplus'] }
  assert.deepEqual(groupButtons(group), [], 'the choices are per file')
  const tracks = [
    { path: '/a/2.flac', key: 'surplus_tracks', detail: 'From the 2003 5-track release' },
    { path: '/a/1.flac', key: 'decode', detail: 'x' },
  ]
  assert.deepEqual(surplusFiles(group, tracks).map(f => f.path), ['/a/2.flac'])
  assert.equal(ACTION_LABEL.keep_surplus, 'Keep it')
  assert.ok(FIX_INFO.missing.text)

  const calls = []
  const send = async (url, method, body) => { calls.push([url, method, body]); return { moved: [{ path: '/a/2.flac', to: '/h/a/2.flac' }], errors: [] } }
  assert.equal(await moveSurplusOut(send, ['/a/2.flac'], () => false), null, 'not confirmed: nothing sent')
  assert.deepEqual(calls, [])
  const r = await moveSurplusOut(send, ['/a/2.flac'], () => true)
  assert.deepEqual(r.moved, [{ path: '/a/2.flac', to: '/h/a/2.flac' }])
  assert.deepEqual(calls, [['/api/library/surplus/move', 'POST', { paths: ['/a/2.flac'], confirmed: true }]])
})

test('the tag formats fix has its text and button', () => {
  assert.equal(FIX_INFO.tag_formats.title, 'Tag formats')
  assert.equal(ACTION_LABEL.convert_tag_formats, 'Convert tag formats…')
  assert.deepEqual(groupButtons({ fix: 'tag_formats', actions: ['convert_tag_formats'] }), ['convert_tag_formats'])
})

test('decode errors from non-standard tags: Convert tag formats… per file, not a button of the group', () => {
  assert.equal(ACTION_LABEL.convert_file_tags, 'Convert tag formats…')
  assert.deepEqual(groupButtons({ fix: 'file', actions: ['recheck', 'repair_file', 'salvage_file', 'convert_file_tags', 'open_library'] }), ['recheck', 'open_library'])
})

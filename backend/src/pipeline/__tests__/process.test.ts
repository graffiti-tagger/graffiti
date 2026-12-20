// Set DB to a temp dir before any imports touch the singleton
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { BINS, hasBin, makeSilentFlac, jsonResponse } from '../../__tests__/helpers.js'

const dbDir = join(tmpdir(), `gt-process-db-${Date.now()}`)
mkdirSync(dbDir, { recursive: true })
process.env.GT_DATA_DIR = dbDir

import { getDb } from '../../db.js'
import { processFiles } from '../process.js'
import { initDrivers } from '../../drivers/index.js'
import type { ProcessEvent, FileResult } from '../process.js'

// Prime the DB singleton
getDb()

// Mock fetch so no real network calls are made during processFiles
let originalFetch: typeof globalThis.fetch
const fetchLog: string[] = []

before(() => {
  // processFiles reads tags through the driver registry, as the server sets up at startup.
  initDrivers({ metaflac: BINS.metaflac })
  originalFetch = globalThis.fetch
  globalThis.fetch = async (url: RequestInfo) => {
    const u = String(url)
    fetchLog.push(u)

    if (u.includes('api.acoustid.org/v2/lookup')) {
      return jsonResponse({ status: 'ok', results: [] })  // no AcoustID match
    }
    if (u.includes('musicbrainz.org')) {
      return jsonResponse({
        id: 'test-rec',
        title: 'Test',
        length: 30000,
        'artist-credit': [{ artist: { id: 'art-1', name: 'Test Artist' } }],
        releases: [],
      })
    }
    return jsonResponse({})
  }
})

after(async () => {
  globalThis.fetch = originalFetch
  await rm(dbDir, { recursive: true, force: true })
})

beforeEach(() => {
  getDb().prepare('DELETE FROM tracks').run()
  fetchLog.length = 0
})

function collectEvents(events: ProcessEvent[]): {
  phases: Map<string, string>
  steps: Map<string, Map<string, string>>
} {
  const phases = new Map<string, string>()
  const steps = new Map<string, Map<string, string>>()

  for (const ev of events) {
    if ('phase' in ev) {
      phases.set(ev.path, ev.phase)
    } else if ('step' in ev) {
      if (!steps.has(ev.path)) steps.set(ev.path, new Map())
      steps.get(ev.path)!.set(ev.step, ev.status)
    }
  }
  return { phases, steps }
}

const testConfig = {
  libraryPath: '/tmp/lib',
  inboxPath: '/tmp/inbox',
  watchFolders: false,
  pathTemplate: '%albumartist%/%album%/%tracknumber% - %title%.%extension%',
  lowercaseExtension: true,
  padTrackNumber: false,
  musicbrainz: { username: '', password: '', acoustidUserKey: '' },
  bins: {
    metaflac: BINS.metaflac, vorbiscomment: 'vorbiscomment',
    AtomicParsley: 'AtomicParsley', fpcalc: BINS.fpcalc, rsgain: BINS.rsgain,
    ffprobe: BINS.ffprobe, ffmpeg: BINS.ffmpeg, flac: BINS.flac,
  },
  batchFlac: true,
  autoProcess: true,
  replaygainStandard: 'r128' as const,
  acoustidConfidenceThreshold: 0.85,
}

describe('processFiles — empty list', () => {
  test('resolves immediately with no events emitted', async () => {
    const events: ProcessEvent[] = []
    await processFiles([], testConfig, e => events.push(e))
    assert.equal(events.length, 0)
  })
})

describe('processFiles — single valid FLAC file', () => {
  test('emits running → step events → phase event for each file', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.fpcalc))) return

    const dir = mkdtempSync(join(tmpdir(), 'gt-proc-'))
    const f = join(dir, 'proc.flac')
    try {
      await makeSilentFlac(f)
      const events: ProcessEvent[] = []
      await processFiles([f], testConfig, e => events.push(e))

      const { phases, steps } = collectEvents(events)

      // Should have a final phase for this file
      assert.ok(phases.has(f), `No phase event for ${f}. Events: ${JSON.stringify(events)}`)

      // Expected steps (in order they should have been attempted)
      const fileSteps = steps.get(f)
      assert.ok(fileSteps?.has('integrity'), 'Should attempt integrity check')
      assert.ok(fileSteps?.has('audio'), 'Should attempt audio info')
      assert.ok(fileSteps?.has('fingerprint'), 'Should attempt fingerprinting')
      assert.ok(fileSteps?.has('duplicate'), 'Should check for duplicates')
      assert.ok(fileSteps?.has('tags'), 'Should check tag quality')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('phase is done or needs-review (not error) for a valid file', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.fpcalc))) return

    const dir = mkdtempSync(join(tmpdir(), 'gt-proc2-'))
    const f = join(dir, 'valid.flac')
    try {
      await makeSilentFlac(f)
      const events: ProcessEvent[] = []
      await processFiles([f], testConfig, e => events.push(e))
      const { phases } = collectEvents(events)
      const phase = phases.get(f)
      assert.ok(['done', 'needs-review'].includes(phase ?? ''),
        `Expected done or needs-review, got: ${phase}`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('processFiles — invalid / corrupt file', () => {
  test('emits error phase for a non-audio file', async () => {
    if (!(await hasBin(BINS.ffmpeg))) return

    const dir = mkdtempSync(join(tmpdir(), 'gt-proc-err-'))
    const f = join(dir, 'garbage.flac')
    try {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(f, Buffer.alloc(128, 0x00))

      const events: ProcessEvent[] = []
      await processFiles([f], testConfig, e => events.push(e))

      const { phases } = collectEvents(events)
      assert.equal(phases.get(f), 'error', 'Corrupt file should result in error phase')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('processFiles — concurrency', () => {
  test('processes multiple files without losing any', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.fpcalc))) return

    const N = 7  // more than CONCURRENCY (5)
    const dir = mkdtempSync(join(tmpdir(), 'gt-proc-conc-'))
    const files: string[] = []
    try {
      for (let i = 0; i < N; i++) {
        const f = join(dir, `track${i}.flac`)
        await makeSilentFlac(f)
        files.push(f)
      }

      const events: ProcessEvent[] = []
      await processFiles(files, testConfig, e => events.push(e))

      const { phases } = collectEvents(events)
      // Every file must have received a phase event
      for (const f of files) {
        assert.ok(phases.has(f), `Missing phase event for ${f}`)
      }
      assert.equal(phases.size, N)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('one failing file does not block other files from completing', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.fpcalc))) return

    const dir = mkdtempSync(join(tmpdir(), 'gt-proc-fail-'))
    const good = join(dir, 'good.flac')
    const bad  = join(dir, 'bad.flac')
    try {
      await makeSilentFlac(good)
      const { writeFile } = await import('node:fs/promises')
      await writeFile(bad, Buffer.alloc(64, 0x00))

      const events: ProcessEvent[] = []
      await processFiles([good, bad], testConfig, e => events.push(e))

      const { phases } = collectEvents(events)
      assert.ok(['done', 'needs-review'].includes(phases.get(good) ?? ''),
        `Good file should complete; got: ${phases.get(good)}`)
      assert.equal(phases.get(bad), 'error', 'Bad file should error')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('processFiles — result shape', () => {
  test('result attached to phase event has correct fields', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.fpcalc))) return

    const dir = mkdtempSync(join(tmpdir(), 'gt-proc-res-'))
    const f = join(dir, 'result.flac')
    try {
      await makeSilentFlac(f)
      const events: ProcessEvent[] = []
      await processFiles([f], testConfig, e => events.push(e))

      const phaseEv = events.find(e => 'phase' in e && e.path === f && e.phase !== 'running') as
        { path: string; phase: string; result?: FileResult } | undefined

      assert.ok(phaseEv, 'Should have a final phase event')
      if (phaseEv.phase !== 'error') {
        const r = phaseEv.result!
        assert.ok(r, 'Phase event should carry result')
        assert.ok(Array.isArray(r.acoustidMatches))
        assert.ok(typeof r.isDuplicate === 'boolean')
        assert.ok(typeof r.artPresent === 'boolean')
        assert.ok(Array.isArray(r.tagIssues))
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('processFiles — health follows the tag settings', () => {
  test('missing tags and the score come from the mandatory tags', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.fpcalc))) return
    const dir = mkdtempSync(join(tmpdir(), 'gt-proc-health-'))
    const f = join(dir, 'untagged.flac')
    try {
      await makeSilentFlac(f)
      const events: ProcessEvent[] = []
      const tagSettings = { genre: 'mandatory', title: 'mandatory', cover_art: 'mandatory', date: 'optional' } as const
      await processFiles([f], { ...testConfig, tagSettings }, e => events.push(e))
      const phaseEv = events.find(e => 'phase' in e && e.path === f && e.phase !== 'running' && e.result) as
        { result: FileResult } | undefined
      assert.ok(phaseEv, 'Should have a final phase event with a result')
      const r = phaseEv.result
      // Before: the six fixed tags (title, artist, album, albumartist, tracknumber, date)
      assert.deepEqual(r.tagIssues, ['genre', 'title'])
      assert.equal(r.artPresent, false)
      assert.equal(r.health, 0)
      assert.equal(r.healthOnceTagged, 67)
      const tagStep = events.find(e => 'step' in e && e.path === f && e.step === 'tags' && e.status !== 'running') as { message?: string } | undefined
      assert.equal(tagStep?.message, 'Missing: genre, title')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('processFiles — confident match keeps identifiers the file already has', () => {
  // A confident AcoustID match whose recording is on "Revolver". fpcalc is
  // replaced by a script so the match does not depend on a real fingerprint.
  let saved: typeof globalThis.fetch
  let dir: string
  let fpcalc: string
  before(async () => {
    saved = globalThis.fetch
    globalThis.fetch = async (url: RequestInfo) => {
      const u = String(url)
      if (u.includes('api.acoustid.org/v2/lookup')) {
        return jsonResponse({ status: 'ok', results: [{ id: 'match-aid', score: 0.97, recordings: [{ id: 'match-rec' }] }] })
      }
      if (u.includes('/ws/2/recording/')) {
        return jsonResponse({
          id: 'match-rec', title: 'Taxman', length: 1000,
          'artist-credit': [{ artist: { id: 'match-art', name: 'The Beatles' } }],
          releases: [{
            id: 'match-rel', title: 'Revolver', date: '1966-08-05', 'release-group': { id: 'match-rg' },
            media: [{ 'track-count': 14, tracks: [{ id: 'match-rt', number: '1' }] }],
          }],
        })
      }
      if (u.includes('musicbrainz.org')) return jsonResponse({ releases: [] })
      return jsonResponse({})
    }
    dir = await mkdtemp(join(tmpdir(), 'gt-proc-ids-'))
    fpcalc = join(dir, 'fpcalc')
    const { writeFile, chmod } = await import('node:fs/promises')
    await writeFile(fpcalc, '#!/bin/sh\necho \'{"duration": 1, "fingerprint": "AQAA"}\'\n')
    await chmod(fpcalc, 0o755)
  })
  after(async () => {
    globalThis.fetch = saved
    await rm(dir, { recursive: true, force: true })
  })

  async function processWithTags(name: string, tags: string[]) {
    const f = join(dir, name)
    await makeSilentFlac(f)
    const { execFileP } = await import('../../__tests__/helpers.js')
    await execFileP(BINS.metaflac, [...tags.map(t => `--set-tag=${t}`), f])
    const events: ProcessEvent[] = []
    await processFiles([f], { ...testConfig, bins: { ...testConfig.bins, fpcalc } }, e => events.push(e))
    const { stdout } = await execFileP(BINS.metaflac, ['--export-tags-to=-', f])
    const written: Record<string, string> = {}
    for (const line of stdout.split('\n')) {
      const i = line.indexOf('=')
      if (i > 0) written[line.slice(0, i).toLowerCase()] = line.slice(i + 1)
    }
    return { f, events, written }
  }

  test('a file without identifiers gets them filled', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { f, events, written } = await processWithTags('empty.flac', ['ALBUM=Revolver'])
    const phase = events.find(e => 'phase' in e && e.phase !== 'running') as { phase: string } | undefined
    assert.equal(phase?.phase, 'done', `events for ${f}: ${JSON.stringify(events)}`)
    // Under Picard's names
    assert.equal(written.musicbrainz_trackid, 'match-rec')
    assert.equal(written.musicbrainz_albumid, 'match-rel')
    assert.equal(written.acoustid_id, 'match-aid')
    assert.equal(written.title, 'Taxman')
  })

  // A different recording or release ID sends the file to review instead (see
  // "the file's own MusicBrainz IDs steer the match" below).
  test('a file with its own MusicBrainz release track and AcoustID ids keeps them, and the disagreement is reported', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { f, events, written } = await processWithTags('mine.flac', [
      'ALBUM=Revolver', 'MUSICBRAINZ_RELEASETRACKID=my-rt', 'ACOUSTID_ID=my-aid',
    ])
    assert.equal(written.musicbrainz_releasetrackid, 'my-rt')
    assert.equal(written.acoustid_id, 'my-aid')
    // Identifiers the file lacked are still filled
    assert.equal(written.musicbrainz_trackid, 'match-rec')
    assert.equal(written.musicbrainz_albumid, 'match-rel')

    const final = events.find(e => 'phase' in e && e.phase !== 'running') as { phase: string; result?: FileResult } | undefined
    assert.equal(final?.phase, 'done')
    assert.deepEqual(final?.result?.idConflicts?.map(c => c.key).sort(), ['acoustid_id', 'musicbrainz_releasetrackid'])
    const mbSteps = events.filter(e => 'step' in e && e.step === 'musicbrainz') as Array<{ status: string; message?: string }>
    const note = mbSteps[mbSteps.length - 1]
    assert.equal(note.status, 'warn')
    assert.match(note.message ?? '', /Taxman.*kept the file's/)

    const { queryEvents } = await import('../../eventLog.js')
    const logged = queryEvents(getDb(), { source: 'process' }).events.filter(e => e.path === f && e.level === 'warn')
    assert.ok(logged.some(e => /differ/.test(e.message)), `warn event for ${f}: ${JSON.stringify(logged)}`)
  })

  test('IDs under the names older Graffiti versions wrote steer the match, and are never changed', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    // The same IDs as the match: the standard fields are filled, the old tags stay
    const same = await processWithTags('old-names-same.flac', [
      'ALBUM=Revolver', 'MUSICBRAINZ_RECORDINGID=match-rec', 'MUSICBRAINZ_RELEASEID=match-rel', 'REMIXEDBY=Old Remixer',
    ])
    const done = same.events.find(e => 'phase' in e && e.phase !== 'running') as { phase: string; result?: FileResult } | undefined
    assert.equal(done?.phase, 'done', JSON.stringify(same.events))
    assert.equal(done?.result?.idMismatch, undefined)
    assert.equal(same.written.musicbrainz_trackid, 'match-rec')
    assert.equal(same.written.musicbrainz_albumid, 'match-rel')
    assert.equal(same.written.musicbrainz_recordingid, 'match-rec', 'old tag kept')
    assert.equal(same.written.musicbrainz_releaseid, 'match-rel', 'old tag kept')
    assert.equal(same.written.remixedby, 'Old Remixer')

    // A different recording ID: the match is not the file's recording, so it
    // goes to review and nothing is written
    const other = await processWithTags('old-names-other.flac', ['ALBUM=Revolver', 'MUSICBRAINZ_RECORDINGID=old-rec'])
    const final = other.events.find(e => 'phase' in e && e.phase !== 'running') as { phase: string; result?: FileResult } | undefined
    assert.deepEqual(final?.result?.idMismatch?.map(c => c.key), ['musicbrainz_recordingid'], JSON.stringify(other.events))
    assert.equal(other.written.musicbrainz_trackid, undefined)
    assert.equal(other.written.musicbrainz_recordingid, 'old-rec')
  })
})

describe('processFiles — the file\'s own MusicBrainz IDs steer the match', () => {
  // AcoustID's best result holds two recordings; the file is tagged with the
  // second, and with a release that MusicBrainz titles differently.
  let saved: typeof globalThis.fetch
  let dir: string
  let fpcalc: string
  const releaseLookups: string[] = []
  before(async () => {
    saved = globalThis.fetch
    globalThis.fetch = async (url: RequestInfo) => {
      const u = String(url)
      if (u.includes('api.acoustid.org/v2/lookup')) {
        return jsonResponse({ status: 'ok', results: [{ id: 'aid-1', score: 0.97, recordings: [{ id: 'rec-other' }, { id: 'rec-mine' }] }] })
      }
      if (u.includes('/ws/2/recording/rec-mine')) {
        return jsonResponse({
          id: 'rec-mine', title: 'Back in the U.S.S.R.', length: 1000,
          'artist-credit': [{ artist: { id: 'beatles', name: 'The Beatles' } }],
          releases: [
            { id: 'rel-comp', title: '1967–1970', date: '1973', 'release-group': { id: 'rg-blue' }, media: [{ 'track-count': 14, tracks: [{ id: 'rt-comp', number: '5' }] }] },
            { id: 'rel-mine', title: 'The Beatles', date: '1968-11-22', 'release-group': { id: 'rg-white' }, media: [{ 'track-count': 17, tracks: [{ id: 'rt-mine', number: '1' }] }, { 'track-count': 13 }] },
          ],
        })
      }
      if (u.includes('/ws/2/recording/')) {
        return jsonResponse({ id: 'rec-other', title: 'Wrong', 'artist-credit': [], releases: [] })
      }
      if (u.includes('/ws/2/release/')) {
        const id = u.split('/ws/2/release/')[1].split('?')[0]
        releaseLookups.push(id)
        const recordingId = id === 'rel-deluxe' ? 'rec-mine' : 'rec-unrelated'
        return jsonResponse({
          id, title: 'The Beatles (Deluxe)', date: '2018-11-09', 'release-group': { id: 'rg-white' },
          'artist-credit': [{ name: 'The Beatles', artist: { id: 'beatles', name: 'The Beatles' } }],
          media: [{ position: 1, tracks: [{ id: 'rt-deluxe', number: '1', position: 1, title: 'Back in the U.S.S.R.', recording: { id: recordingId } }] }],
        })
      }
      if (u.includes('musicbrainz.org')) return jsonResponse({ releases: [] })
      return jsonResponse({})
    }
    dir = await mkdtemp(join(tmpdir(), 'gt-proc-own-ids-'))
    fpcalc = join(dir, 'fpcalc')
    const { writeFile, chmod } = await import('node:fs/promises')
    await writeFile(fpcalc, '#!/bin/sh\necho \'{"duration": 1, "fingerprint": "AQAA"}\'\n')
    await chmod(fpcalc, 0o755)
  })
  after(async () => {
    globalThis.fetch = saved
    await rm(dir, { recursive: true, force: true })
  })

  async function processWithTags(name: string, tags: string[]) {
    const f = join(dir, name)
    await makeSilentFlac(f)
    const { execFileP } = await import('../../__tests__/helpers.js')
    await execFileP(BINS.metaflac, [...tags.map(t => `--set-tag=${t}`), f])
    const events: ProcessEvent[] = []
    await processFiles([f], { ...testConfig, bins: { ...testConfig.bins, fpcalc } }, e => events.push(e))
    const { stdout } = await execFileP(BINS.metaflac, ['--export-tags-to=-', f])
    const written: Record<string, string> = {}
    for (const line of stdout.split('\n')) {
      const i = line.indexOf('=')
      if (i > 0) written[line.slice(0, i).toLowerCase()] = line.slice(i + 1)
    }
    const final = events.find(e => 'phase' in e && e.phase !== 'running') as { phase: string; result?: FileResult } | undefined
    const { queryEvents } = await import('../../eventLog.js')
    const logged = queryEvents(getDb(), { source: 'process' }).events.filter(e => e.path === f)
    return { f, events, written, final, logged }
  }

  test('the file\'s recording and release are chosen, and the file is ready', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { events, written, final, logged } = await processWithTags('white.flac', [
      'ALBUM=The White Album', 'MUSICBRAINZ_TRACKID=rec-mine', 'MUSICBRAINZ_ALBUMID=rel-mine',
    ])
    assert.equal(final?.phase, 'done', JSON.stringify(events))
    assert.equal(final?.result?.bestMatch?.id, 'rec-mine')
    assert.equal(final?.result?.albumMismatch, undefined)
    assert.equal(final?.result?.existingTags.musicbrainz_releaseid, 'rel-mine')
    assert.equal(written.album, 'The White Album', 'the user\'s album title is kept')
    assert.equal(written.musicbrainz_releasetrackid, 'rt-mine', 'gaps are filled from the file\'s release')
    assert.equal(written.musicbrainz_releasegroupid, 'rg-white')
    assert.ok(logged.some(e => e.level === 'info' && /file's MusicBrainz IDs/.test(e.message) && /rel-mine/.test(e.message)),
      JSON.stringify(logged))
  })

  test('the file\'s release, missing from the recording\'s list, is looked up directly', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    releaseLookups.length = 0
    const { events, written, final } = await processWithTags('deluxe.flac', [
      'ALBUM=The Beatles (Deluxe)', 'MUSICBRAINZ_TRACKID=rec-mine', 'MUSICBRAINZ_ALBUMID=rel-deluxe',
    ])
    assert.deepEqual(releaseLookups, ['rel-deluxe'])
    assert.equal(final?.phase, 'done', JSON.stringify(events))
    assert.equal(written.musicbrainz_releasetrackid, 'rt-deluxe')
  })

  test('a match that disagrees with the file\'s release goes to review and writes nothing', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { events, written, final, logged } = await processWithTags('elsewhere.flac', [
      'ALBUM=The Beatles', 'MUSICBRAINZ_ALBUMID=rel-elsewhere',
    ])
    assert.equal(final?.phase, 'needs-review', JSON.stringify(events))
    assert.deepEqual(final?.result?.idMismatch?.map(m => m.key), ['musicbrainz_releaseid'])
    assert.equal(written.musicbrainz_trackid, undefined, 'nothing is filled before review')
    assert.equal(written.title, undefined)
    const review = logged.find(e => e.level === 'warn' && /Left for review/.test(e.message))
    assert.match(review?.message ?? '', /musicbrainz_releaseid.*rel-elsewhere/, JSON.stringify(logged))
  })

  test('a recording ID under the old MUSICBRAINZ_RECORDINGID name steers the match when MUSICBRAINZ_TRACKID is empty', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { events, written, final } = await processWithTags('otherrec.flac', ['ALBUM=The Beatles', 'MUSICBRAINZ_RECORDINGID=rec-unknown'])
    assert.equal(final?.phase, 'needs-review', JSON.stringify(events))
    assert.deepEqual(final?.result?.idMismatch?.map(m => m.key), ['musicbrainz_recordingid'])
    assert.equal(written.musicbrainz_recordingid, 'rec-unknown', 'the old tag is only read')
  })

  test('a recording ID under Picard\'s MUSICBRAINZ_TRACKID steers the match and is not written twice', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { events, written, final } = await processWithTags('picard.flac', [
      'ALBUM=The White Album', 'MUSICBRAINZ_TRACKID=rec-mine', 'MUSICBRAINZ_ALBUMID=rel-mine',
    ])
    assert.equal(final?.phase, 'done', JSON.stringify(events))
    assert.equal(final?.result?.bestMatch?.id, 'rec-mine')
    assert.equal(written.musicbrainz_trackid, 'rec-mine')
    assert.equal(written.musicbrainz_recordingid, undefined, 'no second recording ID tag')
    assert.equal(written.musicbrainz_releasetrackid, 'rt-mine')
  })

  test('a different recording ID under Picard\'s MUSICBRAINZ_TRACKID goes to review', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe)) || !(await hasBin(BINS.metaflac))) return
    const { events, written, final } = await processWithTags('picard-other.flac', ['ALBUM=The Beatles', 'MUSICBRAINZ_TRACKID=rec-unknown'])
    assert.equal(final?.phase, 'needs-review', JSON.stringify(events))
    assert.deepEqual(final?.result?.idMismatch?.map(m => m.key), ['musicbrainz_recordingid'])
    assert.equal(written.title, undefined, 'nothing is written before review')
  })
})

describe('processFiles — a failing tool gives a short message, and the raw output as detail', () => {
  let dir: string
  let fpcalc: string
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gt-proc-failtool-'))
    fpcalc = join(dir, 'fpcalc')
    const { writeFile, chmod } = await import('node:fs/promises')
    await writeFile(fpcalc, '#!/bin/sh\necho "ERROR: Error decoding audio frame (Invalid data found when processing input)" >&2\nexit 3\n')
    await chmod(fpcalc, 0o755)
  })
  after(async () => { await rm(dir, { recursive: true, force: true }) })

  test('fingerprint step', async () => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.ffprobe))) return
    const f = join(dir, 'a.flac')
    await makeSilentFlac(f)
    const events: ProcessEvent[] = []
    await processFiles([f], { ...testConfig, bins: { ...testConfig.bins, fpcalc } }, e => events.push(e))
    const fp = events.filter(e => 'step' in e && e.step === 'fingerprint').at(-1) as Extract<ProcessEvent, { step: string }>
    assert.equal(fp.status, 'warn')
    assert.equal(fp.message, 'Could not fingerprint the audio')
    assert.match(fp.detail ?? '', /Error decoding audio frame/)
    const ac = events.filter(e => 'step' in e && e.step === 'acoustid').at(-1) as Extract<ProcessEvent, { step: string }>
    assert.equal(ac.message, 'Skipped: no fingerprint')
    const final = events.filter(e => 'phase' in e && e.phase !== 'running').at(-1) as Extract<ProcessEvent, { phase: string }>
    assert.equal(final.phase, 'needs-review')
    assert.equal(final.reason, 'No match found')
  })

  test('a corrupt file fails with a short reason; the decoder output is the detail', async () => {
    if (!(await hasBin(BINS.ffmpeg))) return
    const f = join(dir, 'garbage.flac')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(f, Buffer.alloc(128, 0x00))
    const events: ProcessEvent[] = []
    await processFiles([f], testConfig, e => events.push(e))
    const integrity = events.filter(e => 'step' in e && e.step === 'integrity').at(-1) as Extract<ProcessEvent, { step: string }>
    assert.equal(integrity.status, 'error')
    assert.equal(integrity.message, 'The file is damaged or can\'t be decoded')
    assert.ok(integrity.detail)
    const final = events.filter(e => 'phase' in e).at(-1) as Extract<ProcessEvent, { phase: string }>
    assert.equal(final.phase, 'error')
    assert.equal(final.error, 'The file is damaged or can\'t be decoded')
    assert.equal(final.detail, integrity.detail)
  })
})

describe('hasEmbeddedArt uses the front cover rule health uses', () => {
  test('a back cover alone is not cover art; Ogg and M4A are read, not assumed', async t => {
    if (!(await hasBin(BINS.ffmpeg)) || !(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.vorbiscomment)) || !(await hasBin(BINS.AtomicParsley))) return t.skip('needs ffmpeg, metaflac, vorbiscomment and AtomicParsley')
    const { hasEmbeddedArt } = await import('../process.js')
    const { addEmbeddedArt } = await import('../../art.js')
    const { execFileP, makeSilentOgg, makeSilentM4a } = await import('../../__tests__/helpers.js')
    const { readFile } = await import('node:fs/promises')
    initDrivers(BINS)
    const dir = await mkdtemp(join(tmpdir(), 'gt-hasart-'))
    try {
      const png = join(dir, 'c.png')
      await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=4x4', '-frames:v', '1', png])
      const image = await readFile(png)
      const flac = join(dir, 'a.flac')
      await makeSilentFlac(flac)
      assert.equal(await hasEmbeddedArt(flac), false)
      await addEmbeddedArt(flac, image, 'image/png', 4, BINS)
      assert.equal(await hasEmbeddedArt(flac), false, 'back cover only')
      await addEmbeddedArt(flac, image, 'image/png', 3, BINS)
      assert.equal(await hasEmbeddedArt(flac), true)

      const ogg = join(dir, 'a.ogg')
      await makeSilentOgg(ogg)
      assert.equal(await hasEmbeddedArt(ogg), false)
      await addEmbeddedArt(ogg, image, 'image/png', 3, BINS)
      assert.equal(await hasEmbeddedArt(ogg), true)

      const m4a = join(dir, 'a.m4a')
      await makeSilentM4a(m4a)
      assert.equal(await hasEmbeddedArt(m4a), false)
      await addEmbeddedArt(m4a, image, 'image/png', 3, BINS)
      assert.equal(await hasEmbeddedArt(m4a), true)
    } finally {
      initDrivers({ metaflac: BINS.metaflac })
      await rm(dir, { recursive: true, force: true })
    }
  })
})

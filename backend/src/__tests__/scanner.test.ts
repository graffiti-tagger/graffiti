// Must set GT_DATA_DIR before any db.ts import so the singleton uses our temp path
import { chmod, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentMp3 } from './helpers.js'

// Point the DB singleton at a temp dir unique to this test file
const dbDir = mkdtempSync(join(tmpdir(), 'gt-scanner-db-'))
process.env.GT_DATA_DIR = dbDir

import { getDb, upsertTrack } from '../db.js'
import { queryEvents } from '../eventLog.js'
import { rescanFile, scanLibrary, rebuildLibrary } from '../scanner.js'
import { TagDrivers } from '../drivers/index.js'
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { addEmbeddedArt } from '../art.js'
import { getHealthSummary } from '../db.js'
import { healthPolicy } from '../pipeline/health.js'


const driver = new TagDrivers({ metaflac: BINS.metaflac })

let tmpLib: string

before(async () => {
  tmpLib = await mkdtemp(join(tmpdir(), 'gt-scanner-lib-'))
  // Prime the DB singleton using our tmp dir
  getDb()
})

after(async () => {
  await rm(tmpLib, { recursive: true, force: true })
  await rm(dbDir, { recursive: true, force: true })
})

beforeEach(() => {
  // Clear tracks between tests for isolation
  getDb().prepare('DELETE FROM tracks').run()
})

describe('rescanFile', () => {
  test('inserts a new track into the DB', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const f = join(tmpLib, 'rescan1.flac')
    await makeSilentFlac(f)
    await driver.writeTags(f, { title: 'Rescan Track', artist: 'Rescan Artist', tracknumber: '1' })

    await rescanFile(f, driver)

    const db = getDb()
    const row = db.prepare('SELECT * FROM tracks WHERE path = ?').get(f) as { title: string; artist: string } | undefined
    assert.ok(row, 'track should be in DB after rescanFile')
    assert.equal(row.title, 'Rescan Track')
    assert.equal(row.artist, 'Rescan Artist')
  })

  test('updates an existing track when called again', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const f = join(tmpLib, 'rescan2.flac')
    await makeSilentFlac(f)
    await driver.writeTags(f, { title: 'Before' })
    await rescanFile(f, driver)

    await driver.writeTags(f, { title: 'After' })
    await rescanFile(f, driver)

    const db = getDb()
    const row = db.prepare('SELECT * FROM tracks WHERE path = ?').get(f) as { title: string } | undefined
    assert.equal(row?.title, 'After')
  })
})

describe('scanLibrary', () => {
  test('discovers FLAC files and inserts them', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const dir = join(tmpLib, 'scan-lib')
    mkdirSync(dir, { recursive: true })

    const f1 = join(dir, 'track1.flac')
    const f2 = join(dir, 'track2.flac')
    await makeSilentFlac(f1)
    await makeSilentFlac(f2)
    await driver.writeTags(f1, { title: 'T1', artist: 'A', tracknumber: '1' })
    await driver.writeTags(f2, { title: 'T2', artist: 'A', tracknumber: '2' })

    const result = await scanLibrary(dir, driver)

    assert.equal(result.added, 2)
    assert.equal(result.scanned, 2)
    assert.equal(result.errors, 0)
    assert.ok(result.durationMs >= 0)

    const db = getDb()
    const count = (db.prepare('SELECT COUNT(*) as c FROM tracks WHERE path LIKE ?').get(`${dir}%`) as { c: number }).c
    assert.equal(count, 2)
  })

  test('skips unchanged files on second scan (mtime unchanged)', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const dir = join(tmpLib, 'scan-skip')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'skip.flac')
    await makeSilentFlac(f)

    const first = await scanLibrary(dir, driver)
    assert.equal(first.added, 1)

    const second = await scanLibrary(dir, driver)
    assert.equal(second.added, 0)
    assert.equal(second.updated, 0)
    assert.equal(second.skipped, 1)
  })

  test('updates a file when mtime changes', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const dir = join(tmpLib, 'scan-update')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'update.flac')
    await makeSilentFlac(f)
    await driver.writeTags(f, { title: 'Original' })

    await scanLibrary(dir, driver)

    // Write new tags first, then bump mtime via utimes so the final mtime on disk
    // is guaranteed to differ from what the first scan stored. (writeTags itself
    // updates mtime, but only to "now", which may still be the same second.)
    await driver.writeTags(f, { title: 'Updated' })
    const now = new Date()
    const future = new Date(now.getTime() + 2000)
    await utimes(f, future, future)

    const second = await scanLibrary(dir, driver)
    assert.equal(second.updated, 1)
    assert.equal(second.skipped, 0)

    const db = getDb()
    const row = db.prepare('SELECT title FROM tracks WHERE path = ?').get(f) as { title: string } | undefined
    assert.equal(row?.title, 'Updated')
  })

  test('removes DB entries for files deleted from disk', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const dir = join(tmpLib, 'scan-remove')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'gone.flac')
    await makeSilentFlac(f)
    // Keep the folder non-empty: an empty library folder with indexed tracks is refused
    await writeFile(join(dir, 'cover.jpg'), '')

    await scanLibrary(dir, driver)
    const db = getDb()
    const before = db.prepare('SELECT COUNT(*) as c FROM tracks WHERE path = ?').get(f) as { c: number }
    assert.equal(before.c, 1)

    await rm(f)
    const result = await scanLibrary(dir, driver)
    assert.equal(result.removed, 1)

    const after = db.prepare('SELECT COUNT(*) as c FROM tracks WHERE path = ?').get(f) as { c: number }
    assert.equal(after.c, 0)
  })
})

describe('rebuildLibrary', () => {
  test('refuses to run when the library folder is missing, and keeps the index', async () => {
    addFakeTrack('/elsewhere/kept.flac')
    await assert.rejects(rebuildLibrary(join(tmpLib, 'no-such-folder'), driver), /not found/)
    assert.equal(trackCount(), 1)
  })

  test('re-reads files whose modification time did not change', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const dir = join(tmpLib, 'rebuild-reread')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'reread.flac')
    await makeSilentFlac(f)
    await driver.writeTags(f, { title: 'On disk' })
    await scanLibrary(dir, driver)
    getDb().prepare("UPDATE tracks SET title = 'Stale' WHERE path = ?").run(f)

    const result = await rebuildLibrary(dir, driver)
    assert.equal(result.updated, 1)
    assert.equal(result.skipped, 0)
    const row = getDb().prepare('SELECT title FROM tracks WHERE path = ?').get(f) as { title: string }
    assert.equal(row.title, 'On disk')
  })

  test('wipes existing tracks and rescans', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return

    const dir = join(tmpLib, 'rebuild')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'rebuild.flac')
    await makeSilentFlac(f)

    // Insert a stale entry manually
    const db = getDb()
    db.prepare(`
      INSERT INTO tracks (path, format, tags_json) VALUES ('/stale/path.flac', 'flac', '{}')
    `).run()

    const result = await rebuildLibrary(dir, driver)

    assert.equal(result.added, 1)
    // Stale entry should be gone
    const stale = db.prepare('SELECT 1 FROM tracks WHERE path = ?').get('/stale/path.flac')
    assert.equal(stale, undefined)
  })
})

// ── Unavailable library folders ──────────────────────────────────────────────

function addFakeTrack(p: string): void {
  upsertTrack(getDb(), {
    path: p, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
    title: null, artist: null, albumartist: null, album: null, tracknumber: null,
    discnumber: null, date: null, genre: null, duration: null, tags_json: '{}',
    has_cover_art: 0, health_score: 0,
  })
}
const trackCount = () => (getDb().prepare('SELECT COUNT(*) AS c FROM tracks').get() as { c: number }).c
const isRoot = process.getuid?.() === 0

describe('scanLibrary — library folder not available', () => {
  test('fails and removes nothing when the folder does not exist', async () => {
    addFakeTrack('/music/a.flac')
    await assert.rejects(scanLibrary(join(tmpLib, 'unmounted-share'), driver), /Library folder not found/)
    assert.equal(trackCount(), 1)
    const events = queryEvents(getDb(), { source: 'scan', minLevel: 'error' }).events
    assert.match(events[0]?.message ?? '', /Scan failed/)
  })

  test('fails and removes nothing when the path is a file', async () => {
    addFakeTrack('/music/a.flac')
    const file = join(tmpLib, 'not-a-folder')
    await writeFile(file, 'x')
    await assert.rejects(scanLibrary(file, driver), /not a folder/)
    assert.equal(trackCount(), 1)
  })

  test('fails and removes nothing when the folder is empty but tracks are indexed under it', async () => {
    // An unmounted share often leaves an empty mount point behind
    const dir = join(tmpLib, 'empty-mount-point')
    mkdirSync(dir, { recursive: true })
    addFakeTrack(join(dir, 'a.flac'))
    await assert.rejects(scanLibrary(dir, driver), /is empty/)
    assert.equal(trackCount(), 1)
  })

  test('scanning an empty folder with nothing indexed under it is fine', async () => {
    const dir = join(tmpLib, 'empty-new-library')
    mkdirSync(dir, { recursive: true })
    const result = await scanLibrary(dir, driver)
    assert.equal(result.scanned, 0)
  })

  test('fails and removes nothing when the folder cannot be read', { skip: isRoot && 'root can read any folder' }, async () => {
    const dir = join(tmpLib, 'unreadable-root')
    mkdirSync(dir, { recursive: true })
    addFakeTrack(join(dir, 'a.flac'))
    await chmod(dir, 0o000)
    try {
      await assert.rejects(scanLibrary(dir, driver), /Cannot read library folder/)
    } finally {
      await chmod(dir, 0o755)
    }
    assert.equal(trackCount(), 1)
  })

  test('keeps tracks under a subfolder that cannot be read, and logs a warning', { skip: isRoot && 'root can read any folder' }, async () => {
    const dir = join(tmpLib, 'unreadable-sub')
    const locked = join(dir, 'locked')
    mkdirSync(locked, { recursive: true })
    mkdirSync(join(dir, 'open'), { recursive: true })
    await writeFile(join(dir, 'open', 'placeholder.txt'), '')
    addFakeTrack(join(locked, 'a.flac'))
    addFakeTrack(join(dir, 'open', 'gone.flac'))
    await chmod(locked, 0o000)
    try {
      const result = await scanLibrary(dir, driver)
      assert.equal(result.removed, 1)
    } finally {
      await chmod(locked, 0o755)
    }
    const left = getDb().prepare('SELECT path FROM tracks').all() as { path: string }[]
    assert.deepEqual(left.map(r => r.path), [join(locked, 'a.flac')])
    const warnings = queryEvents(getDb(), { source: 'scan', minLevel: 'warn' }).events
    assert.ok(warnings.some(e => e.path === locked), 'expected a warning for the locked folder')
  })
})

describe('scan problems in the event log', () => {
  test('a file that cannot be read is counted and logged with its path', async () => {
    const dir = join(tmpLib, 'dangling')
    mkdirSync(dir, { recursive: true })
    const link = join(dir, 'gone.flac')
    symlinkSync(join(dir, 'missing-target.flac'), link)
    const result = await scanLibrary(dir, driver)
    assert.equal(result.errors, 1)
    const event = queryEvents(getDb(), { source: 'scan' }).events.find(e => e.path === link)
    assert.equal(event?.level, 'warn')
    assert.match(event!.message, /ENOENT/)
  })
})

describe('scan stores what health needs', () => {
  test('picture types, lengths and album gain from real files; health follows them', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return
    const dir = join(tmpLib, 'health')
    mkdirSync(dir, { recursive: true })
    const png = join(dir, 'c.png')
    await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=4x4', '-frames:v', '1', png])
    const tags = (n: number, gain: string) => ({ title: `T${n}`, artist: 'A', albumartist: 'A', album: 'Al', tracknumber: String(n), date: '2001', replaygain_album_gain: gain })
    const flac = join(dir, '1.flac')
    await makeSilentFlac(flac, 2)
    await driver.writeTags(flac, tags(1, '-7.5 dB'))
    await addEmbeddedArt(flac, await readFile(png), 'image/png', 4, { metaflac: BINS.metaflac })
    const mp3 = join(dir, '2.mp3')
    await makeSilentMp3(mp3, 2)
    await driver.writeTags(mp3, tags(2, '-7.50 dB'))
    await addEmbeddedArt(mp3, await readFile(png), 'image/png', 3, { metaflac: BINS.metaflac })

    await scanLibrary(dir, driver)
    const row = (p: string) => getDb().prepare('SELECT picture_types, duration, has_cover_art, album_gain, health_score FROM tracks WHERE path = ?').get(p) as Record<string, unknown>
    // A back cover only: some art, but no front cover. 1 of 9 checks fails
    // (7 tags and art, track length, tag formats; FLAC MD5 set is info, so not scored)
    assert.deepEqual(row(flac), { picture_types: '[4]', duration: '0:02', has_cover_art: 0, album_gain: '-7.50 dB', health_score: 89 })
    assert.deepEqual(row(mp3), { picture_types: '[3]', duration: '0:02', has_cover_art: 1, album_gain: '-7.50 dB', health_score: 100 })
    const summary = getHealthSummary(getDb(), healthPolicy({ tagSettings: { cover_art: 'mandatory' } }))
    assert.deepEqual(summary, { tracks: 2, checked: 2, passing: 1, passingPercent: 50, albums: 1, albumsWithIssues: 1 })
  })
})

describe('a cover image in the album folder', () => {
  test('counts as the front cover when the policy says so; adding or removing one updates unchanged tracks too', async () => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return
    const { writeConfig, readConfig } = await import('../config.js')
    const savedConfigDir = process.env.GT_CONFIG_DIR
    process.env.GT_CONFIG_DIR = await mkdtemp(join(tmpdir(), 'gt-scanner-cfg-'))
    try {
      await writeConfig({ ...(await readConfig()), folderImageCountsAsCover: true })
      const dir = join(tmpLib, 'folder-cover', 'Revolver')
      mkdirSync(dir, { recursive: true })
      const flac = join(dir, '1.flac')
      await makeSilentFlac(flac, 2)
      await driver.writeTags(flac, { title: 'T', artist: 'A', albumartist: 'A', album: 'Revolver', tracknumber: '1', date: '1966' })
      const row = () => getDb().prepare('SELECT has_folder_cover, health_score FROM tracks WHERE path = ?').get(flac) as Record<string, unknown>

      await scanLibrary(join(tmpLib, 'folder-cover'), driver)
      assert.deepEqual(row(), { has_folder_cover: 0, health_score: 89 })

      // Named after the album: a cover by the conventions. The audio is unchanged.
      await writeFile(join(dir, 'revolver.JPG'), 'x')
      await scanLibrary(join(tmpLib, 'folder-cover'), driver)
      assert.deepEqual(row(), { has_folder_cover: 1, health_score: 100 })

      await rm(join(dir, 'revolver.JPG'))
      await writeFile(join(dir, 'back.jpg'), 'x')
      await rescanFile(flac, driver)
      assert.deepEqual(row(), { has_folder_cover: 0, health_score: 89 })
    } finally {
      process.env.GT_CONFIG_DIR = savedConfigDir
      if (savedConfigDir === undefined) delete process.env.GT_CONFIG_DIR
    }
  })
})

describe('scan runs the structure checks', () => {
  test('a bit flip in an MP3 and a FLAC without an MD5 show as integrity issues; results are kept while the file is unchanged', async t => {
    const { fixtures, fixturesProblem, copyTo } = await import('./integrityFixtures.js')
    const why = await fixturesProblem(); if (why) return t.skip(why)
    const f = (await fixtures())!
    const dir = join(tmpLib, 'structure')
    mkdirSync(dir, { recursive: true })
    const flip = await copyTo(f.mp3Flip, dir, 'flip.mp3')
    const good = await copyTo(f.mp3, dir, 'good.mp3')
    const nomd5 = await copyTo(f.flacNoMd5, dir, 'nomd5.flac')
    await scanLibrary(dir, driver)
    const policy = healthPolicy({ tagSettings: {} })
    const { storedTrackHealth } = await import('../pipeline/health.js')
    const issues = (p: string) => storedTrackHealth(getDb().prepare('SELECT * FROM tracks WHERE path = ?').get(p) as never, policy).issues.map(i => i.key)
    assert.deepEqual(issues(flip), ['mp3_crc'])
    assert.deepEqual(issues(good), [])
    assert.deepEqual(issues(nomd5), ['flac_md5'])
    // A probe result from another run (the full decode) survives a rescan of the unchanged file
    const { saveProbeResult } = await import('../db.js')
    const row = getDb().prepare('SELECT file_size, file_mtime FROM tracks WHERE path = ?').get(good) as { file_size: number; file_mtime: number }
    saveProbeResult(getDb(), good, 'decode', { size: row.file_size, mtime: row.file_mtime, at: 1, error: 'boom' }, policy)
    await rebuildLibrary(dir, driver)
    assert.deepEqual(issues(good), ['decode'])
    // The stored score (which the health summary, Library dots and the Grid's
    // "Fails a health check" preset read) skips info hits but counts warnings
    const score = (p: string) => {
      const r = getDb().prepare('SELECT file_size, file_mtime FROM tracks WHERE path = ?').get(p) as { file_size: number; file_mtime: number }
      saveProbeResult(getDb(), p, 'decode', { size: r.file_size, mtime: r.file_mtime, at: 1 }, policy)
      return (getDb().prepare('SELECT health_score FROM tracks WHERE path = ?').get(p) as { health_score: number }).health_score
    }
    assert.equal(score(nomd5), 100)
    assert.ok(score(flip) < 100)
    // Turned off, nothing is read (config.json in a folder of this test's own)
    const configDir = process.env.GT_CONFIG_DIR
    process.env.GT_CONFIG_DIR = await mkdtemp(join(tmpdir(), 'gt-scanner-config-'))
    try {
      const { readConfig, writeConfig } = await import('../config.js')
      const cfg = await readConfig()
      await writeConfig({ ...cfg, healthChecks: { ...cfg.healthChecks!, integrity: { ...cfg.healthChecks!.integrity, mp3_crc: { enabled: false } } } })
      getDb().prepare('UPDATE tracks SET integrity_json = NULL WHERE path = ?').run(flip)
      await rebuildLibrary(dir, driver)
      const stored = JSON.parse((getDb().prepare('SELECT integrity_json FROM tracks WHERE path = ?').get(flip) as { integrity_json: string }).integrity_json)
      assert.equal(stored.structure.mp3, undefined)
    } finally {
      if (configDir === undefined) delete process.env.GT_CONFIG_DIR
      else process.env.GT_CONFIG_DIR = configDir
    }
  })
})

describe('the tag format check at scan', () => {
  test('finds ID3 on a FLAC file; an unchanged file scanned before the check gets it on the next scan', async t => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('metaflac or ffmpeg missing')
    const { id3Tag } = await import('./tagFixtures.js')
    const { textFrame } = await import('../drivers/id3Tag.js')
    const { storedTrackHealth } = await import('../pipeline/health.js')
    const dir = join(tmpLib, 'tagformats')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, '1.flac')
    await makeSilentFlac(f, 1)
    await writeFile(f, Buffer.concat([id3Tag(3, [textFrame(3, 'TIT2', ['x'])]), await readFile(f)]))
    await scanLibrary(dir, driver)
    const get = () => getDb().prepare('SELECT * FROM tracks WHERE path = ?').get(f) as { integrity_json: string; health_score: number }
    const issues = () => storedTrackHealth(get() as never, healthPolicy({ tagSettings: {} })).issues.map(i => [i.key, i.detail])
    assert.deepEqual(issues(), [['tag_formats', 'ID3v2.3 tag before the FLAC data']])
    // As stored by a version without the check
    const json = JSON.parse(get().integrity_json)
    delete json.structure.tagLayout
    getDb().prepare('UPDATE tracks SET integrity_json = ?, health_score = 100 WHERE path = ?').run(JSON.stringify(json), f)
    assert.deepEqual(issues(), [])
    await scanLibrary(dir, driver)
    assert.deepEqual(issues(), [['tag_formats', 'ID3v2.3 tag before the FLAC data']])
    assert.ok(get().health_score < 100)
  })
})

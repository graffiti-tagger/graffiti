import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, writeConfig, configReadError } from '../config.js'
import type { Config } from '../config.js'

let tmpDir: string
const origConfigDir = process.env.GT_CONFIG_DIR

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'gt-config-test-'))
  process.env.GT_CONFIG_DIR = tmpDir
  // Errors are also stored in the event log database; keep it out of $HOME
  process.env.GT_DATA_DIR = join(tmpDir, 'data')
})

after(async () => {
  if (origConfigDir === undefined) delete process.env.GT_CONFIG_DIR
  else process.env.GT_CONFIG_DIR = origConfigDir
  await rm(tmpDir, { recursive: true, force: true })
})

describe('config — readConfig', () => {
  test('returns defaults when no config file exists', async () => {
    // tmpDir is empty — no config.json
    const cfg = await readConfig()
    assert.ok(cfg.libraryPath, 'libraryPath should have a default')
    assert.ok(cfg.inboxPath, 'inboxPath should have a default')
    assert.ok(cfg.bins.metaflac, 'bins.metaflac should have a default')
    assert.equal(cfg.autoProcess, false)
    assert.equal(cfg.batchFlac, true)
    assert.equal(cfg.replaygainStandard, 'r128')
    assert.equal(cfg.acoustidConfidenceThreshold, 0.85)
    // Apple iTunes art is opt-in
    assert.equal(cfg.itunesArt, false)
    assert.equal(cfg.itunesCountry, 'US')
    // The art dialog searches online when it opens
    assert.equal(cfg.searchArtOnOpen, true)
  })

  test('merges stored values over defaults', async () => {
    const partial = { libraryPath: '/custom/music', batchFlac: false }
    await writeConfig({ ...await readConfig(), ...partial } as Config)
    const cfg = await readConfig()
    assert.equal(cfg.libraryPath, '/custom/music')
    assert.equal(cfg.batchFlac, false)
    // defaults for unset keys are preserved
    assert.equal(cfg.autoProcess, false)
  })
})

// Automatic modes are opt-in (see CONTRIBUTING.md). A saved opt-in must
// survive any change to these defaults.
describe('config — automatic modes', () => {
  test('are off by default', async () => {
    await rm(join(tmpDir, 'config.json'), { force: true })
    const cfg = await readConfig()
    assert.equal(cfg.watchFolders, false)
    assert.equal(cfg.autoProcess, false)
  })

  test('stay on in a saved config that turned them on', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      watchFolders: true,
      autoProcess: true,
    }))
    const cfg = await readConfig()
    assert.equal(cfg.watchFolders, true)
    assert.equal(cfg.autoProcess, true)
  })
})

describe('config — legacy mb_* tag settings', () => {
  test('maps saved mb_* keys to musicbrainz_* keys', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      tagSettings: {
        title: 'mandatory',
        mb_recordingid: 'mandatory',
        mb_releaseid: 'ignored',
        mb_artistid: 'mandatory',
        mb_releasegroupid: 'ignored',
        mb_trackid: 'mandatory',
      },
    }))
    const cfg = await readConfig()
    assert.deepEqual(cfg.tagSettings, {
      title: 'mandatory',
      musicbrainz_recordingid: 'mandatory',
      musicbrainz_releaseid: 'ignored',
      musicbrainz_artistid: 'mandatory',
      musicbrainz_releasegroupid: 'ignored',
      musicbrainz_releasetrackid: 'mandatory',
    })
  })

  test('maps the old musicbrainz_trackid policy (release track ID) to musicbrainz_releasetrackid', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      tagSettings: { musicbrainz_trackid: 'mandatory' },
    }))
    const cfg = await readConfig()
    assert.equal(cfg.tagSettings.musicbrainz_releasetrackid, 'mandatory')
    assert.equal(cfg.tagSettings.musicbrainz_trackid, undefined)
  })

  test('keeps an existing musicbrainz_* value over the legacy key', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      tagSettings: { mb_releaseid: 'ignored', musicbrainz_releaseid: 'mandatory' },
    }))
    const cfg = await readConfig()
    assert.deepEqual(cfg.tagSettings, { musicbrainz_releaseid: 'mandatory' })
  })
})

describe('config — writeConfig / round-trip', () => {
  test('writes valid JSON to disk', async () => {
    const cfg = await readConfig()
    cfg.libraryPath = '/round/trip'
    cfg.musicbrainz.username = 'testuser'
    await writeConfig(cfg)

    const raw = JSON.parse(await readFile(join(tmpDir, 'config.json'), 'utf-8'))
    assert.equal(raw.libraryPath, '/round/trip')
    assert.equal(raw.musicbrainz.username, 'testuser')
  })

  test('read after write returns the written values', async () => {
    const cfg = await readConfig()
    cfg.acoustidConfidenceThreshold = 0.7
    cfg.bins.flac = '/opt/flac'
    await writeConfig(cfg)

    const back = await readConfig()
    assert.equal(back.acoustidConfidenceThreshold, 0.7)
    assert.equal(back.bins.flac, '/opt/flac')
  })

  test('writeConfig creates the config directory if it does not exist', async () => {
    const deepDir = join(tmpDir, 'nested', 'deep')
    process.env.GT_CONFIG_DIR = deepDir
    try {
      const cfg = await readConfig()
      await writeConfig(cfg)
      const raw = JSON.parse(await readFile(join(deepDir, 'config.json'), 'utf-8'))
      assert.ok(raw.bins)
    } finally {
      process.env.GT_CONFIG_DIR = tmpDir
    }
  })
})

describe('config — health checks', () => {
  test('a saved config without healthChecks, or with part of it, gets the defaults filled in', async () => {
    const p = join(tmpDir, 'config.json')
    await writeFile(p, JSON.stringify({ libraryPath: '/m', tagSettings: { title: 'mandatory', cover_art: 'optional' } }))
    let cfg = await readConfig()
    assert.deepEqual(cfg.healthChecks?.integrity.track_length, { enabled: true, minDurationSeconds: 1 })
    assert.deepEqual(cfg.healthChecks?.integrity.fake_lossless, { enabled: false, minDropDb: 25 })
    assert.deepEqual(cfg.healthChecks?.album, { album_gain_differs: { enabled: true }, duplicate_tracks: { enabled: true }, missing_tracks: { enabled: true }, surplus_tracks: { enabled: true } })
    // The saved tag policy is kept as it was: other art types are not added
    assert.deepEqual(cfg.tagSettings, { title: 'mandatory', cover_art: 'optional' })
    await writeFile(p, JSON.stringify({ healthChecks: { integrity: { track_length: { minDurationSeconds: 30 } } } }))
    cfg = await readConfig()
    assert.deepEqual(cfg.healthChecks?.integrity.track_length, { enabled: true, minDurationSeconds: 30 })
    assert.deepEqual(cfg.healthChecks?.album.album_gain_differs, { enabled: true })
  })
})

describe('config — removed settings', () => {
  test('fakeLosslessDetection is dropped (fake lossless is an integrity check, off by default); bins gain flac', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      fakeLosslessDetection: true,
      bins: { metaflac: '/x/metaflac', ffmpeg: 'ffmpeg' },
    }))
    const cfg = await readConfig()
    assert.equal('fakeLosslessDetection' in cfg, false)
    assert.equal(cfg.healthChecks?.integrity.fake_lossless.enabled, false)
    assert.equal(cfg.bins.metaflac, '/x/metaflac')
    assert.equal(cfg.bins.flac, 'flac')
  })

  test('an old config with removed keys still loads, without those keys', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      libraryPath: '/old/music',
      backupPath: '/old/backup',
      sanitizeChars: false,
      musicbrainz: { server: 'mb.local', port: 5000, username: 'u', password: 'p', acoustidUserKey: 'k', submitFingerprints: true },
    }))
    const cfg = await readConfig() as unknown as Record<string, unknown>
    assert.equal(cfg.libraryPath, '/old/music')
    assert.ok(!('backupPath' in cfg))
    assert.ok(!('sanitizeChars' in cfg))
    assert.deepEqual(cfg.musicbrainz, { username: 'u', password: 'p', acoustidUserKey: 'k' })
  })
})

describe('config — atomic write', () => {
  test('replaces the file by rename, so a crash cannot leave it half-written', async () => {
    await writeConfig(await readConfig())
    const before = await stat(join(tmpDir, 'config.json'))
    await writeConfig({ ...await readConfig(), libraryPath: '/atomic' })
    const after = await stat(join(tmpDir, 'config.json'))
    assert.notEqual(after.ino, before.ino, 'expected a new file renamed into place')
    assert.equal((await readConfig()).libraryPath, '/atomic')
    assert.deepEqual((await readdir(tmpDir)).filter(n => n.includes('.tmp')), [])
  })

  test('concurrent writes always leave valid JSON', async () => {
    const base = await readConfig()
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeConfig({ ...base, libraryPath: `/lib/${i}` })))
    JSON.parse(await readFile(join(tmpDir, 'config.json'), 'utf-8'))
  })
})

describe('config — corrupt config.json', () => {
  const corruptCopies = async () => (await readdir(tmpDir)).filter(n => n.startsWith('config.json.corrupt-'))

  test('falls back to defaults, keeps a copy of the file, and marks the result', async () => {
    const broken = '{"libraryPath": "/mnt/nas/music", '
    await writeFile(join(tmpDir, 'config.json'), broken)
    const before = (await corruptCopies()).length

    const cfg = await readConfig()
    assert.match(configReadError(cfg) ?? '', /config\.json/)
    const copies = await corruptCopies()
    assert.equal(copies.length, before + 1)
    const newest = copies.sort().at(-1)!
    assert.equal(await readFile(join(tmpDir, newest), 'utf-8'), broken)
    // The original stays in place until settings are saved
    assert.equal(await readFile(join(tmpDir, 'config.json'), 'utf-8'), broken)

    // Reading again does not make another copy
    await readConfig()
    assert.equal((await corruptCopies()).length, before + 1)
  })

  test('does not block a library folder set by GT_LIBRARY_PATH', async () => {
    const orig = process.env.GT_LIBRARY_PATH
    process.env.GT_LIBRARY_PATH = '/env/music'
    try {
      const broken = '{"libraryPath": "/from/env/case", '
      await writeFile(join(tmpDir, 'config.json'), broken)
      const before = (await corruptCopies()).length
      const cfg = await readConfig()
      assert.equal(cfg.libraryPath, '/env/music')
      assert.equal(configReadError(cfg), null)
      // Still logged and copied aside
      assert.equal((await corruptCopies()).length, before + 1)
    } finally {
      if (orig === undefined) delete process.env.GT_LIBRARY_PATH
      else process.env.GT_LIBRARY_PATH = orig
    }
  })

  test('blocks a library folder that is a built-in default', async () => {
    const orig = process.env.GT_LIBRARY_PATH
    delete process.env.GT_LIBRARY_PATH
    try {
      await writeFile(join(tmpDir, 'config.json'), '{"libraryPath": "/builtin/case", ')
      assert.match(configReadError(await readConfig()) ?? '', /not valid JSON/)
    } finally {
      if (orig !== undefined) process.env.GT_LIBRARY_PATH = orig
    }
  })

  test('two different corrupt files in the same millisecond both get a copy', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-02T03:04:05.678Z') })
    const first = '{"same ms": 1, '
    const second = '{"same ms": 2, '
    await writeFile(join(tmpDir, 'config.json'), first)
    const before = (await corruptCopies()).length
    await readConfig()
    await writeFile(join(tmpDir, 'config.json'), second)
    await readConfig()
    const copies = await corruptCopies()
    assert.equal(copies.length, before + 2)
    const contents = await Promise.all(copies.map(c => readFile(join(tmpDir, c), 'utf-8')))
    assert.ok(contents.includes(first))
    assert.ok(contents.includes(second))
  })

  test('strict reads still throw', async () => {
    await writeFile(join(tmpDir, 'config.json'), '{not json')
    await assert.rejects(readConfig({ strict: true }), SyntaxError)
  })

  test('saving over a corrupt file keeps a copy of it first', async () => {
    const base = await readConfig()
    const broken = '{"never read": '
    await writeFile(join(tmpDir, 'config.json'), broken)
    const before = (await corruptCopies()).length
    await writeConfig({ ...base, libraryPath: '/saved' })
    const copies = await corruptCopies()
    assert.equal(copies.length, before + 1)
    assert.ok(await Promise.any(copies.map(async c => {
      if (await readFile(join(tmpDir, c), 'utf-8') !== broken) throw new Error('no match')
      return true
    })))
    const cfg = await readConfig()
    assert.equal(cfg.libraryPath, '/saved')
    assert.equal(configReadError(cfg), null)
  })

  test('a missing file is not an error', async () => {
    await rm(join(tmpDir, 'config.json'), { force: true })
    assert.equal(configReadError(await readConfig()), null)
  })
})

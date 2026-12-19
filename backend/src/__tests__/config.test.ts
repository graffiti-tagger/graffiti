import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, writeConfig } from '../config.js'
import type { Config } from '../config.js'

let tmpDir: string
const origConfigDir = process.env.GT_CONFIG_DIR

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'gt-config-test-'))
  process.env.GT_CONFIG_DIR = tmpDir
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
    assert.equal(cfg.musicbrainz.submitFingerprints, false)
    assert.equal(cfg.autoProcess, false)
  })

  test('stay on in a saved config that turned them on', async () => {
    await writeFile(join(tmpDir, 'config.json'), JSON.stringify({
      watchFolders: true,
      autoProcess: true,
      musicbrainz: { submitFingerprints: true, acoustidUserKey: 'k' },
    }))
    const cfg = await readConfig()
    assert.equal(cfg.watchFolders, true)
    assert.equal(cfg.autoProcess, true)
    assert.equal(cfg.musicbrainz.submitFingerprints, true)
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
      musicbrainz_trackid: 'mandatory',
    })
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
    cfg.fakeLosslessDetection = false
    await writeConfig(cfg)

    const back = await readConfig()
    assert.equal(back.acoustidConfidenceThreshold, 0.7)
    assert.equal(back.fakeLosslessDetection, false)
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

describe('config — removed settings', () => {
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

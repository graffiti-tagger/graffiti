import { test } from 'node:test'
import assert from 'node:assert/strict'
import { settingsChanges } from '../settingsChanges.js'

const before = {
  libraryPath: '/music', logLevel: 'info', watchFolders: false, acoustidConfidenceThreshold: 0.85,
  musicbrainz: { username: 'joe', password: 'old-secret', acoustidUserKey: 'k1', submitFingerprints: false },
  bins: { metaflac: 'metaflac' },
  tagSettings: { mood: 'optional', genre: 'optional' },
}

test('lists changed keys with old and new values, nested keys dotted', () => {
  const after = structuredClone(before)
  after.libraryPath = '/srv/music'
  after.watchFolders = true
  after.bins.metaflac = '/usr/local/bin/metaflac'
  after.tagSettings.mood = 'ignored'
  assert.deepEqual(settingsChanges(before, after), {
    libraryPath: { from: '/music', to: '/srv/music' },
    watchFolders: { from: false, to: true },
    'bins.metaflac': { from: 'metaflac', to: '/usr/local/bin/metaflac' },
    'tagSettings.mood': { from: 'optional', to: 'ignored' },
  })
})

test('secrets are reported as changed, never with their values', () => {
  const after = structuredClone(before)
  after.musicbrainz.password = 'new-secret'
  after.musicbrainz.acoustidUserKey = 'k2'
  const changes = settingsChanges(before, after)
  assert.deepEqual(changes, { 'musicbrainz.password': 'changed', 'musicbrainz.acoustidUserKey': 'changed' })
  assert.doesNotMatch(JSON.stringify(changes), /secret|k1|k2/)
})

test('added and removed keys count as changes; no changes gives an empty object', () => {
  assert.deepEqual(settingsChanges(before, structuredClone(before)), {})
  const after = structuredClone(before) as Record<string, unknown>
  delete after.watchFolders
  after.newKey = 3
  assert.deepEqual(settingsChanges(before, after), {
    watchFolders: { from: false, to: null },
    newKey: { from: null, to: 3 },
  })
})

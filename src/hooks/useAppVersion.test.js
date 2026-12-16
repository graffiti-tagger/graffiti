import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { formatVersion } from './useAppVersion.js'

test('prefixes release numbers with v', () => {
  assert.equal(formatVersion('0.2.1'), 'v0.2.1')
})

test('shows branch builds and dev as they are', () => {
  assert.equal(formatVersion('main-79d8b1b'), 'main-79d8b1b')
  assert.equal(formatVersion('dev'), 'dev')
})

test('returns an empty string when the version is unknown', () => {
  assert.equal(formatVersion(null), '')
  assert.equal(formatVersion(undefined), '')
})

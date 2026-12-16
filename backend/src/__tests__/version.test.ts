import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { getVersion } from '../version.js'

describe('version — getVersion', () => {
  test('returns GT_VERSION when set', () => {
    assert.equal(getVersion({ GT_VERSION: '0.2.1' }), '0.2.1')
    assert.equal(getVersion({ GT_VERSION: 'main-79d8b1b' }), 'main-79d8b1b')
  })

  test('trims surrounding whitespace', () => {
    assert.equal(getVersion({ GT_VERSION: ' 0.2.1\n' }), '0.2.1')
  })

  test('falls back to "dev" when unset or blank', () => {
    assert.equal(getVersion({}), 'dev')
    assert.equal(getVersion({ GT_VERSION: '' }), 'dev')
    assert.equal(getVersion({ GT_VERSION: '   ' }), 'dev')
  })
})

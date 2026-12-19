import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { autoProcessFromSettings } from './autoProcess.js'

test('the Add Music checkbox follows the saved setting', () => {
  assert.equal(autoProcessFromSettings({ autoProcess: true }), true)
  assert.equal(autoProcessFromSettings({ autoProcess: false }), false)
})

test('the Add Music checkbox is off when the setting is missing', () => {
  assert.equal(autoProcessFromSettings({}), false)
  assert.equal(autoProcessFromSettings(null), false)
})

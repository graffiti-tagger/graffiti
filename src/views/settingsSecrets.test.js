import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { hasSecret, setSecret, clearSecret } from './settingsSecrets.js'

// GET /api/settings returns secrets as "" plus a `<key>Set` flag
const loaded = { username: 'me', password: '', passwordSet: true, acoustidUserKey: '', acoustidUserKeySet: false }

test('a stored secret counts as set even though its value is hidden', () => {
  assert.equal(hasSecret(loaded, 'password'), true)
  assert.equal(hasSecret(loaded, 'acoustidUserKey'), false)
  assert.equal(hasSecret({ ...loaded, acoustidUserKey: 'typed' }, 'acoustidUserKey'), true)
})

test('typing replaces the secret; erasing what was typed keeps the stored one', () => {
  const typed = setSecret(loaded, 'password', 'new')
  assert.equal(typed.password, 'new')
  assert.equal(typed.passwordSet, true)
  const erased = setSecret(typed, 'password', '')
  assert.equal(erased.password, '')
  assert.equal(erased.passwordSet, true)
})

test('clear sends "" with the flag false, so the server removes it', () => {
  const cleared = clearSecret(loaded, 'password')
  assert.equal(cleared.password, '')
  assert.equal(cleared.passwordSet, false)
  assert.equal(hasSecret(cleared, 'password'), false)
  assert.equal(cleared.username, 'me')
})

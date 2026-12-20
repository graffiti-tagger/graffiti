import { test } from 'node:test'
import assert from 'node:assert/strict'
import { artPolicy, checkSettings, ignoredTagCount, issueText, withCheck } from './healthPolicy.js'

test('art types default to their own policy until set', () => {
  const back = { key: 'art_back', defaultPolicy: 'ignored' }
  assert.equal(artPolicy({}, back), 'ignored')
  assert.equal(artPolicy({ art_back: 'mandatory' }, back), 'mandatory')
})

test('ignored art types are not counted as ignored tags', () => {
  assert.equal(ignoredTagCount({ a: 'ignored', art_back: 'ignored', cover_art: 'ignored', b: 'optional' }), 1)
})

test('check settings: saved over defaults, and changed one at a time', () => {
  const check = { id: 'track_length', defaults: { enabled: true, minDurationSeconds: 1 } }
  assert.deepEqual(checkSettings(undefined, 'integrity', check), { enabled: true, minDurationSeconds: 1 })
  const next = withCheck({ album: { x: { enabled: true } } }, 'integrity', 'track_length', { minDurationSeconds: 5 })
  assert.deepEqual(next, { album: { x: { enabled: true } }, integrity: { track_length: { minDurationSeconds: 5 } } })
  assert.deepEqual(checkSettings(next, 'integrity', check), { enabled: true, minDurationSeconds: 5 })
})

test('issues read as tag names or check labels', () => {
  const label = key => `<${key}>`
  assert.equal(issueText({ kind: 'missing_tag', key: 'genre' }, label), '<genre>')
  assert.equal(issueText({ kind: 'missing_art', key: 'cover_art', label: 'Front cover' }, label), 'Front cover')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canMergeFrom, changedKeys, describeFormats, describeMoves, hasMappedKeys, keyFromName, mergeTargets, showValue } from './tagMapping.js'

const mytag = { key: 'mytag', label: 'Mytag', group: 'other', formatKeys: { vorbis: { name: 'MYTAG', editable: true, mapped: false }, id3: { name: 'TXXX:MYTAG', editable: true, mapped: false } } }
const myTag = { key: 'my tag', label: 'MY TAG', group: 'other', formatKeys: { vorbis: { name: 'MY TAG', editable: true, mapped: false } } }
const mood = { key: 'mood', label: 'Mood', group: 'content', builtIn: true, formatKeys: { id3: { name: 'TMOO', editable: true, mapped: true } } }
const title = { key: 'title', label: 'Title', group: 'core', builtIn: true, formatKeys: {} }
const other = { key: 'name:tenc', label: 'TENC', group: 'other', formatKeys: {} }
const merged = { ...myTag, key: 'old', mergedInto: 'mytag' }

test('"Same tag as…" is offered on tags found in files and tags the user added', () => {
  assert.equal(canMergeFrom(myTag), true)
  assert.equal(canMergeFrom({ key: 'listening', group: 'content' }), true)
  assert.equal(canMergeFrom(mood), false)
  assert.equal(canMergeFrom(merged), false)
})

test('targets: tags with names per format, not the tag itself or merged tags', () => {
  assert.deepEqual(mergeTargets([mytag, myTag, mood, title, other, merged], myTag).map(t => t.key), ['mood', 'mytag'])
})

test('only names that change and can change are sent; a new tag takes them all', () => {
  const keys = { vorbis: 'MYTAG', id3: 'TXXX:MY TAG', mp4: ' MY TAG ' }
  assert.deepEqual(changedKeys(mytag, keys), { id3: 'TXXX:MY TAG', mp4: 'MY TAG' })
  assert.deepEqual(changedKeys({ formatKeys: { id3: { name: 'X', editable: false } } }, { id3: 'Y' }), {})
  assert.deepEqual(changedKeys(undefined, keys), { vorbis: 'MYTAG', id3: 'TXXX:MY TAG', mp4: 'MY TAG' })
  assert.equal(hasMappedKeys(mood), true)
  assert.equal(hasMappedKeys(mytag), false)
})

test('a preview reads as sentences, with display names', () => {
  const preview = {
    formats: [{ format: 'id3', key: 'mytag', from: 'TXXX:MYTAG', to: 'TXXX:MY TAG' }],
    moves: [{ from: 'my tag', to: 'mytag', files: 3 }, { from: 'mytag', to: 'name:mytag', files: 1 }],
  }
  const byKey = { mytag, 'my tag': myTag }
  assert.deepEqual(describeFormats(preview), ['MP3: TXXX:MYTAG → TXXX:MY TAG'])
  assert.deepEqual(describeMoves(preview, byKey), [
    '3 files: values under "MY TAG" (my tag) will show under "Mytag" (mytag)',
    '1 file: values under "Mytag" (mytag) will show under "name:mytag"',
  ])
  assert.equal(showValue(['a', 'b']), 'a / b')
})

test('a new tag gets a key from its name', () => {
  assert.equal(keyFromName('My Tag'), 'my_tag')
  assert.equal(keyFromName('2 Mood!'), 'mood')
})

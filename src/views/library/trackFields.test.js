import { test } from 'node:test'
import assert from 'node:assert/strict'
import { trackFieldKeys, changedKeys, TRACK_KEYS } from './trackFields.js'

const schema = Object.fromEntries([
  'title', 'artist', 'albumartist', 'album', 'tracknumber', 'tracktotal', 'discnumber', 'disctotal', 'date', 'genre',
  'composer', 'label', 'isrc', 'comment', 'mood',
].map((k, i) => [k, { key: k, sortOrder: i }]))
schema.encoder = { key: 'encoder', readOnly: true }
schema.old_name = { key: 'old_name', mergedInto: 'comment' }
const order = Object.keys(schema)

test('the useful tags come first, those without a definition only when the file has them', () => {
  const { primary } = trackFieldKeys({ fileTags: {}, tagByKey: schema, order })
  assert.deepEqual(primary, TRACK_KEYS.filter(k => k !== 'originaldate'))
  assert.ok(trackFieldKeys({ fileTags: { originaldate: '1999' }, tagByKey: schema, order }).primary.includes('originaldate'))
})

test('more tags: what the file has and the tags the user added, useful ones first', () => {
  const fileTags = { title: 'T', mood: 'calm', label: 'L', 'name:tenc': 'LAME', isrc: '', encoder: 'x', old_name: 'y', acoustid_fingerprint: 'AQA', lyrics: 'la' }
  const { more } = trackFieldKeys({ fileTags, extraKeys: ['comment', 'my_custom'], tagByKey: schema, order })
  assert.deepEqual(more, ['label', 'comment', 'mood', 'my_custom', 'name:tenc'])
})

test('ignored tags are not shown', () => {
  const { primary, more } = trackFieldKeys({ fileTags: { mood: 'x' }, tagSettings: { genre: 'ignored', mood: 'ignored' }, tagByKey: schema, order })
  assert.ok(!primary.includes('genre'))
  assert.deepEqual(more, [])
})

test('changedKeys', () => {
  assert.deepEqual(changedKeys({ a: '1', b: '2', c: '' }, { a: '1', b: '3' }), ['b'])
})

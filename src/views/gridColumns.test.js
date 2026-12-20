import { test } from 'node:test'
import assert from 'node:assert/strict'
import { columnPickerSections } from './gridColumns.js'

test('the column picker leads with useful tags and file columns; the rest, Other last, under More tags', () => {
  const columns = [
    { key: 'title', group: 'core' },
    { key: 'name:lyrics', group: 'other' },
    { key: 'mood', group: 'content' },
    { key: 'rg_track_gain', group: 'replaygain' },
    { key: 'health' },
    { key: 'path' },
  ]
  const { lead, more } = columnPickerSections(columns)
  assert.deepEqual(lead.map(c => c.key), ['title', 'rg_track_gain', 'health', 'path'])
  assert.deepEqual(more.map(c => c.key), ['mood', 'name:lyrics'])
})

test('a tag merged into another has no column of its own', async () => {
  const { hydrateTagSchema } = await import('../data/tags.js')
  const { gridColumns } = await import('./gridColumns.js')
  hydrateTagSchema({ tags: [
    { key: 'mytag', label: 'Mytag', group: 'other', sortOrder: 1 },
    { key: 'my tag', label: 'MY TAG', group: 'other', sortOrder: 2, mergedInto: 'mytag' },
  ] })
  const keys = gridColumns().map(c => c.key)
  assert.ok(keys.includes('mytag'))
  assert.ok(!keys.includes('my tag'))
})

test('visible columns are remembered; unknown keys are dropped, nothing saved means the defaults', async () => {
  const { loadVisible, saveVisible } = await import('./gridColumns.js')
  const data = {}
  const store = { getItem: k => data[k] ?? null, setItem: (k, v) => { data[k] = v } }
  const available = ['title', 'artist', 'album', 'health']
  assert.deepEqual(loadVisible(store, available, ['title', 'album']), ['title', 'album'])
  saveVisible(store, ['artist', 'gone', 'title'])
  assert.deepEqual(loadVisible(store, available, ['title']), ['artist', 'title'])
  data['gt:grid:visible'] = 'nope'
  assert.deepEqual(loadVisible(store, available, ['title']), ['title'])
  data['gt:grid:visible'] = '["gone"]'
  assert.deepEqual(loadVisible(store, available, ['title']), ['title'])
})

test('the column picker shows, hides and reorders columns', async () => {
  const { toggleColumn, moveColumn } = await import('./gridColumns.js')
  assert.deepEqual(toggleColumn(['a', 'b'], 'c'), ['a', 'b', 'c'])
  assert.deepEqual(toggleColumn(['a', 'b'], 'a'), ['b'])
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'c', -1), ['a', 'c', 'b'])
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'a', -1), ['a', 'b', 'c'])
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'a', 1), ['b', 'a', 'c'])
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'x', 1), ['a', 'b', 'c'])
})

test('on a phone Title comes first, pinned', async () => {
  const { pinTitle } = await import('./gridColumns.js')
  assert.deepEqual(pinTitle(['albumartist', 'title', 'genre']), ['title', 'albumartist', 'genre'])
  assert.deepEqual(pinTitle(['albumartist']), ['albumartist'])
})

test('the table is as wide as its columns, so fixed layout keeps every column at its width (#14)', async () => {
  const { columnLayout } = await import('./gridColumns.js')
  const cols = [{ key: 'title', w: 220 }, { key: 'artist', w: 160 }, { key: 'album', w: 180 }]
  const { colWidths, tableWidth } = columnLayout(cols, { artist: 200 }, { checkboxWidth: 36 })
  assert.deepEqual(colWidths, [220, 200, 180])
  assert.equal(tableWidth, 36 + 220 + 200 + 180)
})

test('on a phone the pinned Title is capped, so the columns after it stay in view (#14)', async () => {
  const { columnLayout, PINNED_TITLE_MAX_W } = await import('./gridColumns.js')
  const cols = [{ key: 'title', w: 220 }, { key: 'artist', w: 160 }]
  const { colWidths, tableWidth } = columnLayout(cols, { title: 600 }, { checkboxWidth: 36, pinTitle: true })
  assert.deepEqual(colWidths, [PINNED_TITLE_MAX_W, 160])
  assert.equal(tableWidth, 36 + PINNED_TITLE_MAX_W + 160)
  // Room for at least one more column next to the pinned ones on a 390 px phone
  assert.ok(390 - 36 - PINNED_TITLE_MAX_W >= 160)
})

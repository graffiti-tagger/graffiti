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

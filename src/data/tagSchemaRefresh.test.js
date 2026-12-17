import { test } from 'node:test'
import assert from 'node:assert/strict'
import { refreshTagSchema, TAGS } from './tags.js'
import { ID3_GENRES_SORTED } from './id3genres.js'
import { gridColumns } from '../views/gridColumns.js'

const schema = {
  tags: [
    ...TAGS.map(t => ({ ...t })),
    { key: 'mood_custom', label: 'Mood (custom)', group: TAGS[0].group, sortOrder: 999, placeholder: null,
      multi: { vorbis: true, id3: false, mp4: false }, standard: { vorbis: false, id3: false, mp4: false },
      nativeKey: { vorbis: 'MOOD_CUSTOM', id3: 'TXXX:MOOD_CUSTOM', mp4: '----:com.apple.iTunes:MOOD_CUSTOM' } },
  ],
  groups: [{ key: TAGS[0].group, label: 'G' }],
  vocabularies: { id3_genre: ['Blues', 'Zydeco Punk'] },
}

test('refreshing the schema after a change in Settings updates genres and grid columns', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(schema))
  await refreshTagSchema()
  assert.ok(ID3_GENRES_SORTED.includes('Zydeco Punk'), 'a genre added in the tag manager reaches the dropdowns')
  assert.ok(gridColumns().some(c => c.key === 'mood_custom'), 'a tag added in Settings becomes a grid column')
})

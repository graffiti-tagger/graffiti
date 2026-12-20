import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MATCH_OPS, needsValue, chipParts, addFilter, removeFilter, filterPresets,
  loadFilters, saveFilters, filtersFromSearch, tracksParams,
} from './filters.js'

const memory = (init = {}) => {
  const data = { ...init }
  return { getItem: k => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v) }, removeItem: k => { delete data[k] }, data }
}
const labels = { albumartist: 'Album Artist', genre: 'Genre', album: 'Album' }
const labelOf = key => labels[key] ?? key

test('the match options are the seven the maintainer chose, no regex', () => {
  assert.deepEqual(MATCH_OPS.map(m => m.label), ['contains', 'is', 'is not', 'starts with', 'is empty', 'is not empty', 'differs within album'])
  assert.deepEqual(MATCH_OPS.filter(m => needsValue(m.op)).map(m => m.op), ['contains', 'is', 'isNot', 'startsWith'])
})

test('a chip reads tag, match, value', () => {
  assert.deepEqual(chipParts({ key: 'album', op: 'contains', value: 'Salt' }, labelOf), { tag: 'Album', match: 'contains', value: 'Salt' })
  assert.deepEqual(chipParts({ key: 'genre', op: 'empty' }, labelOf), { tag: 'Genre', match: 'is empty', value: '' })
  assert.deepEqual(chipParts({ key: '', op: 'unhealthy' }, labelOf), { tag: 'Fails a health check', match: '', value: '' })
})

test('adding a filter that is already there changes nothing; removing takes it out', () => {
  const a = { key: 'album', op: 'contains', value: 'Salt' }
  const list = addFilter([], a)
  assert.deepEqual(addFilter(list, { ...a }), list)
  assert.equal(addFilter(list, { key: 'album', op: 'is', value: 'Salt' }).length, 2)
  assert.deepEqual(removeFilter(list, 0), [])
  // A blank value on a match that needs one is not a filter
  assert.deepEqual(addFilter(list, { key: 'genre', op: 'contains', value: '  ' }), list)
  // The value is not kept on matches that take none
  assert.deepEqual(addFilter([], { key: 'genre', op: 'empty', value: 'x' }), [{ key: 'genre', op: 'empty' }])
})

test('presets: missing mandatory tags, album artist differs within album, genre is empty', () => {
  const p = filterPresets(labelOf)
  assert.deepEqual(p.map(x => x.label), ['Fails a health check', 'Album Artist differs within album', 'Genre is empty'])
  assert.deepEqual(p[0].filter, { key: '', op: 'unhealthy' })
})

test('filters are remembered; the old per-column filters are read once', () => {
  const store = memory()
  saveFilters(store, [{ key: 'album', op: 'is', value: 'X' }])
  assert.deepEqual(loadFilters(store), [{ key: 'album', op: 'is', value: 'X' }])

  const old = memory({ 'gt:grid:filters': JSON.stringify({ album: 'salt', genre: '' }), 'gt:grid:emptyOnly': JSON.stringify(['date']) })
  assert.deepEqual(loadFilters(old), [{ key: 'album', op: 'contains', value: 'salt' }, { key: 'date', op: 'empty' }])
  // Bad data is ignored, not thrown
  assert.deepEqual(loadFilters(memory({ 'gt:grid:conditions': '{oops' })), [])
  assert.deepEqual(loadFilters(memory({ 'gt:grid:conditions': JSON.stringify([{ key: 'a', op: 'regex', value: 'x' }, 5]) })), [])
})

test('?empty=a,b from another page becomes is-empty filters', () => {
  assert.deepEqual(filtersFromSearch('?empty=genre,date'), [{ key: 'genre', op: 'empty' }, { key: 'date', op: 'empty' }])
  assert.equal(filtersFromSearch(''), null)
})

test('a link can ask for any filters with ?where= (the Dashboard\'s genre and decade links)', () => {
  const where = JSON.stringify([{ key: 'genre', op: 'is', value: 'Punk' }, { key: 'date', op: 'startsWith', value: '199' }])
  assert.deepEqual(filtersFromSearch(`?where=${encodeURIComponent(where)}`),
    [{ key: 'genre', op: 'is', value: 'Punk' }, { key: 'date', op: 'startsWith', value: '199' }])
  // Bad entries are dropped, as with remembered filters; ?empty= adds to them
  assert.deepEqual(filtersFromSearch(`?where=${encodeURIComponent('[{"key":"genre","op":"regex","value":"x"},{"key":"album","op":"is","value":"X"}]')}&empty=genre`),
    [{ key: 'album', op: 'is', value: 'X' }, { key: 'genre', op: 'empty' }])
  assert.deepEqual(filtersFromSearch('?where=nope'), [])
  assert.deepEqual(filtersFromSearch('?where=%7B%7D'), [])
})

test('the tracks request carries filters, search, sort and the page', () => {
  const p = tracksParams({ filters: [{ key: 'album', op: 'is', value: 'X' }], search: ' salt ', sortKey: 'title', sortDir: 'desc', limit: 200, offset: 400 })
  assert.equal(p.get('where'), JSON.stringify([{ key: 'album', op: 'is', value: 'X' }]))
  assert.equal(p.get('search'), 'salt')
  assert.equal(p.get('sortKey'), 'title')
  assert.equal(p.get('sortDir'), 'desc')
  assert.equal(p.get('limit'), '200')
  assert.equal(p.get('offset'), '400')
  const bare = tracksParams({ filters: [], search: '', limit: 10, offset: 0 })
  assert.equal(bare.get('where'), null)
  assert.equal(bare.get('search'), null)
})

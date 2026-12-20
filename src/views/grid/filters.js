// The Grid's filters: a list of { key, op, value } conditions, all of which
// must match. The server applies them (GET /api/library/tracks?where=...,
// queryTracks in backend/src/db.ts).

export const MATCH_OPS = [
  { op: 'contains', label: 'contains' },
  { op: 'is', label: 'is' },
  { op: 'isNot', label: 'is not' },
  { op: 'startsWith', label: 'starts with' },
  { op: 'empty', label: 'is empty' },
  { op: 'notEmpty', label: 'is not empty' },
  { op: 'differs', label: 'differs within album' },
]

const VALUE_OPS = new Set(['contains', 'is', 'isNot', 'startsWith'])
// unhealthy has no match of its own: only the "Fails a health check" preset makes it.
// It keeps the tracks the Health page counts as not passing.
const KNOWN_OPS = new Set([...MATCH_OPS.map(m => m.op), 'unhealthy'])

export const needsValue = op => VALUE_OPS.has(op)

const matchLabel = op => MATCH_OPS.find(m => m.op === op)?.label ?? ''

/** What a filter chip shows. */
export function chipParts(filter, labelOf) {
  if (filter.op === 'unhealthy') return { tag: 'Fails a health check', match: '', value: '' }
  return { tag: labelOf(filter.key), match: matchLabel(filter.op), value: needsValue(filter.op) ? filter.value : '' }
}

/** A filter as stored and sent: no value on matches that take none. Null when it isn't a filter. */
function normalize(filter) {
  if (!filter || typeof filter !== 'object' || !KNOWN_OPS.has(filter.op)) return null
  if (filter.op === 'unhealthy') return { key: '', op: 'unhealthy' }
  if (typeof filter.key !== 'string' || filter.key === '') return null
  if (!needsValue(filter.op)) return { key: filter.key, op: filter.op }
  const value = typeof filter.value === 'string' ? filter.value : ''
  return value.trim() ? { key: filter.key, op: filter.op, value } : null
}

const same = (a, b) => a.key === b.key && a.op === b.op && (a.value ?? '') === (b.value ?? '')

export function addFilter(list, filter) {
  const f = normalize(filter)
  if (!f || list.some(x => same(x, f))) return list
  return [...list, f]
}

export const removeFilter = (list, index) => list.filter((_, i) => i !== index)

/** The presets offered in the filter panel. */
export function filterPresets(labelOf) {
  return [
    { label: 'Fails a health check', filter: { key: '', op: 'unhealthy' } },
    { label: `${labelOf('albumartist')} differs within album`, filter: { key: 'albumartist', op: 'differs' } },
    { label: `${labelOf('genre')} is empty`, filter: { key: 'genre', op: 'empty' } },
  ]
}

const STORE_KEY = 'gt:grid:conditions'
// Before the filter panel: a contains text per column, and columns shown empty only
const OLD_FILTERS = 'gt:grid:filters'
const OLD_EMPTY = 'gt:grid:emptyOnly'

const parse = text => { try { return JSON.parse(text) } catch { return undefined } }

/** The remembered filters. The old per-column filters are read when there are none yet. */
export function loadFilters(storage) {
  const saved = storage.getItem(STORE_KEY)
  if (saved !== null) {
    const list = parse(saved)
    return Array.isArray(list) ? list.reduce(addFilter, []) : []
  }
  let out = []
  const old = parse(storage.getItem(OLD_FILTERS))
  if (old && typeof old === 'object' && !Array.isArray(old)) {
    for (const [key, value] of Object.entries(old)) out = addFilter(out, { key, op: 'contains', value: String(value ?? '') })
  }
  const empty = parse(storage.getItem(OLD_EMPTY))
  if (Array.isArray(empty)) for (const key of empty) out = addFilter(out, { key: String(key), op: 'empty' })
  return out
}

export function saveFilters(storage, list) {
  storage.setItem(STORE_KEY, JSON.stringify(list))
  storage.removeItem(OLD_FILTERS)
  storage.removeItem(OLD_EMPTY)
}

/**
 * Filters a link asks for, or null when it asks for none: ?where= takes a
 * JSON list like the one sent to the server, ?empty=genre,date adds "is
 * empty" filters. Entries that aren't filters are dropped.
 */
export function filtersFromSearch(search) {
  const params = new URLSearchParams(search)
  const where = params.get('where')
  const empty = params.get('empty')
  if (!where && !empty) return null
  const listed = where ? parse(where) : []
  let out = Array.isArray(listed) ? listed.reduce(addFilter, []) : []
  for (const key of (empty ?? '').split(',').map(s => s.trim()).filter(Boolean)) out = addFilter(out, { key, op: 'empty' })
  return out
}

/** The query string for GET /api/library/tracks. */
export function tracksParams({ filters, search, sortKey, sortDir, limit, offset }) {
  const p = new URLSearchParams({ limit: String(limit), offset: String(offset) })
  if (sortKey) { p.set('sortKey', sortKey); p.set('sortDir', sortDir ?? 'asc') }
  if (filters.length) p.set('where', JSON.stringify(filters))
  if (search && search.trim()) p.set('search', search.trim())
  return p
}

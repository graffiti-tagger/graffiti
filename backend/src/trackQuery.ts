// Server-side filtering, sorting, and pagination for library track rows.
// Rows are the API-shaped objects produced by trackToApiRow (column fields plus
// extra tag keys). Filtering runs across the full library so page counts, totals,
// "select all", and bulk edits match the filtered result set instead of one page.

export interface TrackQuery {
  filters?: Record<string, string>
  emptyOnly?: string[]
  sortKey?: string
  sortDir?: 'asc' | 'desc'
  limit?: number | null
  offset?: number
}

export interface TrackQueryResult {
  rows: Record<string, unknown>[]
  total: number
}

// Columns whose values are compared numerically for >, <, >=, <= expressions.
const NUMERIC_KEYS = new Set(['tracknumber', 'discnumber', 'bpm', 'health', 'dur', 'date'])

function toText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}

// Leading number of a value, e.g. "3/11" -> 3, "-7.23 dB" -> -7.23.
function leadingNumber(value: unknown): number {
  const m = toText(value).match(/-?\d+(?:\.\d+)?/)
  return m ? parseFloat(m[0]) : NaN
}

// "m:ss" (or "h:mm:ss") duration to seconds, e.g. "3:07" -> 187. NaN otherwise.
function durationSeconds(value: unknown): number {
  const parts = toText(value).trim().split(':')
  if (parts.length < 2 || parts.length > 3) return NaN
  if (!parts.every(p => /^\d+$/.test(p))) return NaN
  const nums = parts.map(Number)
  return nums.length === 2 ? nums[0] * 60 + nums[1] : nums[0] * 3600 + nums[1] * 60 + nums[2]
}

// A single filter expression against one cell value.
export function matchesExpr(value: unknown, expr: string): boolean {
  const raw = expr.trim()
  if (!raw) return true
  const text = toText(value)
  const lower = text.toLowerCase()

  // Negation: !term (substring, case-insensitive)
  if (raw.startsWith('!') && raw.length > 1) {
    return !lower.includes(raw.slice(1).trim().toLowerCase())
  }

  // Numeric / date comparisons: >=, <=, >, <, = followed by a number
  const cmp = raw.match(/^(>=|<=|>|<|=)\s*(-?\d+(?:\.\d+)?)$/)
  if (cmp) {
    const target = parseFloat(cmp[2])
    const n = leadingNumber(value)
    if (Number.isNaN(n)) return false
    switch (cmp[1]) {
      case '>': return n > target
      case '<': return n < target
      case '>=': return n >= target
      case '<=': return n <= target
      case '=': return n === target
    }
  }

  // Exact match: =value (text)
  if (raw.startsWith('=') && raw.length > 1) {
    return lower === raw.slice(1).trim().toLowerCase()
  }

  // Prefix match: value*
  if (raw.endsWith('*') && raw.length > 1) {
    return lower.startsWith(raw.slice(0, -1).trim().toLowerCase())
  }

  // Multi-value OR: a, b, c (any substring)
  if (raw.includes(',')) {
    const terms = raw.split(',').map(t => t.trim().toLowerCase()).filter(Boolean)
    return terms.some(t => lower.includes(t))
  }

  // Default: substring, case-insensitive
  return lower.includes(raw.toLowerCase())
}

function compareValues(a: unknown, b: unknown, sortKey: string): number {
  if (NUMERIC_KEYS.has(sortKey)) {
    // Durations are stored as "m:ss"; compare by total seconds so "10:00" > "3:00".
    if (sortKey === 'dur') {
      const da = durationSeconds(a)
      const db = durationSeconds(b)
      if (!Number.isNaN(da) && !Number.isNaN(db)) return da - db
    }
    const na = leadingNumber(a)
    const nb = leadingNumber(b)
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
  }
  return toText(a).localeCompare(toText(b))
}

export function applyTrackQuery(
  rows: Record<string, unknown>[],
  query: TrackQuery
): TrackQueryResult {
  const filters = query.filters ?? {}
  const emptyOnly = query.emptyOnly ?? []

  let filtered = rows.filter(row =>
    Object.entries(filters).every(([key, expr]) => matchesExpr(row[key], expr)) &&
    emptyOnly.every(key => toText(row[key]).trim() === '')
  )

  const sortKey = query.sortKey
  if (sortKey) {
    const dir = query.sortDir === 'desc' ? -1 : 1
    filtered = [...filtered].sort((a, b) => dir * compareValues(a[sortKey], b[sortKey], sortKey))
  }

  const total = filtered.length
  const limit = query.limit
  if (limit === null || limit === undefined) {
    return { rows: filtered, total }
  }
  const offset = Math.max(0, query.offset ?? 0)
  return { rows: filtered.slice(offset, offset + Math.max(0, limit)), total }
}

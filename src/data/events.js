// Helpers for the event log view (Settings → Events) and its nav marker.

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error']
export const LEVEL_LABEL = { debug: 'Debug', info: 'Info', warn: 'Warning', error: 'Error' }
export const LEVEL_COLOR = { debug: 'var(--ink-4)', info: 'var(--cyan)', warn: 'var(--yellow)', error: 'var(--pink)' }

export const PAGE_SIZE = 100

export function eventsUrl({ level, source, q } = {}, before) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
  if (level) params.set('level', level)
  if (source) params.set('source', source)
  if (q?.trim()) params.set('q', q.trim())
  if (before) params.set('before', String(before))
  return `/api/events?${params}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = n => String(n).padStart(2, '0')

export function formatEventTime(ts, now = Date.now()) {
  const d = new Date(ts)
  const today = new Date(now)
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    : `${MONTHS[d.getMonth()]} ${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Newer events on top of the list already shown, without duplicates. */
export function mergeEvents(current, incoming) {
  const seen = new Set(current.map(e => e.id))
  return [...incoming.filter(e => !seen.has(e.id)), ...current]
}

export function markerTone(summary) {
  if (summary?.errors > 0) return 'error'
  if (summary?.warnings > 0) return 'warn'
  return null
}

// The newest event the user has seen in the Events view (for the nav marker)
const SEEN_KEY = 'gt:events:lastSeenId'
export const lastSeenEventId = () => Number(globalThis.localStorage?.getItem(SEEN_KEY)) || 0
export function markEventsSeen(id) {
  if (id > lastSeenEventId()) globalThis.localStorage?.setItem(SEEN_KEY, String(id))
  globalThis.dispatchEvent?.(new Event('gt:events-seen'))
}

/** The last `keep` parts of a path ("…/Album/01 - Song.flac"), for narrow screens. */
export function shortPath(p, keep = 2) {
  if (!p) return ''
  const parts = p.split('/').filter(Boolean)
  return parts.length > keep ? `…/${parts.slice(-keep).join('/')}` : p
}

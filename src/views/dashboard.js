// The Dashboard's number formats and links. Numbers are short so a row fits
// a phone without wrapping; links are real URLs other pages read.

const COUNT = new Intl.NumberFormat('en-US')

export const formatCount = n => COUNT.format(n)

const oneDecimalBelowTen = (n, unit) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ${unit}`

/** 164 GB, 5.9 GB, 640 MB, 1.3 TB. */
export function compactBytes(bytes) {
  if (!bytes) return '—'
  if (bytes >= 1e12) return oneDecimalBelowTen(bytes / 1e12, 'TB')
  if (bytes >= 1e9) return oneDecimalBelowTen(bytes / 1e9, 'GB')
  return oneDecimalBelowTen(bytes / 1e6, 'MB')
}

/** 349 h, or 42 min under an hour. */
export function compactHours(secs) {
  return secs >= 3600 ? `${Math.round(secs / 3600)} h` : `${Math.round(secs / 60)} min`
}

/** A whole percent; a part too small to round up shows as <1%. */
export function sharePercent(part, whole) {
  if (!whole || !part) return '0%'
  const pct = Math.round((part / whole) * 100)
  return pct === 0 ? '<1%' : `${pct}%`
}

/** Each format's share (0-1) of the library by bytes or by track count, in the order given. */
export function formatShares(formats, by) {
  const total = formats.reduce((a, f) => a + (f[by] || 0), 0)
  return formats.map(f => ({ fmt: f.fmt, value: f[by] || 0, share: total ? (f[by] || 0) / total : 0 }))
}

// "A;B" is two artists; Library lists the first (as the tree splits them)
const firstArtist = name => name.split(/;(?! )/).map(s => s.trim()).filter(Boolean)[0] ?? name

export const artistLink = name => `/tree?${new URLSearchParams({ artist: firstArtist(name) })}`

const gridLink = filters => `/grid?${new URLSearchParams({ where: JSON.stringify(filters) })}`

export const genreLink = genre => gridLink([{ key: 'genre', op: 'is', value: genre }])

// The Dashboard counts a decade from the year a date starts with, so
// "starts with 199" is the 1990s
export const decadeLink = decade => gridLink([{ key: 'date', op: 'startsWith', value: String(decade).slice(0, 3) }])

/** Health filtered to one issue; the page keeps its own group-by choice. */
export const healthIssueLink = key => `/health?${new URLSearchParams({ issue: key })}`

/** Albums healthy and with issues, from health-summary; percent healthy rounded down. */
export function albumHealth({ albums, albumsWithIssues }) {
  const withIssues = Math.min(albumsWithIssues ?? 0, albums ?? 0)
  const healthy = (albums ?? 0) - withIssues
  return { total: albums ?? 0, healthy, withIssues, percent: albums ? Math.floor((healthy / albums) * 100) : null }
}

// Small text helpers for the Library page.

const seconds = dur => {
  const parts = String(dur ?? '').trim().split(':')
  if (parts.length < 2 || parts.length > 3 || !parts.every(p => /^\d+$/.test(p))) return null
  return parts.map(Number).reduce((s, p) => s * 60 + p, 0)
}

const two = n => String(n).padStart(2, '0')

/** The total length of some tracks ("11:14", "1:02:03"); '' when none is known. */
export function totalDuration(tracks) {
  const known = (tracks ?? []).map(t => seconds(t.dur)).filter(s => s !== null)
  if (known.length === 0) return ''
  const total = known.reduce((a, b) => a + b, 0)
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

/** A path relative to the library folder; other paths as they are. */
export function relativePath(fullPath, libraryPath) {
  const root = String(libraryPath ?? '').replace(/\/+$/, '')
  if (!root || !fullPath.startsWith(root + '/')) return fullPath
  return fullPath.slice(root.length + 1)
}

/** The formats of some tracks, each once ("FLAC, MP3"). */
export function albumFormats(tracks) {
  return [...new Set((tracks ?? []).map(t => t.fmt).filter(Boolean))].join(', ')
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** A tag value as text: lists joined with "; ", missing values empty. */
export function tagText(value) {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.join('; ')
  return String(value)
}

/** "2 unsaved changes · Genre, Date"; '' when nothing changed. */
export function changeSummary(keys, labelOf) {
  if (keys.length === 0) return ''
  const names = keys.slice(0, 3).map(labelOf)
  const rest = keys.length - names.length
  const list = rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(', ')
  return `${keys.length} unsaved change${keys.length === 1 ? '' : 's'} · ${list}`
}

/**
 * The album page's health line from /api/library/health-issues: one issue by
 * name ("Genre missing", "Album gain differs within album"), several counted
 * with each listed in the title. `nameOf` names a tag or art key.
 */
export function albumIssueText(issues, nameOf) {
  if (issues === null || issues === undefined) return { text: 'Album has issues', title: undefined }
  if (issues.length === 0) return { text: 'Below full health', title: undefined }
  const each = issues.map(i => issueName(i, nameOf))
  return issues.length === 1 ? { text: each[0], title: undefined } : { text: plural(issues.length, 'issue'), title: each.join('; ') }
}

const issueName = (i, nameOf) => i.kind === 'missing_tag' || i.kind === 'missing_art' ? `${nameOf(i.key)} missing` : i.label ?? i.key

/**
 * The album page's issue chips, each with its Fix and Ignore: the scored
 * issues, then information hits, then the ignored ones (muted, with Undo).
 * Issues as fetchAlbumIssues gives them with showIgnored.
 */
export function albumIssueChips(issues, nameOf) {
  const all = issues ?? []
  const rank = i => i.ignored ? 2 : i.severity === 'info' ? 1 : 0
  return [...all].sort((a, b) => rank(a) - rank(b))
    .map(i => ({ issue: i, name: issueName(i, nameOf), ignored: !!i.ignored, info: !i.ignored && i.severity === 'info' }))
}

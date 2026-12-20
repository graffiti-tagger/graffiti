// Which tags the track editor shows, and in what order.
import { USEFUL_TAGS } from '../../data/tagHints.js'

/** Shown first, in this order (as in the mockups). */
export const TRACK_KEYS = [
  'title', 'artist', 'albumartist', 'album',
  'tracknumber', 'tracktotal', 'discnumber', 'disctotal',
  'date', 'genre', 'composer', 'originaldate',
]

// Not edited as a text field: the fingerprint is huge, lyrics are long text
const NOT_FIELDS = new Set(['acoustid_fingerprint', 'lyrics'])

/**
 * The editor's fields for a file: `primary` (TRACK_KEYS) and `more` (other
 * tags the file has, and tags the user added to the editor). Ignored,
 * read-only and merged tags are left out. A key with no definition (a custom
 * tag, or a "name:" key for a tag under its own name) is kept as it is.
 */
export function trackFieldKeys({ fileTags = {}, extraKeys = [], tagSettings = {}, tagByKey = {}, order = [] }) {
  const hidden = key => NOT_FIELDS.has(key) || tagSettings[key] === 'ignored' || !!tagByKey[key]?.readOnly || !!tagByKey[key]?.mergedInto
  const has = key => {
    const v = fileTags[key]
    return v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)
  }
  const primary = TRACK_KEYS.filter(k => !hidden(k) && (tagByKey[k] || has(k)))
  const shown = new Set(primary)
  const keys = [...new Set([...Object.keys(fileTags).filter(has), ...extraKeys])].filter(k => !shown.has(k) && !hidden(k))
  const useful = new Map(USEFUL_TAGS.map((k, i) => [k, i]))
  const position = new Map(order.map((k, i) => [k, i]))
  const rank = k => useful.has(k) ? [0, useful.get(k)] : position.has(k) ? [1, position.get(k)] : [2, 0]
  const more = keys.sort((a, b) => {
    const [ga, ia] = rank(a), [gb, ib] = rank(b)
    return ga - gb || ia - ib || a.localeCompare(b)
  })
  return { primary, more }
}

/** Keys whose value differs from the original; a missing value reads as ''. */
export function changedKeys(vals, orig) {
  return Object.keys(vals).filter(k => (vals[k] ?? '') !== (orig[k] ?? ''))
}

// Album tags: what an album's tracks have in common, and what an edit of
// them would write to each file.
import { sameTagValue } from '../../components/tagDiff.js'
import { tagText } from './format.js'

/** The tags the album page shows first. */
export const ALBUM_TAG_KEYS = ['albumartist', 'album', 'date', 'genre', 'releasetype', 'label', 'catalognumber', 'disctotal']

// Tags that belong to one track, never offered as album tags
const PER_TRACK_KEYS = new Set([
  'title', 'tracknumber', 'discnumber', 'discsubtitle', 'isrc', 'lyrics', 'bpm',
  'acoustid_id', 'acoustid_fingerprint',
  'musicbrainz_recordingid', 'musicbrainz_releasetrackid', 'musicbrainz_trackid', 'musicbrainz_workid',
  'rg_track_gain', 'rg_track_peak',
])

export const isPerTrackKey = key => PER_TRACK_KEYS.has(key)

/** For each key: the value every track has, or that it varies, or that it is empty on every track. */
export function albumTagValues(tracks, keys) {
  return Object.fromEntries(keys.map(key => {
    const values = new Set(tracks.map(t => tagText(t.tags?.[key]).trim()))
    if (values.size > 1) return [key, { value: '', varies: true, empty: false }]
    const value = values.size ? [...values][0] : ''
    return [key, { value, varies: false, empty: value === '' }]
  }))
}

/** Other tags some track has, that are not per-track tags, A-Z. hidden(key) leaves a tag out. */
export function albumMoreKeys(tracks, shownKeys, { hidden = () => false } = {}) {
  const shown = new Set(shownKeys)
  const keys = new Set()
  for (const t of tracks) {
    for (const [key, value] of Object.entries(t.tags ?? {})) {
      if (tagText(value).trim() === '' || shown.has(key) || PER_TRACK_KEYS.has(key) || hidden(key)) continue
      keys.add(key)
    }
  }
  return [...keys].sort()
}

/**
 * What setting these tags on every track writes to each file: only the files
 * whose value differs. A row replaces when the file has a value already;
 * any such row means the edit is reviewed before it is written.
 */
export function planAlbumEdit(tracks, changes) {
  const files = tracks.map(t => ({
    path: t.path,
    filename: t.path.split('/').pop(),
    rows: Object.entries(changes).flatMap(([key, proposed]) => {
      const current = tagText(t.tags?.[key]).trim()
      if (current === proposed || (current !== '' && proposed !== '' && sameTagValue(key, current, proposed))) return []
      return [{ key, current, proposed, replaces: current !== '' }]
    }),
  })).filter(f => f.rows.length > 0)
  return { files, replaces: files.some(f => f.rows.some(r => r.replaces)) }
}

/** The id of one file's change, for the set of unticked changes. */
export const editId = (path, key) => `${path}\n${key}`

/**
 * A plan for showing: a change made the same way to every one of the album's
 * `trackCount` files is listed once under `album`; the rest per file.
 */
export function groupPlan(plan, trackCount) {
  const album = []
  if (plan.files.length === trackCount && trackCount > 1) {
    for (const row of plan.files[0].rows) {
      const same = plan.files.every(f => f.rows.some(r => r.key === row.key && r.current === row.current && r.proposed === row.proposed))
      if (same) album.push({ ...row, paths: plan.files.map(f => f.path) })
    }
  }
  const shared = new Set(album.map(r => r.key))
  const tracks = plan.files
    .map(f => ({ ...f, rows: f.rows.filter(r => !shared.has(r.key)) }))
    .filter(f => f.rows.length > 0)
  return { album, tracks }
}

/** The tags to write to each file, without the unticked changes. */
export function planWrites(plan, optOut) {
  return plan.files.flatMap(f => {
    const tags = Object.fromEntries(f.rows.filter(r => !optOut.has(editId(f.path, r.key))).map(r => [r.key, r.proposed]))
    return Object.keys(tags).length ? [{ path: f.path, tags }] : []
  })
}

/** Some track has no ReplayGain track gain (as the library ReplayGain job's "missing" counts it). */
export function lacksReplayGain(tracks) {
  return tracks.some(t => tagText(t.tags?.rg_track_gain).trim() === '')
}

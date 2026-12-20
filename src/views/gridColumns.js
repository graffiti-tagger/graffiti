import { TAGS, CORE_FIELD_TAGS } from '../data/tags.js'
import { splitByUse } from '../data/tagHints.js'

// Column widths for tags that need specific sizing in the grid
const COL_WIDTHS = {
  title: 220, artist: 160, album: 180, albumartist: 160,
  tracknumber: 60, date: 70, genre: 110, discnumber: 60,
  bpm: 60, composer: 140, isrc: 130, label: 140, comment: 180,
}
const COL_ALIGN_RIGHT = new Set(["tracknumber", "date", "discnumber", "bpm"])

// File-level read-only columns not in the tag schema
const FILE_COLS = [
  { key: "health", label: "Health",    w: 80,  readOnly: true },
  { key: "fmt",    label: "Format",    w: 70,  readOnly: true },
  { key: "dur",    label: "Duration",  w: 80,  align: "right", readOnly: true },
  { key: "path",   label: "File Path", w: 340, readOnly: true },
]

/**
 * The grid's columns, built from the current tag schema. A function rather
 * than a module constant: the schema is loaded from the server (and changed
 * in Settings) after this module is first imported.
 */
export function gridColumns() {
  return [
    // A tag merged into another holds no values: its values show in that column
    ...TAGS.filter(t => !t.readOnly && !t.mergedInto && t.key !== "acoustid_fingerprint" && t.key !== "lyrics").map(t => ({
      key: t.key,
      label: t.label,
      group: t.group,
      w: COL_WIDTHS[t.key] ?? 120,
      align: COL_ALIGN_RIGHT.has(t.key) ? "right" : "left",
    })),
    ...FILE_COLS,
  ]
}

// Default visible columns: core field tags in a sensible display order, plus read-only file columns
const CORE_ORDER = ["albumartist", "artist", "album", "tracknumber", "discnumber", "title", "date", "genre"]

export function defaultGridColumns() {
  return [...CORE_ORDER.filter(k => CORE_FIELD_TAGS.some(t => t.key === k)), "health", "dur", "fmt"]
}

/**
 * The column picker's two sections: useful tags (see tagHints.js) and the
 * file columns first, every other tag (Other group last) under "More tags".
 */
export function columnPickerSections(columns) {
  const { useful, more } = splitByUse(columns.filter(c => c.group))
  return { lead: [...useful, ...columns.filter(c => !c.group)], more }
}

const VISIBLE_KEY = 'gt:grid:visible'

/** The remembered visible columns, in order, that still exist; the defaults when none are left. */
export function loadVisible(storage, availableKeys, defaults) {
  let saved
  try { saved = JSON.parse(storage.getItem(VISIBLE_KEY)) } catch { saved = null }
  const valid = Array.isArray(saved) ? saved.filter(k => availableKeys.includes(k)) : []
  return valid.length ? valid : defaults
}

export function saveVisible(storage, visible) {
  storage.setItem(VISIBLE_KEY, JSON.stringify(visible))
}

export const toggleColumn = (visible, key) => visible.includes(key) ? visible.filter(k => k !== key) : [...visible, key]

/** Moves a visible column one place left (dir -1) or right (dir 1). Column order changes only in the picker. */
export function moveColumn(visible, key, dir) {
  const i = visible.indexOf(key)
  const j = i + dir
  if (i < 0 || j < 0 || j >= visible.length) return visible
  const out = [...visible]
  ;[out[i], out[j]] = [out[j], out[i]]
  return out
}

/** Phone Grid: Title first, where it stays pinned while the table scrolls sideways. */
export const pinTitle = visible => visible.includes('title') ? ['title', ...visible.filter(k => k !== 'title')] : visible

/** Widest the pinned Title can be on a phone, so other columns stay in view beside it. */
export const PINNED_TITLE_MAX_W = 160

/**
 * Pixel widths for the visible columns and the table. The table gets an
 * explicit width: with only min-width, browsers ignore table-layout: fixed and
 * size columns from their content, so one long title can make the pinned
 * Title column wider than a phone screen and hide every other column.
 */
export function columnLayout(cols, widths, { checkboxWidth, pinTitle = false }) {
  const colWidths = cols.map(c => {
    const w = widths[c.key] ?? c.w
    return pinTitle && c.key === 'title' ? Math.min(w, PINNED_TITLE_MAX_W) : w
  })
  return { colWidths, tableWidth: checkboxWidth + colWidths.reduce((a, b) => a + b, 0) }
}

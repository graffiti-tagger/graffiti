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

// =============================================================
// Graffiti Tagger — canonical tag schema
//
// Each entry describes one logical tag field. The UI, grid
// column list and path-template placeholders derive from this
// file, which is hydrated at runtime from /api/tags/schema.
// =============================================================

import { useEffect, useState } from 'react'
import { hydrateId3Genres } from './id3genres.js'

export const TAGS = [

  // ── Core identity ─────────────────────────────────────────
  {
    key: "title",
    label: "Title",
    group: "core",
    coreField: true,
    gridDefault: true,   // default col #5
    placeholder: "%title%",
  },
  {
    key: "artist",
    label: "Artist",
    group: "core",
    coreField: true,
    gridDefault: true,   // default col #2
    placeholder: "%artist%",
  },
  {
    key: "albumartist",
    label: "Album Artist",
    group: "core",
    coreField: true,
    gridDefault: true,   // default col #1
    placeholder: "%albumartist%",
    notes: "Also written as ALBUM_ARTIST in some Vorbis tools.",
  },
  {
    key: "album",
    label: "Album",
    group: "core",
    coreField: true,
    gridDefault: true,   // default col #3
    placeholder: "%album%",
  },
  {
    key: "tracknumber",
    label: "Track #",
    group: "core",
    coreField: true,
    gridDefault: true,   // default col #4
    placeholder: "%tracknumber%",
    notes: "May be stored as 'n' or 'n/total'. In MP4, trkn is a binary atom holding both values.",
  },
  {
    key: "tracktotal",
    label: "Total Tracks",
    group: "core",
    gridDefault: false,
    placeholder: "%totaltracks%",
    notes: "In ID3 and MP4 this shares the same frame/atom as tracknumber. In Vorbis, stored separately or as 'n/total' in TRACKNUMBER.",
  },
  {
    key: "discnumber",
    label: "Disc #",
    group: "core",
    coreField: true,
    gridDefault: true,
    placeholder: "%discnumber%",
  },
  {
    key: "disctotal",
    label: "Total Discs",
    group: "core",
    gridDefault: false,
    placeholder: "%disctotal%",
    notes: "Shares frame/atom with discnumber, same pattern as tracktotal.",
  },
  {
    key: "date",
    label: "Date",
    group: "core",
    coreField: true,
    gridDefault: true,
    placeholder: "%date%",
    notes: "ID3v2.3 used TYER (year only) + TDAT; ID3v2.4 uses TDRC which supports full ISO 8601 dates. Vorbis DATE is the canonical field.",
  },
  {
    key: "genre",
    label: "Genre",
    group: "core",
    coreField: true,
    gridDefault: true,
    placeholder: "%genre%",
    notes: "ID3 TCON also has a numeric genre-code system inherited from ID3v1. MP4 has both gnre (numeric) and ©gen (text); prefer ©gen.",
  },

  // ── People ────────────────────────────────────────────────
  {
    key: "composer",
    label: "Composer",
    group: "people",
    gridDefault: false,
    placeholder: "%composer%",
  },
  {
    key: "lyricist",
    label: "Lyricist",
    group: "people",
    gridDefault: false,
    placeholder: "%lyricist%",
  },
  {
    key: "conductor",
    label: "Conductor",
    group: "people",
    gridDefault: false,
    placeholder: "%conductor%",
  },
  {
    key: "remixedby",
    label: "Remixed By",
    group: "people",
    gridDefault: false,
    placeholder: "%remixedby%",
  },
  {
    key: "performer",
    label: "Performer",
    group: "people",
    gridDefault: false,
    placeholder: "%performer%",
    notes: "Vorbis convention: 'Vocalist Name (vocals)', one tag per person.",
  },

  // ── Content ───────────────────────────────────────────────
  {
    key: "comment",
    label: "Comment",
    group: "content",
    gridDefault: false,
    placeholder: "%comment%",
    notes: "ID3 COMM frames require a language code (typically 'eng') and a short description field.",
  },
  {
    key: "lyrics",
    label: "Lyrics",
    group: "content",
    gridDefault: false,
    placeholder: null,
    notes: "Unsynchronised lyrics only. ID3 also has SYLT for time-coded lyrics.",
  },
  {
    key: "bpm",
    label: "BPM",
    group: "content",
    gridDefault: false,
    placeholder: "%bpm%",
  },
  {
    key: "key",
    label: "Initial Key",
    group: "content",
    gridDefault: false,
    placeholder: "%key%",
  },
  {
    key: "grouping",
    label: "Grouping",
    group: "content",
    gridDefault: false,
    placeholder: "%grouping%",
  },

  // ── Release info ──────────────────────────────────────────
  {
    key: "label",
    label: "Label",
    group: "release",
    gridDefault: false,
    placeholder: "%label%",
  },
  {
    key: "catalognumber",
    label: "Catalog Number",
    group: "release",
    gridDefault: false,
    placeholder: "%catalognumber%",
  },
  {
    key: "isrc",
    label: "ISRC",
    group: "release",
    gridDefault: false,
    placeholder: "%isrc%",
  },
  {
    key: "copyright",
    label: "Copyright",
    group: "release",
    gridDefault: false,
    placeholder: "%copyright%",
  },
  {
    key: "compilation",
    label: "Compilation",
    group: "release",
    gridDefault: false,
    placeholder: null,
    notes: "Boolean 0/1. ID3 TCMP is an iTunes extension; some tools use TXXX:COMPILATION instead.",
  },

  // ── ReplayGain ────────────────────────────────────────────
  {
    key: "rg_track_gain",
    label: "RG Track Gain",
    group: "replaygain",
    gridDefault: false,
    placeholder: null,
    notes: "Value in dB, e.g. '-7.23 dB'.",
  },
  {
    key: "rg_track_peak",
    label: "RG Track Peak",
    group: "replaygain",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "rg_album_gain",
    label: "RG Album Gain",
    group: "replaygain",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "rg_album_peak",
    label: "RG Album Peak",
    group: "replaygain",
    gridDefault: false,
    placeholder: null,
  },

  // ── MusicBrainz IDs ───────────────────────────────────────
  {
    key: "musicbrainz_recordingid",
    label: "MB Recording ID",
    group: "musicbrainz",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "musicbrainz_releaseid",
    label: "MB Release ID",
    group: "musicbrainz",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "musicbrainz_artistid",
    label: "MB Artist ID",
    group: "musicbrainz",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "musicbrainz_releasegroupid",
    label: "MB Release Group ID",
    group: "musicbrainz",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "musicbrainz_trackid",
    label: "MB Track ID",
    group: "musicbrainz",
    gridDefault: false,
    placeholder: null,
    notes: "The release-specific track ID, distinct from the recording ID.",
  },

  // ── AcoustID ──────────────────────────────────────────────
  {
    key: "acoustid_id",
    label: "AcoustID",
    group: "acoustid",
    gridDefault: false,
    placeholder: null,
  },
  {
    key: "acoustid_fingerprint",
    label: "AcoustID Fingerprint",
    group: "acoustid",
    gridDefault: false,
    placeholder: null,
    readOnly: true,
    notes: "Computed by fpcalc; very long string. Usually not displayed directly.",
  },

  // ── Technical (read-only, computed from the file) ─────────
  {
    key: "encoder",
    label: "Encoder",
    group: "technical",
    gridDefault: false,
    placeholder: null,
    readOnly: true,
  },
]

// ── Convenience lookups ──────────────────────────────────────

export const TAG_BY_KEY = {}
export const TAGS_BY_GROUP = {}
export const PATH_PLACEHOLDER_TAGS = []
export const DEFAULT_GRID_TAGS = []
export const CORE_FIELD_TAGS = []

// Groups in display order
export const TAG_GROUPS = [
  { key: "core",        label: "Core" },
  { key: "people",      label: "People" },
  { key: "content",     label: "Content" },
  { key: "release",     label: "Release" },
  { key: "replaygain",  label: "ReplayGain" },
  { key: "musicbrainz", label: "MusicBrainz" },
  { key: "acoustid",    label: "AcoustID" },
  { key: "technical",   label: "Technical" },
]

function rebuildDerivedLookups() {
  for (const k of Object.keys(TAG_BY_KEY)) delete TAG_BY_KEY[k]
  for (const k of Object.keys(TAGS_BY_GROUP)) delete TAGS_BY_GROUP[k]
  PATH_PLACEHOLDER_TAGS.length = 0
  DEFAULT_GRID_TAGS.length = 0
  CORE_FIELD_TAGS.length = 0

  for (const t of TAGS) {
    TAG_BY_KEY[t.key] = t
    ;(TAGS_BY_GROUP[t.group] ??= []).push(t)
    if (t.placeholder) PATH_PLACEHOLDER_TAGS.push(t)
    if (t.gridDefault) DEFAULT_GRID_TAGS.push(t)
    if (t.coreField) CORE_FIELD_TAGS.push(t)
  }
}

rebuildDerivedLookups()

const schemaListeners = new Set()
let schemaVersion = 0

export function subscribeTagSchema(listener) {
  schemaListeners.add(listener)
  return () => schemaListeners.delete(listener)
}

export function useTagSchemaVersion() {
  const [ver, setVer] = useState(schemaVersion)
  useEffect(() => subscribeTagSchema(() => setVer(schemaVersion)), [])
  return ver
}

export function hydrateTagSchema(schema) {
  if (!schema || typeof schema !== 'object') return
  if (Array.isArray(schema.tags) && schema.tags.length > 0) {
    TAGS.splice(0, TAGS.length, ...schema.tags.map(t => ({ ...t })))
  }
  if (Array.isArray(schema.groups) && schema.groups.length > 0) {
    TAG_GROUPS.splice(
      0,
      TAG_GROUPS.length,
      ...schema.groups.map(g => ({ key: g.key, label: g.label }))
    )
  }
  rebuildDerivedLookups()
  schemaVersion += 1
  for (const fn of schemaListeners) fn(schemaVersion)
}

// Re-fetch the schema from the API and hydrate. Used after runtime mutations.
export async function refreshTagSchema() {
  if (typeof fetch !== 'function') return
  try {
    const r = await fetch('/api/tags/schema')
    if (!r.ok) return
    const data = await r.json()
    hydrateTagSchema(data)
    // The genre list is part of the schema's vocabularies: a genre added in
    // the tag manager must reach the genre dropdowns without a page reload.
    hydrateId3Genres(data?.vocabularies?.id3_genre)
  } catch { /* keep existing schema */ }
}

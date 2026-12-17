// Tag names as stored in files (and tags_json) mapped to the logical keys used
// by the UI, tag policies and the tag schema. Several file names can map to
// one logical key (Picard's legacy names, ID3/Vorbis differences).
export const VORBIS_TO_LOGICAL: Record<string, string> = {
  replaygain_track_gain:      'rg_track_gain',
  replaygain_track_peak:      'rg_track_peak',
  replaygain_album_gain:      'rg_album_gain',
  replaygain_album_peak:      'rg_album_peak',
  musicbrainz_recordingid:    'musicbrainz_recordingid',
  musicbrainz_releaseid:      'musicbrainz_releaseid',
  musicbrainz_albumid:        'musicbrainz_releaseid',       // Picard legacy alias
  musicbrainz_artistid:       'musicbrainz_artistid',
  musicbrainz_albumartistid:  'musicbrainz_artistid',        // Picard legacy alias
  musicbrainz_releasegroupid: 'musicbrainz_releasegroupid',
  musicbrainz_albumreleasegroupid: 'musicbrainz_releasegroupid',
  musicbrainz_trackid:        'musicbrainz_trackid',
  musicbrainz_releasetrackid: 'musicbrainz_trackid',         // Picard legacy alias
  acoustid_id:                'acoustid_id',
  acoustid_fingerprint:       'acoustid_fingerprint',
  encoded_by:                 'encoder',
  initialkey:                 'key',
  remixer:                    'remixedby',                   // Picard
}

/** Logical key for a tag name read from a file. Case-insensitive. */
export function logicalTagKey(fileKey: string): string {
  const lower = fileKey.toLowerCase()
  return VORBIS_TO_LOGICAL[lower] ?? lower
}

/** A file's tags keyed by logical key; the first non-empty value wins. */
export function toLogicalTags(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = logicalTagKey(k)
    if (out[key] === undefined || out[key] === null || out[key] === '') out[key] = v
  }
  return out
}

/**
 * File tag names to write for a set of edits keyed by logical key. When the
 * file already holds the tag under another name (INITIALKEY for "key",
 * REMIXER for "remixedby"), the edit goes to that name, so the file doesn't
 * end up with two tags that disagree. Otherwise the logical key is used.
 */
export function toFileKeys(writes: Record<string, string | string[]>, existing: Record<string, unknown>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(writes)) {
    const logical = logicalTagKey(key)
    const present = Object.keys(existing).some(k => k.toLowerCase() === key.toLowerCase())
    const alias = present ? undefined : Object.keys(existing).find(k => logicalTagKey(k) === logical)
    out[alias ?? key] = value
  }
  return out
}

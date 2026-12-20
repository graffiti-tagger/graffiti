import { canonicalKey } from './drivers/standardTags.js'

// The tag drivers return each tag under one key for every format (see
// drivers/standardTags.ts). The UI, tag policies and the tag schema use the
// same keys, except for ReplayGain.
const LOGICAL: Record<string, string> = {
  replaygain_track_gain: 'rg_track_gain',
  replaygain_track_peak: 'rg_track_peak',
  replaygain_album_gain: 'rg_album_gain',
  replaygain_album_peak: 'rg_album_peak',
}

/**
 * Logical key for a tag key. Case-insensitive. Other names the drivers accept
 * for a key (Picard's MUSICBRAINZ_TRACKID for the recording ID...) give the
 * same key.
 */
export function logicalTagKey(fileKey: string): string {
  const key = canonicalKey(fileKey)
  return LOGICAL[key] ?? key
}

/** Tags keyed by logical key; the first non-empty value wins. */
export function toLogicalTags(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = logicalTagKey(k)
    if (out[key] === undefined || out[key] === null || out[key] === '') out[key] = v
  }
  return out
}

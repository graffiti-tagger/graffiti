import { toLogicalTags } from '../tagKeys.js'

// Compute a 0-100 health score for a track based on which mandatory tags are present.
// The tagSettings map comes from config.tagSettings.
// cover_art is a synthetic key (not a real tag field) — pass hasCoverArt separately.

export function computeHealth(
  tagsJson: string,
  hasCoverArt: boolean | null,
  tagSettings: Record<string, 'mandatory' | 'optional' | 'ignored'>
): number {
  // Policies use logical keys (rg_track_gain, musicbrainz_releasetrackid, key...);
  // tags_json holds the names in the file (replaygain_track_gain, REMIXER...).
  const tags = toLogicalTags(JSON.parse(tagsJson || '{}'))

  const mandatory = Object.entries(tagSettings)
    .filter(([, v]) => v === 'mandatory')
    .map(([k]) => k)

  if (mandatory.length === 0) return 100

  let present = 0
  for (const key of mandatory) {
    if (key === 'cover_art') {
      if (hasCoverArt === true) present++
    } else {
      const val = tags[key]
      if (val !== undefined && val !== null && val !== '') present++
    }
  }

  return Math.round((present / mandatory.length) * 100)
}

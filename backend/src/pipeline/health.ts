import { toLogicalTags } from '../tagKeys.js'

// Track health, defined once. A track's health is which of its mandatory
// tags (config.tagSettings) are missing; the score is the share present.
// Everything else derives from this: the score stored at scan and write, the
// album rollups (from the stored scores), the health-issues breakdown and
// the per-file score in the Process panel.
//
// The two rules that are not plain tags live here too:
// - cover_art is a policy key, not a tag: it counts as present only when the
//   file has embedded art (hasCoverArt === true; null, unknown, is missing).
// - duration (a property of the audio, not a tag) is not counted.

export type TagPolicy = 'mandatory' | 'optional' | 'ignored'
export type TagSettings = Record<string, TagPolicy>

export const COVER_ART = 'cover_art'

export interface TrackHealth {
  /** 0-100: the share of mandatory keys present, rounded. 100 when nothing is mandatory. */
  score: number
  /** The mandatory keys, in tagSettings order. */
  mandatory: string[]
  /** The mandatory keys this track lacks, in the same order. */
  missing: string[]
}

/** The keys health checks, in tagSettings order. */
export function mandatoryKeys(tagSettings: TagSettings): string[] {
  return Object.entries(tagSettings).filter(([, v]) => v === 'mandatory').map(([k]) => k)
}

/** Whether a tag value counts as present. Whitespace and empty lists count, as they always have. */
const isPresent = (value: unknown): boolean => value !== undefined && value !== null && value !== ''

/** The score for a number of mandatory keys and how many of them are missing. */
export function healthScore(mandatory: number, missing: number): number {
  return mandatory === 0 ? 100 : Math.round(((mandatory - missing) / mandatory) * 100)
}

/**
 * The health of a track from its tags as read from the file (driver keys, as
 * stored in tags_json) and whether it has embedded cover art.
 */
export function trackHealth(fileTags: Record<string, unknown>, hasCoverArt: boolean | null, tagSettings: TagSettings): TrackHealth {
  // Policies use logical keys (rg_track_gain...); files hold the driver keys
  // (replaygain_track_gain...), in any case and under alias names.
  const tags = toLogicalTags(fileTags)
  const mandatory = mandatoryKeys(tagSettings)
  const missing = mandatory.filter(key => key === COVER_ART ? hasCoverArt !== true : !isPresent(tags[key]))
  return { score: healthScore(mandatory.length, missing.length), mandatory, missing }
}

/**
 * The score a track will have once a match's tags are written, taken to fill
 * every mandatory tag: only cover art can still be missing. The Process panel
 * shows it after a release is accepted.
 */
export function scoreOnceTagged(health: TrackHealth): number {
  return healthScore(health.mandatory.length, health.missing.includes(COVER_ART) ? 1 : 0)
}

/** A track's health from its database row. */
export function storedTrackHealth(row: { tags_json: string | null; has_cover_art?: number | null }, tagSettings: TagSettings): TrackHealth {
  return trackHealth(JSON.parse(row.tags_json || '{}'), row.has_cover_art == null ? null : row.has_cover_art === 1, tagSettings)
}

/** The 0-100 health score from stored tags (tags_json) and the cover art flag. */
export function computeHealth(tagsJson: string, hasCoverArt: boolean | null, tagSettings: TagSettings): number {
  return trackHealth(JSON.parse(tagsJson || '{}'), hasCoverArt, tagSettings).score
}

export interface HealthIssues {
  /** Each mandatory key some track lacks: how many lack it, out of how many checked. Most missing first. */
  issues: Array<{ key: string; missing: number; total: number }>
  /** Tracks checked. 0 when nothing is mandatory. */
  total: number
}

/** How many of these tracks lack each mandatory key. */
export function healthIssues(tracks: Array<{ tags_json: string | null; has_cover_art?: number | null }>, tagSettings: TagSettings): HealthIssues {
  const mandatory = mandatoryKeys(tagSettings)
  if (mandatory.length === 0) return { issues: [], total: 0 }
  const missing = new Map(mandatory.map(k => [k, 0]))
  for (const track of tracks) {
    for (const key of storedTrackHealth(track, tagSettings).missing) missing.set(key, missing.get(key)! + 1)
  }
  const issues = [...missing]
    .filter(([, n]) => n > 0)
    .map(([key, n]) => ({ key, missing: n, total: tracks.length }))
    .sort((a, b) => b.missing - a.missing)
  return { issues, total: tracks.length }
}

/**
 * For SQL over tracks grouped into albums: an album is below full health when
 * any track with a score is below 100. Tracks with no score yet are left out.
 */
export const ALBUM_BELOW_FULL_HEALTH_SQL = 'MIN(health_score) < 100'

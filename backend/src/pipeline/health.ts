import { toLogicalTags } from '../tagKeys.js'
import { HEALTH_INTEGRITY_CHECKS, INTEGRITY_CHECKS, currentProbes, type Probes, type Severity } from './integrityChecks.js'

export { durationSeconds, TRACK_LENGTH } from './integrityChecks.js'

// Track health, defined once. The policy (config.tagSettings plus
// config.healthChecks) says what is checked:
// - tags set Mandatory in the tag policy. ReplayGain tags are tags like any
//   other here; only their fix differs (rsgain).
// - art types set Mandatory in the same policy (cover_art is the front
//   cover, art_* the other picture types). A file's picture types come from
//   the drivers (readPictureTypes) and are stored in tracks.picture_types.
// - the health-stage integrity checks (integrityChecks.ts), each with
//   enabled and parameters.
// - album checks (ALBUM_CHECKS), over the tracks of one album.
// A track's score is the share of its track checks that pass; an album has
// issues when a track is below 100 or an album check fails. Everything else
// derives from this: the score stored at scan and write, the album rollups,
// the health-issues breakdown, the headline numbers and the per-file score
// in the Process panel.

export type TagPolicy = 'mandatory' | 'optional' | 'ignored'
export type TagSettings = Record<string, TagPolicy>

/** The front cover's policy key. It predates the other art types, so it keeps its name. */
export const COVER_ART = 'cover_art'

export interface ArtType {
  /** Policy key in tagSettings. */
  key: string
  label: string
  /** The picture types (ID3 APIC / FLAC PICTURE numbering) that count as this art. */
  pictureTypes: number[]
  defaultPolicy: TagPolicy
}

// Type 0 ("Other") counts as a front cover: many taggers store the cover
// under it, and before picture types were checked any picture counted.
export const ART_TYPES: ArtType[] = [
  { key: COVER_ART, label: 'Front cover', pictureTypes: [3, 0], defaultPolicy: 'mandatory' },
  { key: 'art_back', label: 'Back cover', pictureTypes: [4], defaultPolicy: 'ignored' },
  { key: 'art_leaflet', label: 'Booklet (leaflet page)', pictureTypes: [5], defaultPolicy: 'ignored' },
  { key: 'art_media', label: 'Media (disc label)', pictureTypes: [6], defaultPolicy: 'ignored' },
  { key: 'art_lead_artist', label: 'Lead artist', pictureTypes: [7], defaultPolicy: 'ignored' },
  { key: 'art_artist', label: 'Artist', pictureTypes: [8], defaultPolicy: 'ignored' },
  { key: 'art_conductor', label: 'Conductor', pictureTypes: [9], defaultPolicy: 'ignored' },
  { key: 'art_band', label: 'Band', pictureTypes: [10], defaultPolicy: 'ignored' },
  { key: 'art_composer', label: 'Composer', pictureTypes: [11], defaultPolicy: 'ignored' },
  { key: 'art_lyricist', label: 'Lyricist', pictureTypes: [12], defaultPolicy: 'ignored' },
  { key: 'art_recording_location', label: 'Recording location', pictureTypes: [13], defaultPolicy: 'ignored' },
  { key: 'art_during_recording', label: 'During recording', pictureTypes: [14], defaultPolicy: 'ignored' },
  { key: 'art_during_performance', label: 'During performance', pictureTypes: [15], defaultPolicy: 'ignored' },
  { key: 'art_screen_capture', label: 'Screen capture', pictureTypes: [16], defaultPolicy: 'ignored' },
  { key: 'art_illustration', label: 'Illustration', pictureTypes: [18], defaultPolicy: 'ignored' },
  { key: 'art_band_logo', label: 'Band logo', pictureTypes: [19], defaultPolicy: 'ignored' },
  { key: 'art_publisher_logo', label: 'Publisher logo', pictureTypes: [20], defaultPolicy: 'ignored' },
  { key: 'art_icon', label: 'File icon', pictureTypes: [1, 2], defaultPolicy: 'ignored' },
]
const ART_BY_KEY = new Map(ART_TYPES.map(a => [a.key, a]))

/** Whether a tag policy key is an art type rather than a tag. */
export const isArtKey = (key: string): boolean => ART_BY_KEY.has(key)

// --- Integrity and album checks ---------------------------------------------

export interface CheckParam { key: string; label: string; min?: number }

export interface CheckSettings { enabled: boolean; [param: string]: number | boolean }

export interface CheckDefinition {
  id: string
  label: string
  description: string
  defaults: CheckSettings
  params: CheckParam[]
}

/** Facts about a track from its file, apart from its tags. */
export interface TrackFacts {
  /** Picture types embedded in the file. null: not read (rows from before picture types were stored). */
  pictureTypes: number[] | null
  /** Whether the file has any embedded picture; used when pictureTypes is null. */
  hasCoverArt?: boolean | null
  /** Whether the file's folder holds a cover image (folderCoverRank in art.ts). */
  folderCover?: boolean | null
  /** The duration as the drivers give it ("m:ss"). null or "": unknown. undefined: not read, so not checked. */
  duration?: string | null
  /** Integrity probe results that still describe the file (integrityChecks.ts). */
  probes?: Probes
  /** The track's tags by logical key; trackHealth sets them for the integrity checks. */
  tags?: Record<string, unknown>
}
export const ALBUM_GAIN_DIFFERS = 'album_gain_differs'

export const ALBUM_CHECKS: CheckDefinition[] = [
  {
    id: ALBUM_GAIN_DIFFERS,
    label: 'Album gain differs within album',
    description: 'Flags albums whose tracks have different ReplayGain album gain values, or where some tracks have one and others do not.',
    defaults: { enabled: true },
    params: [],
  },
]

export interface HealthChecks {
  integrity: Record<string, CheckSettings>
  album: Record<string, CheckSettings>
}

/** config.healthChecks, with each check's defaults filled in. Unknown checks are kept. */
export function normalizeHealthChecks(saved: unknown): HealthChecks {
  const obj = (saved && typeof saved === 'object' ? saved : {}) as Partial<Record<keyof HealthChecks, unknown>>
  const fill = (defs: CheckDefinition[], group: unknown): Record<string, CheckSettings> => {
    const given = (group && typeof group === 'object' ? group : {}) as Record<string, unknown>
    const out: Record<string, CheckSettings> = {}
    for (const [id, value] of Object.entries(given)) if (value && typeof value === 'object') out[id] = value as CheckSettings
    for (const def of defs) out[def.id] = { ...def.defaults, ...(out[def.id] ?? {}) }
    return out
  }
  return { integrity: fill(HEALTH_INTEGRITY_CHECKS, obj.integrity), album: fill(ALBUM_CHECKS, obj.album) }
}

/** Why a healthChecks setting can't be saved, or null. */
export function healthChecksProblem(value: unknown): string | null {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'healthChecks must be an object'
  for (const [groupName, defs] of [['integrity', HEALTH_INTEGRITY_CHECKS], ['album', ALBUM_CHECKS]] as const) {
    const group = (value as Record<string, unknown>)[groupName]
    if (group === undefined) continue
    if (!group || typeof group !== 'object' || Array.isArray(group)) return `healthChecks.${groupName} must be an object`
    for (const def of defs) {
      const s = (group as Record<string, unknown>)[def.id]
      if (s === undefined) continue
      if (!s || typeof s !== 'object' || Array.isArray(s)) return `healthChecks.${groupName}.${def.id} must be an object`
      const settings = s as Record<string, unknown>
      if (settings.enabled !== undefined && typeof settings.enabled !== 'boolean') return `healthChecks.${groupName}.${def.id}.enabled must be true or false`
      for (const p of def.params) {
        const v = settings[p.key]
        if (v === undefined) continue
        if (typeof v !== 'number' || !Number.isFinite(v) || (p.min !== undefined && v < p.min)) {
          return `healthChecks.${groupName}.${def.id}.${p.key} must be a number${p.min !== undefined ? ` of at least ${p.min}` : ''}`
        }
      }
    }
  }
  return null
}

// --- The policy --------------------------------------------------------------

export interface HealthPolicy {
  tagSettings: TagSettings
  checks: HealthChecks
  /** A cover image in the album's folder (folderCoverRank in art.ts) counts as the front cover. */
  folderCover: boolean
}

/** The health policy in a config. */
export function healthPolicy(config: { tagSettings?: TagSettings; healthChecks?: unknown; folderImageCountsAsCover?: boolean }): HealthPolicy {
  return { tagSettings: config.tagSettings ?? {}, checks: normalizeHealthChecks(config.healthChecks), folderCover: config.folderImageCountsAsCover === true }
}

const asPolicy = (p: HealthPolicy | TagSettings): HealthPolicy =>
  isHealthPolicy(p) ? p : { tagSettings: p, checks: normalizeHealthChecks(undefined), folderCover: false }
const isHealthPolicy = (p: HealthPolicy | TagSettings): p is HealthPolicy =>
  typeof (p as HealthPolicy).tagSettings === 'object' && typeof (p as HealthPolicy).checks === 'object'

const albumCheckOn = (policy: HealthPolicy, id: string): boolean => policy.checks.album[id]?.enabled === true

// --- Track health ------------------------------------------------------------

/** missing_tag, missing_art, album_gain_differs, or the id of an integrity check. */
export type IssueKind = 'missing_tag' | 'missing_art' | 'album_gain_differs' | (string & {})

export interface HealthIssue {
  kind: IssueKind
  /** The check: a tag key, an art key, an integrity or album check id. */
  key: string
  /** What is wrong, for integrity checks ("Length unknown"). */
  detail?: string
  /** Integrity checks: how to read it. */
  severity?: Severity
}

export interface TrackHealth {
  /** 0-100: the share of this track's checks that pass, rounded. 100 when nothing is checked. */
  score: number
  /** The scored checks run on this track: mandatory tags and art in tagSettings order, then integrity checks (info checks are not scored). */
  mandatory: string[]
  /** The scored checks this track fails, in the same order. */
  missing: string[]
  /** The failing checks with their kind, info hits included. */
  issues: HealthIssue[]
}

/** The mandatory keys (tags and art types), in tagSettings order. */
export function mandatoryKeys(tagSettings: TagSettings): string[] {
  return Object.entries(tagSettings).filter(([, v]) => v === 'mandatory').map(([k]) => k)
}

/** Whether a tag value counts as present. Whitespace and empty lists count, as they always have. */
const isPresent = (value: unknown): boolean => value !== undefined && value !== null && value !== ''

/** The score for a number of checks and how many of them fail. */
export function healthScore(checks: number, failing: number): number {
  return checks === 0 ? 100 : Math.round(((checks - failing) / checks) * 100)
}

/** Whether these picture types hold a front cover, by the rule health uses. */
export function hasFrontCover(pictureTypes: number[]): boolean {
  return ART_BY_KEY.get(COVER_ART)!.pictureTypes.some(t => pictureTypes.includes(t))
}

function hasArt(art: ArtType, facts: TrackFacts, policy: HealthPolicy): boolean {
  if (art.key === COVER_ART && policy.folderCover && facts.folderCover === true) return true
  // Picture types not read: the old rule, any picture is a front cover
  if (facts.pictureTypes === null) return art.key === COVER_ART && facts.hasCoverArt === true
  return art.pictureTypes.some(t => facts.pictureTypes!.includes(t))
}

const toFacts = (f: boolean | null | TrackFacts): TrackFacts =>
  f !== null && typeof f === 'object' ? f : { pictureTypes: null, hasCoverArt: f }

/**
 * The health of a track from its tags as read from the file (driver keys, as
 * stored in tags_json) and its other facts. A boolean for facts is the old
 * "has embedded cover art": picture types and length then count as not read.
 */
export function trackHealth(fileTags: Record<string, unknown>, facts: boolean | null | TrackFacts, policyOrTags: HealthPolicy | TagSettings): TrackHealth {
  const policy = asPolicy(policyOrTags)
  const known = toFacts(facts)
  // Policies use logical keys (rg_track_gain...); files hold the driver keys
  // (replaygain_track_gain...), in any case and under alias names.
  const tags = toLogicalTags(fileTags)
  const mandatory: string[] = []
  const issues: HealthIssue[] = []
  for (const key of mandatoryKeys(policy.tagSettings)) {
    mandatory.push(key)
    const art = ART_BY_KEY.get(key)
    if (art) {
      if (!hasArt(art, known, policy)) issues.push({ kind: 'missing_art', key })
    } else if (!isPresent(tags[key])) {
      issues.push({ kind: 'missing_tag', key })
    }
  }
  const withTags: TrackFacts = { ...known, tags }
  for (const check of HEALTH_INTEGRITY_CHECKS) {
    const settings = policy.checks.integrity[check.id]
    if (!settings?.enabled || !check.applies(withTags)) continue
    // Info checks are shown but not scored: many good files fail them (such as
    // a FLAC MD5 left unset by the encoder), so they must not flag the album
    const scored = check.severity !== 'info'
    if (scored) mandatory.push(check.id)
    const detail = check.test(withTags, settings)
    if (detail) issues.push({ kind: check.id, key: check.id, detail, severity: check.severity })
  }
  const missing = issues.filter(i => i.severity !== 'info').map(i => i.key)
  return { score: healthScore(mandatory.length, missing.length), mandatory, missing, issues }
}

/**
 * The score a track will have once a match's tags are written, taken to fill
 * every mandatory tag: art and integrity checks can still fail. The Process
 * panel shows it after a release is accepted.
 */
export function scoreOnceTagged(health: TrackHealth): number {
  return healthScore(health.mandatory.length, health.issues.filter(i => i.kind !== 'missing_tag').length)
}

/** A row of the tracks table, as far as health needs it. */
export interface HealthRow {
  tags_json: string | null
  has_cover_art?: number | null
  picture_types?: string | null
  /** 1 when the track's folder holds a cover image (folderCoverRank in art.ts). */
  has_folder_cover?: number | null
  duration?: string | null
  /** Integrity probe results (integrityChecks.ts), with the size and mtime they were taken at. */
  integrity_json?: string | null
  file_size?: number | null
  file_mtime?: number | null
}

/**
 * A track's facts from its database row. picture_types is NULL until the file
 * is read again after the upgrade that added it; until then the row is judged
 * as before (any picture is a front cover, length not checked: the old
 * drivers did not read the length of MP3, Ogg and M4A files).
 */
export function rowFacts(row: HealthRow): TrackFacts {
  const hasCoverArt = row.has_cover_art == null ? null : row.has_cover_art === 1
  const folderCover = row.has_folder_cover === 1
  if (row.picture_types == null) return { pictureTypes: null, hasCoverArt, folderCover }
  let pictureTypes: number[] = []
  try {
    const parsed: unknown = JSON.parse(row.picture_types)
    if (Array.isArray(parsed)) pictureTypes = parsed.filter((n): n is number => typeof n === 'number')
  } catch { /* an unreadable list counts as no pictures */ }
  return { pictureTypes, hasCoverArt, folderCover, duration: row.duration ?? null, probes: currentProbes(row.integrity_json, row.file_size, row.file_mtime) }
}

/** A track's health from its database row. */
export function storedTrackHealth(row: HealthRow, policy: HealthPolicy | TagSettings): TrackHealth {
  return trackHealth(JSON.parse(row.tags_json || '{}'), rowFacts(row), policy)
}

/** The 0-100 health score from stored tags (tags_json) and the track's facts. */
export function computeHealth(tagsJson: string, facts: boolean | null | TrackFacts, policy: HealthPolicy | TagSettings): number {
  return trackHealth(JSON.parse(tagsJson || '{}'), facts, policy).score
}

// --- Albums ------------------------------------------------------------------

/**
 * The ReplayGain album gain of a track, as compared within an album: the
 * number to two decimals with " dB" ("-7.5 dB" and "-7.50 dB" are the same),
 * else the text as written. null when the track has none.
 */
export function albumGainOf(fileTags: Record<string, unknown>): string | null {
  const raw = toLogicalTags(fileTags).rg_album_gain
  const value = (Array.isArray(raw) ? raw.find(v => typeof v === 'string' && v.trim() !== '') : raw)
  if (typeof value !== 'string' || value.trim() === '') return null
  const m = value.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*(?:dB)?$/i)
  return m ? `${Number(m[1]).toFixed(2)} dB` : value.trim()
}

/** The album a track is grouped under for album health (the same as the unhealthy albums list). */
export function albumIdentity(row: { albumartist?: string | null; artist?: string | null; album?: string | null }): string {
  return `${row.albumartist ?? row.artist ?? 'Unknown Artist'}\u0000${row.album ?? 'Unknown Album'}`
}

// The same identity in SQL, over the tracks table
export const ALBUM_ARTIST_SQL = `COALESCE(albumartist, artist, 'Unknown Artist')`
export const ALBUM_TITLE_SQL = `COALESCE(album, 'Unknown Album')`

/**
 * Album checks need the album tag on every track: loose tracks listed under
 * "Unknown Album" are not one album.
 */
export function albumIssues(tracks: Array<{ album?: string | null; album_gain?: string | null }>, policy: HealthPolicy | TagSettings): HealthIssue[] {
  const p = asPolicy(policy)
  const issues: HealthIssue[] = []
  if (tracks.length === 0 || tracks.some(t => !t.album)) return issues
  if (albumCheckOn(p, ALBUM_GAIN_DIFFERS)) {
    const gains = tracks.map(t => t.album_gain ?? null)
    const values = new Set(gains.filter(g => g !== null))
    if (values.size > 1 || (values.size === 1 && gains.includes(null))) issues.push({ kind: 'album_gain_differs', key: ALBUM_GAIN_DIFFERS })
  }
  return issues
}

/**
 * For SQL over tracks grouped into albums: true when an enabled album check
 * fails. `album` and `gain` name the columns with the album tag and the
 * album gain (albumGainOf).
 */
export function albumCheckFailsSql(policy: HealthPolicy, album = 'album', gain = 'album_gain'): string {
  const parts: string[] = []
  if (albumCheckOn(policy, ALBUM_GAIN_DIFFERS)) {
    parts.push(`(COUNT(${gain}) > 0 AND (COUNT(DISTINCT ${gain}) > 1 OR COUNT(${gain}) < COUNT(*)))`)
  }
  if (parts.length === 0) return '0'
  return `(COUNT(${album}) = COUNT(*) AND (${parts.join(' OR ')}))`
}

/**
 * For SQL over tracks grouped into albums: an album has issues when any
 * track with a score is below 100, or an album check fails. Tracks with no
 * score yet are left out of the first part.
 */
export function albumHasIssuesSql(policy: HealthPolicy, album = 'album', gain = 'album_gain'): string {
  return `(MIN(health_score) < 100 OR ${albumCheckFailsSql(policy, album, gain)})`
}

// --- Issue lists ---------------------------------------------------------------

export interface IssueCount {
  key: string
  kind: IssueKind
  /** Tracks that fail this check (for album checks: the tracks of the failing albums). */
  missing: number
  /** Tracks checked. */
  total: number
}

export interface HealthIssues {
  /** Each check some track fails: how many fail it, out of how many checked. Most failing first. */
  issues: IssueCount[]
  /** Tracks checked. 0 when nothing is checked. */
  total: number
}

/** How many of these tracks fail each check, album checks included. */
export function healthIssues(
  tracks: Array<HealthRow & { albumartist?: string | null; artist?: string | null; album?: string | null; album_gain?: string | null }>,
  policyOrTags: HealthPolicy | TagSettings,
): HealthIssues {
  const policy = asPolicy(policyOrTags)
  const counts = new Map<string, IssueCount>()
  let checked = false
  const add = (issue: HealthIssue, n: number) => {
    const c = counts.get(issue.key) ?? { key: issue.key, kind: issue.kind, missing: 0, total: tracks.length }
    c.missing += n
    counts.set(issue.key, c)
  }
  // Mandatory keys first, in tagSettings order, so ties keep that order
  for (const key of mandatoryKeys(policy.tagSettings)) counts.set(key, { key, kind: isArtKey(key) ? 'missing_art' : 'missing_tag', missing: 0, total: tracks.length })
  for (const track of tracks) {
    const health = storedTrackHealth(track, policy)
    if (health.mandatory.length) checked = true
    for (const issue of health.issues) add(issue, 1)
  }
  const albums = new Map<string, typeof tracks>()
  for (const t of tracks) albums.set(albumIdentity(t), [...(albums.get(albumIdentity(t)) ?? []), t])
  for (const albumTracks of albums.values()) {
    if (albumTracks.every(t => t.album) && Object.values(policy.checks.album).some(c => c.enabled)) checked = true
    const withGain = albumTracks.map(t => ({ album: t.album, album_gain: t.album_gain !== undefined ? t.album_gain : albumGainOf(JSON.parse(t.tags_json || '{}')) }))
    for (const issue of albumIssues(withGain, policy)) add(issue, albumTracks.length)
  }
  if (!checked) return { issues: [], total: 0 }
  const issues = [...counts.values()].filter(c => c.missing > 0).sort((a, b) => b.missing - a.missing)
  return { issues, total: tracks.length }
}

/** A short hint on how to fix an issue. */
export function issueHint(issue: { kind: IssueKind; key: string }): string {
  switch (issue.kind) {
    case 'missing_tag':
      return issue.key.startsWith('rg_') ? 'Run ReplayGain (rsgain) on the album.' : 'Refetch from MusicBrainz or edit the tag.'
    case 'missing_art':
      return issue.key === COVER_ART ? 'Refetch to download the cover, or add an image.' : 'Add an image of this type to the file.'
    case 'album_gain_differs':
      return 'Run ReplayGain (rsgain) on the whole album.'
    default:
      return INTEGRITY_HINTS[issue.kind] ?? 'Check the file, then replace or re-rip it.'
  }
}

const INTEGRITY_HINTS: Record<string, string> = {
  track_length: 'The file may be damaged or cut short: check it, then replace or re-rip it.',
  decode: 'The file is damaged: replace or re-rip it.',
  length_mismatch: 'The file is probably cut short: replace or re-rip it.',
  m4a_structure: 'The file is damaged or cut short: replace or re-rip it.',
  mp3_crc: 'Listen to it. If it was not run through mp3gain or a similar tool, replace it.',
  flac_md5: 'Re-encode with flac to add an MD5 (flac -f --keep-foreign-metadata), or re-rip.',
  silent: 'Listen to it: a silent track may be intended (a hidden track), or a failed rip.',
  fake_24bit: 'The file holds 16-bit audio: a 16-bit copy loses nothing.',
  fake_lossless: 'Show its spectrogram. If the cutoff is there, look for a true lossless source.',
  acoustid_recording: 'Check the recording ID: refetch the album, or fix the tag. If the tag is right, the audio may be another recording.',
  musicbrainz_length: 'Check that the release matches. A much shorter file may be cut short.',
}

/** { label } for art (with the picture type to embed) and checks (and severity for integrity checks); {} for tags, which the UI names (their names can be changed). */
export function issueLabel(issue: { kind: IssueKind; key: string }): { label?: string; severity?: Severity; pictureType?: number } {
  if (issue.kind === 'missing_tag') return {}
  // The picture type to embed to fix missing art
  const art = ART_BY_KEY.get(issue.key)
  if (issue.kind === 'missing_art' && art) return { label: art.label, pictureType: art.pictureTypes[0] }
  const check = INTEGRITY_CHECKS.find(c => c.id === issue.key)
  return check ? { label: check.label, severity: check.severity } : { label: checkLabel(issue.key) }
}

/** A label for a check (tags use their own names; this gives the key back for them). */
export function checkLabel(key: string): string {
  return ART_BY_KEY.get(key)?.label
    ?? INTEGRITY_CHECKS.find(c => c.id === key)?.label
    ?? ALBUM_CHECKS.find(c => c.id === key)?.label
    ?? key
}

/** The checks the Settings page offers: art types, integrity and album checks with their parameters. */
export function healthCheckDefinitions() {
  const strip = ({ id, label, description, defaults, params }: CheckDefinition) => ({ id, label, description, defaults, params })
  return {
    art: ART_TYPES.map(({ key, label, pictureTypes, defaultPolicy }) => ({ key, label, pictureTypes, defaultPolicy })),
    integrity: INTEGRITY_CHECKS.map(c => ({ ...strip(c), stage: c.stage, probe: c.probe ?? null, severity: c.severity, cost: c.cost })),
    album: ALBUM_CHECKS.map(strip),
  }
}

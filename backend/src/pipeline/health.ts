import { createHash } from 'crypto'
import type Database from 'better-sqlite3'
import { toLogicalTags } from '../tagKeys.js'
import { HEALTH_INTEGRITY_CHECKS, INTEGRITY_CHECKS, currentProbes, type CheckCost, type Probes, type Severity } from './integrityChecks.js'
import { DUPLICATE_TRACKS, duplicateSets, normalTitle, withoutCopySuffix, type DuplicateKeys } from './duplicates.js'
import { MISSING_TRACKS, SURPLUS_TRACKS, releaseCheck, releaseFactsOf } from './releaseTracks.js'
import { normalizeTagFormats, type TagFormatPrefs } from '../tagFormats.js'
import { decodeKeptTags } from './decodeErrors.js'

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
// issues when a track is below 100 or an album check fails.
// The user can ignore an issue instance (healthIgnores.ts): a track's issue
// (track and check) or an album's (album and check). Each issue has a
// fingerprint of its facts; an ignore holds only while the fingerprint is the
// same, so an issue whose facts change shows again. An ignored issue counts
// as passing everywhere: the score, the album rollups and the counts. Everything else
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
  /** The tag formats the user prefers (config.tagFormats); trackHealth sets them for the tag format check. */
  tagFormats?: TagFormatPrefs
}
export const ALBUM_GAIN_DIFFERS = 'album_gain_differs'
export { DUPLICATE_TRACKS, MISSING_TRACKS, SURPLUS_TRACKS }

export interface AlbumCheckDefinition extends CheckDefinition {
  cost: CheckCost
}

export const ALBUM_CHECKS: AlbumCheckDefinition[] = [
  {
    id: ALBUM_GAIN_DIFFERS,
    label: 'Album gain differs within album',
    description: 'Flags albums whose tracks have different ReplayGain album gain values, or where some tracks have one and others do not.',
    cost: { tier: 'fast', text: 'Fast: from the tags already read.' },
    defaults: { enabled: true },
    params: [],
  },
  {
    id: DUPLICATE_TRACKS,
    label: 'Duplicate tracks',
    description: 'Flags albums with more than one copy of a track: the same disc and track number and title, '
      + 'a file name with a copy suffix such as " (1)" or " - Copy" next to the original, '
      + 'or the same audio fingerprint where the files already hold one. You pick the copy to keep; nothing is removed on its own.',
    cost: { tier: 'fast', text: 'Fast: from the tags and file names already read. No fingerprints are computed for it.' },
    defaults: { enabled: true },
    params: [],
  },
  {
    id: MISSING_TRACKS,
    label: 'Missing tracks',
    description: 'Flags albums where the release the files agree on has track numbers with no file, by the track and disc totals in the tags. '
      + 'Shown for information: you may not have, or want, every track.',
    cost: { tier: 'fast', text: 'Fast: from the tags already read. Nothing is looked up.' },
    defaults: { enabled: true },
    params: [],
  },
  {
    id: SURPLUS_TRACKS,
    label: 'Surplus tracks',
    description: 'Flags files beyond the release the files agree on: files of another release in the same folder, a track number beyond the total, '
      + 'more files than the total, or a release track ID twice. You choose: keep them, move them to the holding folder, or retag them.',
    cost: { tier: 'fast', text: 'Fast: from the tags already read (release IDs, track numbers and totals). Nothing is looked up.' },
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
  /** The tag formats wanted in each kind of file (tagFormats.ts). */
  tagFormats: TagFormatPrefs
}

/** The health policy in a config. */
export function healthPolicy(config: { tagSettings?: TagSettings; healthChecks?: unknown; folderImageCountsAsCover?: boolean; tagFormats?: unknown }): HealthPolicy {
  return {
    tagSettings: config.tagSettings ?? {}, checks: normalizeHealthChecks(config.healthChecks),
    folderCover: config.folderImageCountsAsCover === true, tagFormats: normalizeTagFormats(config.tagFormats),
  }
}

const asPolicy = (p: HealthPolicy | TagSettings): HealthPolicy =>
  isHealthPolicy(p) ? { ...p, tagFormats: p.tagFormats ?? normalizeTagFormats(undefined) }
    : { tagSettings: p, checks: normalizeHealthChecks(undefined), folderCover: false, tagFormats: normalizeTagFormats(undefined) }
const isHealthPolicy = (p: HealthPolicy | TagSettings): p is HealthPolicy =>
  typeof (p as HealthPolicy).tagSettings === 'object' && typeof (p as HealthPolicy).checks === 'object'

const albumCheckOn = (policy: HealthPolicy, id: string): boolean => policy.checks.album[id]?.enabled === true

// --- Track health ------------------------------------------------------------

/** missing_tag, missing_art, an album check's id, or the id of an integrity check. */
export type IssueKind = 'missing_tag' | 'missing_art' | 'album_gain_differs' | 'duplicate_tracks' | (string & {})

export interface HealthIssue {
  kind: IssueKind
  /** The check: a tag key, an art key, an integrity or album check id. */
  key: string
  /** What is wrong, for integrity checks ("Length unknown"). */
  detail?: string
  /** Integrity checks: how to read it. */
  severity?: Severity
  /** Album checks: the tracks it concerns, when not the whole album (duplicates: the copies). */
  tracks?: number
  /** The facts of this instance of the issue: an ignore holds while they stay the same. */
  fingerprint?: string
  /**
   * Album checks about some files (surplus tracks): each file with what makes
   * it so. Such an issue is ignored per file (a track ignore with the file's
   * fingerprint); it counts while a file is not ignored.
   */
  files?: Array<{ path: string; detail: string; fingerprint: string }>
}

/** Ignored issue instances of one track or album: check key to fingerprint. */
export type IgnoredIssues = ReadonlyMap<string, string>

/** Every ignore, by track path and by album (albumIdentity). */
export interface HealthIgnores {
  tracks: ReadonlyMap<string, IgnoredIssues>
  albums: ReadonlyMap<string, IgnoredIssues>
}

export const NO_IGNORES: HealthIgnores = { tracks: new Map(), albums: new Map() }

/** The fingerprint of an issue: its own, else what is wrong (detail), else none. */
export const issueFingerprint = (issue: HealthIssue): string => issue.fingerprint ?? issue.detail ?? ''

/** The fingerprint of an ignore that holds whatever the issue's facts (an album check on the whole album). */
export const ANY_INSTANCE = '*'

const isIgnored = (issue: HealthIssue, ignored?: IgnoredIssues): boolean => {
  const f = ignored?.get(issue.key)
  return f !== undefined && (f === ANY_INSTANCE || f === issueFingerprint(issue))
}

/** Splits issues into those that count and those ignored. */
function splitIgnored(all: HealthIssue[], ignored?: IgnoredIssues): { issues: HealthIssue[]; ignored: HealthIssue[] } {
  const issues: HealthIssue[] = []
  const skipped: HealthIssue[] = []
  for (const i of all) (isIgnored(i, ignored) ? skipped : issues).push(i)
  return { issues, ignored: skipped }
}

export interface TrackHealth {
  /** 0-100: the share of this track's checks that pass, rounded. 100 when nothing is checked. */
  score: number
  /** The scored checks run on this track: mandatory tags and art in tagSettings order, then integrity checks (info checks are not scored). */
  mandatory: string[]
  /** The scored checks this track fails, in the same order. Ignored ones pass. */
  missing: string[]
  /** The failing checks with their kind, info hits included; not the ignored ones. */
  issues: HealthIssue[]
  /** The failing checks the user ignored. They count as passing. */
  ignored: HealthIssue[]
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
export function trackHealth(fileTags: Record<string, unknown>, facts: boolean | null | TrackFacts, policyOrTags: HealthPolicy | TagSettings, ignored?: IgnoredIssues): TrackHealth {
  const policy = asPolicy(policyOrTags)
  const known = toFacts(facts)
  // Policies use logical keys (rg_track_gain...); files hold the driver keys
  // (replaygain_track_gain...), in any case and under alias names.
  const tags = toLogicalTags(fileTags)
  const mandatory: string[] = []
  const failing: HealthIssue[] = []
  for (const key of mandatoryKeys(policy.tagSettings)) {
    mandatory.push(key)
    const art = ART_BY_KEY.get(key)
    if (art) {
      if (!hasArt(art, known, policy)) failing.push({ kind: 'missing_art', key })
    } else if (!isPresent(tags[key])) {
      failing.push({ kind: 'missing_tag', key })
    }
  }
  const withTags: TrackFacts = { ...known, tags, tagFormats: policy.tagFormats }
  for (const check of HEALTH_INTEGRITY_CHECKS) {
    const settings = policy.checks.integrity[check.id]
    if (!settings?.enabled || !check.applies(withTags)) continue
    // Info checks are shown but not scored: many good files fail them (such as
    // a FLAC MD5 left unset by the encoder), so they must not flag the album
    const scored = check.severity !== 'info'
    if (scored) mandatory.push(check.id)
    const detail = check.test(withTags, settings)
    // A decode error that is only tags the Tag formats setting keeps is not
    // damage: shown, as info, but not scored (decodeErrors.ts)
    const severity = check.id === 'decode' && decodeKeptTags(known.probes, policy.tagFormats) ? 'info' : check.severity
    if (detail) failing.push({ kind: check.id, key: check.id, detail, severity })
  }
  const { issues, ignored: skipped } = splitIgnored(failing, ignored)
  const missing = issues.filter(i => i.severity !== 'info').map(i => i.key)
  return { score: healthScore(mandatory.length, missing.length), mandatory, missing, issues, ignored: skipped }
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
export function storedTrackHealth(row: HealthRow, policy: HealthPolicy | TagSettings, ignored?: IgnoredIssues): TrackHealth {
  return trackHealth(JSON.parse(row.tags_json || '{}'), rowFacts(row), policy, ignored)
}

/** The 0-100 health score from stored tags (tags_json) and the track's facts. */
export function computeHealth(tagsJson: string, facts: boolean | null | TrackFacts, policy: HealthPolicy | TagSettings, ignored?: IgnoredIssues): number {
  return trackHealth(JSON.parse(tagsJson || '{}'), facts, policy, ignored).score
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

/** What album checks read of each track. */
export type AlbumTrack = { album?: string | null; album_gain?: string | null; path?: string; title?: string | null; tracknumber?: string | null; discnumber?: string | null; release_facts?: string | null } & Partial<DuplicateKeys>

const shortHash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16)

/**
 * The album checks over one album's tracks, split into the issues that count
 * and those ignored. Album checks need the album tag on every track: loose
 * tracks listed under "Unknown Album" are not one album.
 */
export function albumHealth(
  tracks: AlbumTrack[], policy: HealthPolicy | TagSettings, ignored?: IgnoredIssues, trackIgnores?: ReadonlyMap<string, IgnoredIssues>,
): { issues: HealthIssue[]; ignored: HealthIssue[] } {
  const p = asPolicy(policy)
  const failing: HealthIssue[] = []
  if (tracks.length === 0 || tracks.some(t => !t.album)) return { issues: [], ignored: [] }
  if (albumCheckOn(p, ALBUM_GAIN_DIFFERS)) {
    const gains = tracks.map(t => t.album_gain ?? null)
    const values = new Set(gains.filter(g => g !== null))
    if (values.size > 1 || (values.size === 1 && gains.includes(null))) {
      // The gains and how many tracks have none
      const facts = [...values].sort().join('|') + `|none:${gains.filter(g => g === null).length}`
      failing.push({ kind: 'album_gain_differs', key: ALBUM_GAIN_DIFFERS, fingerprint: shortHash(facts) })
    }
  }
  if (albumCheckOn(p, DUPLICATE_TRACKS) && tracks.every(t => t.path !== undefined)) {
    const keyed = tracks as Array<AlbumTrack & { path: string }>
    const sets = duplicateSets(keyed)
    const copies = sets.reduce((n, s) => n + s.paths.length, 0)
    if (sets.length) {
      // Each set by its title (else file name) and size: not by path, so a
      // move or rename keeps the ignore
      const byPath = new Map(keyed.map(t => [t.path, t]))
      const name = (p: string) => normalTitle(byPath.get(p)?.title ?? '') || withoutCopySuffix(p.split(/[\\/]/).pop()!.replace(/\.[^.]*$/, '')).toLowerCase()
      const facts = sets.map(s => `${s.paths.length}x${[...new Set(s.paths.map(name))].sort().join('+')}`).sort().join('|')
      failing.push({ kind: DUPLICATE_TRACKS, key: DUPLICATE_TRACKS, tracks: copies, detail: `${copies} tracks in ${sets.length} set${sets.length !== 1 ? 's' : ''} of copies`, fingerprint: shortHash(facts) })
    }
  }
  const kept: HealthIssue[] = []
  const wantMissing = albumCheckOn(p, MISSING_TRACKS)
  const wantSurplus = albumCheckOn(p, SURPLUS_TRACKS)
  if ((wantMissing || wantSurplus) && tracks.every(t => t.path !== undefined)) {
    const check = releaseCheck(tracks as Array<AlbumTrack & { path: string }>)
    if (wantMissing && check.missing) {
      failing.push({ kind: MISSING_TRACKS, key: MISSING_TRACKS, detail: check.missing.detail, fingerprint: check.missing.fingerprint })
    }
    if (wantSurplus && check.surplus.length) {
      // Ignored per file: a file kept stays kept until its facts change
      const isKept = (f: { path: string; fingerprint: string }) => trackIgnores?.get(f.path)?.get(SURPLUS_TRACKS) === f.fingerprint
      const issue = (files: typeof check.surplus): HealthIssue => ({
        kind: SURPLUS_TRACKS, key: SURPLUS_TRACKS, tracks: files.length,
        detail: check.mix ?? `${files.length} file${files.length !== 1 ? 's' : ''} beyond what the tags say the release has`,
        fingerprint: shortHash(files.map(f => f.fingerprint).sort().join('|')),
        files: files.map(({ path, detail, fingerprint }) => ({ path, detail, fingerprint })),
      })
      const counted = check.surplus.filter(f => !isKept(f))
      if (counted.length) failing.push(issue(counted))
      if (counted.length < check.surplus.length) kept.push(issue(check.surplus.filter(isKept)))
    }
  }
  const split = splitIgnored(failing, ignored)
  return { issues: split.issues, ignored: [...split.ignored, ...kept] }
}

/** The album issues that count (albumHealth). */
export function albumIssues(tracks: AlbumTrack[], policy: HealthPolicy | TagSettings, ignored?: IgnoredIssues, trackIgnores?: ReadonlyMap<string, IgnoredIssues>): HealthIssue[] {
  return albumHealth(tracks, policy, ignored, trackIgnores).issues
}

const isAlbumCheckKey = (key: string) => key === MISSING_TRACKS || key === SURPLUS_TRACKS

/** Album checks ignored per file (HealthIssue.files). */
export const PER_FILE_ALBUM_CHECKS: readonly string[] = [SURPLUS_TRACKS]

// --- Album checks in SQL -------------------------------------------------------
//
// The album rollups (Health summary, unhealthy albums, the Grid preset, the
// Library tree, the Dashboard) group tracks in SQL. The album checks run there
// as the aggregate gt_album_issues, which calls albumHealth: one definition.
// It reads the health context (policy and album ignores) by an id put in the
// SQL, and gives ',check,check,' for the checks that fail, or ''.

/** The track columns albumHealth reads, in the order the aggregate takes them. */
export const ALBUM_CHECK_COLUMNS = ['path', 'album', 'album_gain', 'dup_number_key', 'dup_name_key', 'dup_audio_key', 'title', 'tracknumber', 'discnumber', 'release_facts'] as const
export type AlbumCheckColumn = (typeof ALBUM_CHECK_COLUMNS)[number]

/** SQL for the columns albumHealth reads, and the album's identity (albumIdentity), where they differ from the tracks table's. */
export type AlbumSqlColumns = Partial<Record<AlbumCheckColumn | 'identity_artist' | 'identity_album', string>>

export interface HealthContext {
  /** Names this context in SQL. */
  id: string
  policy: HealthPolicy
  /** Album ignores by albumIdentity. */
  albumIgnores: ReadonlyMap<string, IgnoredIssues>
  /** Track ignores of the album checks ignored per file (PER_FILE_ALBUM_CHECKS), by path. */
  fileIgnores: ReadonlyMap<string, IgnoredIssues>
}

const contexts = new Map<string, HealthContext>()
const MAX_CONTEXTS = 32

/** A health context for album SQL: the policy and the album ignores. */
export function healthContext(
  policy: HealthPolicy, albumIgnores: ReadonlyMap<string, IgnoredIssues> = new Map(), fileIgnores: ReadonlyMap<string, IgnoredIssues> = new Map(),
): HealthContext {
  const flat = (m: ReadonlyMap<string, IgnoredIssues>) => [...m].map(([k, v]) => [k, [...v]])
  const id = shortHash(JSON.stringify([policy, flat(albumIgnores), flat(fileIgnores)]))
  const ctx = contexts.get(id) ?? { id, policy, albumIgnores, fileIgnores }
  // Most recent last; the oldest go
  contexts.delete(id)
  contexts.set(id, ctx)
  while (contexts.size > MAX_CONTEXTS) contexts.delete(contexts.keys().next().value!)
  return ctx
}

const sqlReady = new WeakSet<Database.Database>()

/** Adds gt_album_issues to a connection. Called before running album SQL. */
export function registerHealthSql(db: Database.Database): void {
  if (sqlReady.has(db)) return
  type State = { ctx: string | null; artist: string; album: string; rows: AlbumTrack[] }
  // Arguments: the context id, the album's identity, then ALBUM_CHECK_COLUMNS
  const step = (state: State, ctx: string, artist: string, album: string, ...values: unknown[]): State => {
    if (state.ctx === null) { state.ctx = ctx; state.artist = artist; state.album = album }
    const row: Record<string, unknown> = {}
    ALBUM_CHECK_COLUMNS.forEach((c, i) => { row[c] = values[i] ?? null })
    state.rows.push(row as AlbumTrack)
    return state
  }
  db.aggregate('gt_album_issues', {
    varargs: true,
    start: () => ({ ctx: null, artist: '', album: '', rows: [] }) as State,
    step: step as unknown as (state: State, next: State) => State,
    result: (state: State) => {
      const ctx = state.ctx === null ? undefined : contexts.get(state.ctx)
      if (!ctx) {
        if (state.ctx !== null) throw new Error('Health context expired; run the query again')
        return ''
      }
      const issues = albumIssues(state.rows, ctx.policy, ctx.albumIgnores.get(`${state.artist}\u0000${state.album}`), ctx.fileIgnores)
      return issues.length ? `,${issues.map(i => i.key).join(',')},` : ''
    },
  })
  sqlReady.add(db)
}

const enabledAlbumChecks = (policy: HealthPolicy) => ALBUM_CHECKS.filter(c => albumCheckOn(policy, c.id)).map(c => c.id)

function albumIssuesSql(ctx: HealthContext, cols: AlbumSqlColumns): string {
  const args = [`'${ctx.id}'`, cols.identity_artist ?? ALBUM_ARTIST_SQL, cols.identity_album ?? ALBUM_TITLE_SQL, ...ALBUM_CHECK_COLUMNS.map(c => cols[c] ?? c)]
  return `gt_album_issues(${args.join(', ')})`
}

/** For SQL over tracks grouped into albums: the SQL of each enabled album check, true when it fails and is not ignored. */
export function albumCheckSql(ctx: HealthContext, cols: AlbumSqlColumns = {}): Array<{ id: string; sql: string }> {
  return enabledAlbumChecks(ctx.policy).map(id => ({ id, sql: `(instr(${albumIssuesSql(ctx, cols)}, ',${id},') > 0)` }))
}

/** For SQL over tracks grouped into albums: true when an enabled album check fails and is not ignored. */
export function albumCheckFailsSql(ctx: HealthContext, cols: AlbumSqlColumns = {}): string {
  return enabledAlbumChecks(ctx.policy).length === 0 ? '0' : `(${albumIssuesSql(ctx, cols)} <> '')`
}

/**
 * For SQL over tracks grouped into albums: an album has issues when any
 * track with a score is below 100, or an album check fails. Tracks with no
 * score yet are left out of the first part. Ignored issues count as passing
 * (the stored scores leave them out).
 */
export function albumHasIssuesSql(ctx: HealthContext, cols: AlbumSqlColumns = {}): string {
  return `(MIN(health_score) < 100 OR ${albumCheckFailsSql(ctx, cols)})`
}

// --- Issue lists ---------------------------------------------------------------

export interface IssueCount {
  key: string
  kind: IssueKind
  /** Tracks that fail this check (for album checks: the tracks of the failing albums). */
  missing: number
  /** Tracks checked. */
  total: number
  /** Album checks: what is wrong (of the first album with it). */
  detail?: string
  /** 'info' when every hit is an info hit of a check that is otherwise scored (decode errors from kept tags). */
  severity?: Severity
}

export interface HealthIssues {
  /** Each check some track fails: how many fail it, out of how many checked. Most failing first. */
  issues: IssueCount[]
  /** The same for ignored issue instances. */
  ignored: IssueCount[]
  /** Tracks checked. 0 when nothing is checked. */
  total: number
}

/** How many of these tracks fail each check, album checks included. */
export function healthIssues(
  tracks: Array<HealthRow & { path?: string; title?: string | null; tracknumber?: string | null; discnumber?: string | null; albumartist?: string | null; artist?: string | null; album?: string | null; album_gain?: string | null; release_facts?: string | null } & Partial<DuplicateKeys>>,
  policyOrTags: HealthPolicy | TagSettings,
  ignores: HealthIgnores = NO_IGNORES,
): HealthIssues {
  const policy = asPolicy(policyOrTags)
  const counts = new Map<string, IssueCount>()
  const ignoredCounts = new Map<string, IssueCount>()
  let checked = false
  // Per map, the keys with a hit that is scored
  const scoredHits = new Map<Map<string, IssueCount>, Set<string>>([[counts, new Set()], [ignoredCounts, new Set()]])
  const count = (into: Map<string, IssueCount>) => (issue: HealthIssue, n: number) => {
    const c = into.get(issue.key) ?? { key: issue.key, kind: issue.kind, missing: 0, total: tracks.length }
    c.missing += n
    if (issue.severity !== 'info') scoredHits.get(into)!.add(issue.key)
    into.set(issue.key, c)
  }
  const add = count(counts)
  const addIgnored = count(ignoredCounts)
  // Mandatory keys first, in tagSettings order, so ties keep that order
  for (const key of mandatoryKeys(policy.tagSettings)) counts.set(key, { key, kind: isArtKey(key) ? 'missing_art' : 'missing_tag', missing: 0, total: tracks.length })
  for (const track of tracks) {
    const health = storedTrackHealth(track, policy, track.path === undefined ? undefined : ignores.tracks.get(track.path))
    if (health.mandatory.length) checked = true
    for (const issue of health.issues) add(issue, 1)
    for (const issue of health.ignored) addIgnored(issue, 1)
  }
  const albums = new Map<string, typeof tracks>()
  for (const t of tracks) albums.set(albumIdentity(t), [...(albums.get(albumIdentity(t)) ?? []), t])
  for (const [identity, albumTracks] of albums) {
    if (albumTracks.every(t => t.album) && Object.values(policy.checks.album).some(c => c.enabled)) checked = true
    const withGain = albumTracks.map(t => ({
      ...t,
      album_gain: t.album_gain !== undefined ? t.album_gain : albumGainOf(JSON.parse(t.tags_json || '{}')),
      release_facts: t.release_facts !== undefined ? t.release_facts : releaseFactsOf(t),
    }))
    const album = albumHealth(withGain, policy, ignores.albums.get(identity), ignores.tracks)
    for (const issue of album.issues) add(issue, issue.tracks ?? albumTracks.length)
    for (const issue of album.ignored) addIgnored(issue, issue.tracks ?? albumTracks.length)
    for (const issue of [...album.issues, ...album.ignored]) {
      const c = (album.issues.includes(issue) ? counts : ignoredCounts).get(issue.key)!
      if (issue.detail && c.detail === undefined && isAlbumCheckKey(issue.key)) c.detail = issue.detail
    }
  }
  if (!checked) return { issues: [], ignored: [], total: 0 }
  // A check scored elsewhere whose every hit here is info (decode errors from kept tags) says so
  for (const [m, scored] of scoredHits) {
    for (const c of m.values()) if (c.missing > 0 && !scored.has(c.key) && issueLabel(c).severity !== 'info') c.severity = 'info'
  }
  const sorted = (m: Map<string, IssueCount>) => [...m.values()].filter(c => c.missing > 0).sort((a, b) => b.missing - a.missing)
  return { issues: sorted(counts), ignored: sorted(ignoredCounts), total: tracks.length }
}

// How to fix each issue: healthFixes.ts

/** { label } for art (with the picture type to embed) and checks (and severity for integrity checks); {} for tags, which the UI names (their names can be changed). */
export function issueLabel(issue: { kind: IssueKind; key: string }): { label?: string; severity?: Severity; pictureType?: number } {
  if (issue.kind === 'missing_tag') return {}
  // The picture type to embed to fix missing art
  const art = ART_BY_KEY.get(issue.key)
  if (issue.kind === 'missing_art' && art) return { label: art.label, pictureType: art.pictureTypes[0] }
  const check = INTEGRITY_CHECKS.find(c => c.id === issue.key)
  return check ? { label: check.issueTitle, severity: check.severity } : { label: checkLabel(issue.key) }
}

/** A label for a check (tags use their own names; this gives the key back for them). */
export function checkLabel(key: string): string {
  return ART_BY_KEY.get(key)?.label
    ?? INTEGRITY_CHECKS.find(c => c.id === key)?.issueTitle
    ?? ALBUM_CHECKS.find(c => c.id === key)?.label
    ?? key
}

/** The checks the Settings page offers: art types, integrity and album checks with their parameters. */
export function healthCheckDefinitions() {
  const strip = ({ id, label, description, defaults, params }: CheckDefinition) => ({ id, label, description, defaults, params })
  return {
    art: ART_TYPES.map(({ key, label, pictureTypes, defaultPolicy }) => ({ key, label, pictureTypes, defaultPolicy })),
    integrity: INTEGRITY_CHECKS.map(c => ({ ...strip(c), stage: c.stage, probe: c.probe ?? null, severity: c.severity, cost: c.cost })),
    album: ALBUM_CHECKS.map(c => ({ ...strip(c), cost: c.cost })),
  }
}

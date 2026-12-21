// Missing and surplus tracks: two album checks (health.ts) from the tags
// alone, with no lookup. What a track says about its release is stored per
// track as release_facts (db.ts upsertTrack): its track and disc numbers and
// totals, its MusicBrainz release and release track IDs, and its year.
//
// - Releases: the files of one release ID. A folder holding files of more
//   than one release is a mix; its biggest release is the one the folder
//   agrees on, and the others' files are surplus. Two editions in folders of
//   their own are not a mix: each is checked on its own. Files with no
//   release ID go with the release their folder agrees on.
// - Missing: per disc, the total the release's files agree on (the most
//   common), and the numbers up to it that have no file; a disc the disc
//   total names with no file at all.
// - Surplus: a file of another release in a mixed folder; a number beyond the
//   total (unless every file on the disc is: numbered on from the disc
//   before, which is neither surplus nor missing); more files on a disc than its total (the extra ones share a
//   number); a release track ID that another file already has. Release
//   track IDs alone can't tell which tracks a release has: the tags don't
//   carry its track list.
// Surplus files are not assumed to be mistakes: the user may keep them.
import { createHash } from 'crypto'
import path from 'path'
import { toLogicalTags } from '../tagKeys.js'
import { normalTitle } from './duplicates.js'

export const MISSING_TRACKS = 'missing_tracks'
export const SURPLUS_TRACKS = 'surplus_tracks'

/** What a track says about its release. Short keys: stored for every track. */
export interface ReleaseFacts {
  /** MusicBrainz release ID. */
  r?: string
  /** MusicBrainz release track ID. */
  rt?: string
  d?: number
  dt?: number
  t?: number
  tt?: number
  /** The year of the release date. */
  y?: string
}

const firstString = (v: unknown): string | null => {
  const s = Array.isArray(v) ? v.find(x => typeof x === 'string' && x.trim() !== '') : v
  return typeof s === 'string' && s.trim() !== '' ? s.trim() : null
}
const numberPair = (v: unknown): [number | null, number | null] => {
  const text = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : null
  const m = text?.match(/^\s*(\d+)\s*(?:\/\s*(\d+))?/)
  return m ? [Number(m[1]), m[2] ? Number(m[2]) : null] : [null, null]
}
/** Numbers and totals past this are not taken as such: no release has that many tracks or discs. */
const MAX_NUMBER = 999
const positive = (n: number | null): number | undefined => n !== null && n > 0 && n <= MAX_NUMBER ? n : undefined

/** A track's release facts as stored (JSON), or null when its tags say nothing about its release. */
export function releaseFactsOf(row: { tags_json?: string | null; tracknumber?: string | number | null; discnumber?: string | number | null }): string | null {
  let tags: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(row.tags_json || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) tags = toLogicalTags(parsed as Record<string, unknown>)
  } catch { /* no tags */ }
  const [t, tSlash] = numberPair(row.tracknumber ?? firstString(tags.tracknumber))
  const [d, dSlash] = numberPair(row.discnumber ?? firstString(tags.discnumber))
  const facts: ReleaseFacts = {
    r: firstString(tags.musicbrainz_releaseid) ?? undefined,
    rt: firstString(tags.musicbrainz_releasetrackid) ?? undefined,
    d: positive(d),
    dt: positive(numberPair(firstString(tags.disctotal))[0] ?? dSlash),
    t: positive(t),
    tt: positive(numberPair(firstString(tags.tracktotal))[0] ?? tSlash),
    y: firstString(tags.date)?.match(/^\d{4}/)?.[0],
  }
  const set = Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined))
  return Object.keys(set).length ? JSON.stringify(set) : null
}

const parseFacts = (json: string | null | undefined): ReleaseFacts => {
  if (!json) return {}
  try { return JSON.parse(json) as ReleaseFacts } catch { return {} }
}

export type SurplusWhy = 'other_release' | 'beyond_total' | 'over_total' | 'same_release_track'

export interface SurplusFile {
  path: string
  why: SurplusWhy
  /** For the user: what makes it extra. */
  detail: string
  /** Its facts (not its path): an ignore of it holds while they stay. */
  fingerprint: string
}

export interface ReleaseCheck {
  surplus: SurplusFile[]
  missing: { detail: string; count: number; fingerprint: string } | null
  /** Each mixed folder, named: "9 files from the 2007 9-track release, 1 from the 2003 5-track release". */
  mix: string | null
}

export interface ReleaseTrack { path: string; title?: string | null; release_facts?: string | null }

type Track = { path: string; title: string; f: ReleaseFacts }

/** The most common value, ties to the first seen. */
function mode<T>(values: T[]): T | undefined {
  const counts = new Map<T, number>()
  let best: T | undefined
  for (const v of values) {
    const n = (counts.get(v) ?? 0) + 1
    counts.set(v, n)
    if (best === undefined || n > counts.get(best)!) best = v
  }
  return best
}

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16)
const disc = (t: Track) => t.f.d ?? 1
/** Shortest file name first: the plain name over " live", " (1)" and the like. */
const plainFirst = (a: Track, b: Track) => path.basename(a.path).length - path.basename(b.path).length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`

/** Per disc, the total its files agree on. */
function discTotals(tracks: Track[]): Map<number, number | undefined> {
  const out = new Map<number, number | undefined>()
  for (const d of [...new Set(tracks.map(disc))].sort((a, b) => a - b)) {
    out.set(d, mode(tracks.filter(t => disc(t) === d && t.f.tt).map(t => t.f.tt!)))
  }
  return out
}

/** A release's year and number of tracks, from what its files say. */
function releaseSize(tracks: Track[]): { year?: string; size?: number } {
  const year = mode(tracks.flatMap(t => t.f.y ?? []))
  const totals = [...discTotals(tracks).values()]
  const size = totals.every(n => n !== undefined) ? totals.reduce((a, b) => a! + b!, 0) : undefined
  return { year, size }
}

/** "the 2007 9-track release", from what its files say. */
function releaseName(tracks: Track[]): string {
  const { year, size } = releaseSize(tracks)
  const words = [year, size ? `${size}-track` : null].filter(Boolean)
  return words.length ? `the ${words.join(' ')} release` : `release ${tracks[0].f.r?.slice(0, 8) ?? 'with no ID'}`
}

const parseTracks = (rows: ReleaseTrack[]): Track[] => rows.map(r => ({ path: r.path, title: r.title ?? '', f: parseFacts(r.release_facts) }))
const byRelease = (list: Track[]) => {
  const m = new Map<string, Track[]>()
  for (const t of list) if (t.f.r) m.set(t.f.r, [...(m.get(t.f.r) ?? []), t])
  return m
}
const byFolder = (list: Track[]) => {
  const m = new Map<string, Track[]>()
  for (const t of list) m.set(path.dirname(t.path), [...(m.get(path.dirname(t.path)) ?? []), t])
  return m
}
/** A folder's releases, the one it agrees on (the most files) first. */
const folderReleaseList = (list: Track[]) => [...byRelease(list)].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))

/** A release's name, year and number of tracks, from these files of it. */
export function describeRelease(rows: ReleaseTrack[]): { name: string; year?: string; size?: number } {
  const tracks = parseTracks(rows)
  return { name: releaseName(tracks), ...releaseSize(tracks) }
}

/** The release ID each track's tags give, if any. */
export const releaseIdOf = (row: ReleaseTrack): string | undefined => parseFacts(row.release_facts).r

export interface FolderRelease {
  id: string
  /** Its files in this folder. */
  paths: string[]
  /** "the 2007 9-track release" */
  name: string
  year?: string
  /** Its number of tracks, when every disc's total is known. */
  size?: number
}

/**
 * The folders holding files of more than one release (a mix): each release's
 * files, the one the folder agrees on first, and the files with no release
 * ID. Names, years and sizes come from all the release's files in rows.
 */
export function mixedFolders(rows: ReleaseTrack[]): Array<{ folder: string; releases: FolderRelease[]; noRelease: string[] }> {
  const tracks = parseTracks(rows)
  const all = byRelease(tracks)
  const out = []
  for (const [folder, list] of byFolder(tracks)) {
    const releases = folderReleaseList(list)
    if (releases.length < 2) continue
    out.push({
      folder,
      releases: releases.map(([id, files]) => ({ id, paths: files.map(t => t.path), name: releaseName(all.get(id)!), ...releaseSize(all.get(id)!) })),
      noRelease: list.filter(t => !t.f.r).map(t => t.path),
    })
  }
  return out.sort((a, b) => (a.folder < b.folder ? -1 : 1))
}

export function releaseCheck(rows: ReleaseTrack[]): ReleaseCheck {
  const tracks = parseTracks(rows)
  const surplus = new Map<string, SurplusFile>()
  const add = (t: Track, why: SurplusWhy, detail: string) => {
    if (surplus.has(t.path)) return
    surplus.set(t.path, { path: t.path, why, detail, fingerprint: hash([why, t.f.r ?? '', `${disc(t)}/${t.f.t ?? ''}`, normalTitle(t.title)].join('|')) })
  }
  const allByRelease = byRelease(tracks)

  // Folders: the release each agrees on; the other releases' files are surplus
  const groups = new Map<string, Track[]>()
  const mixes: string[] = []
  for (const [folder, list] of byFolder(tracks)) {
    const releases = folderReleaseList(list)
    const agreed = releases[0]?.[0]
    const key = agreed ?? `folder:${folder}`
    groups.set(key, [...(groups.get(key) ?? []), ...list.filter(t => !t.f.r || t.f.r === agreed)])
    if (releases.length < 2) continue
    const name = (id: string) => releaseName(allByRelease.get(id)!)
    mixes.push(releases.map(([id, files], i) => `${i === 0 ? plural(files.length, 'file') : files.length} from ${name(id)}`).join(', '))
    for (const [id, files] of releases.slice(1)) {
      for (const t of files) add(t, 'other_release', `From ${name(id)}; the other ${plural(releases[0][1].length, 'file')} here are from ${name(agreed!)}`)
    }
  }

  // Each release on its own: totals, numbers and release track IDs
  const missingParts: string[] = []
  const missingKeys: string[] = []
  let missingCount = 0
  for (const [key, list] of groups) {
    const totals = discTotals(list)
    const parts: string[] = []
    let count = 0
    let of = 0
    const multi = totals.size > 1 || list.some(t => (t.f.dt ?? 1) > 1)
    for (const [d, total] of totals) {
      if (!total) continue
      const onDisc = list.filter(t => disc(t) === d).sort(plainFirst)
      // Every number past the total: numbered on from the disc before
      // (11/10, 12/10...). A numbering style: neither surplus nor missing.
      if (onDisc.every(t => t.f.t !== undefined && t.f.t > total)) continue
      of += total
      const seen = new Set<number>()
      for (const t of onDisc) {
        if (t.f.t === undefined) continue
        if (t.f.t > total) add(t, 'beyond_total', `Track ${t.f.t} on a disc of ${total}`)
        else if (seen.has(t.f.t) && onDisc.length > total) add(t, 'over_total', `${plural(onDisc.length, 'file')} for ${total} tracks${multi ? ` on disc ${d}` : ''}; another file is also track ${t.f.t}`)
        seen.add(t.f.t)
      }
      const gaps = Array.from({ length: total }, (_, i) => i + 1).filter(n => !seen.has(n))
      if (gaps.length) parts.push(`${multi ? `disc ${d} ` : ''}${gaps.length === 1 ? 'track' : 'tracks'} ${gaps.join(', ')}`)
      count += gaps.length
    }
    const discTotal = mode(list.flatMap(t => t.f.dt ?? []))
    const absent = discTotal ? Array.from({ length: discTotal }, (_, i) => i + 1).filter(d => !totals.has(d)) : []
    const seenTrack = new Set<string>()
    for (const t of [...list].sort(plainFirst)) {
      if (!t.f.rt) continue
      if (seenTrack.has(t.f.rt)) add(t, 'same_release_track', 'Another file has the same MusicBrainz release track ID')
      seenTrack.add(t.f.rt)
    }
    if (!count && !absent.length) continue
    let text = count ? `Missing ${count} of ${of}${absent.length ? ' on the discs present' : ''}: ${parts.join('; ')}` : ''
    if (absent.length) text += `${text ? '. ' : ''}${absent.length === 1 ? `Disc ${absent[0]} has` : `Discs ${absent.join(', ')} have`} no files`
    missingParts.push(groups.size > 1 && !key.startsWith('folder:') ? `${releaseName(list)}: ${text}` : text)
    missingKeys.push(`${key}:${text}`)
    missingCount += count
  }

  return {
    surplus: [...surplus.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
    missing: missingParts.length ? { detail: missingParts.join('; '), count: missingCount, fingerprint: hash(missingKeys.sort().join('|')) } : null,
    mix: mixes.length ? mixes.join('; ') : null,
  }
}

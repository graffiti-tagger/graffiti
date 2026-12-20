// The duplicates fix: the copies of each track side by side, and removing
// the copies the user did not keep. Removing is always the user's choice,
// confirmed on a list of the files; nothing here runs on its own.
// Requests to remove copies run one at a time. Each removal is checked
// against the index and the disk just before it happens: the file is still
// a copy in a set, and every copy kept in that set is on disk as indexed
// (same size and mtime). Otherwise nothing is removed for it.
// - move (the default): to the holding folder (config.duplicatesFolder,
//   inside the library), under the same relative path. A name already taken
//   there gets " (2)", " (3)"...: a file in the holding folder is never
//   replaced. Moves go through moveFile, under the file's path lock.
// - delete: the file is removed, under its path lock.
// Either way the track leaves the index. Album health is worked out from the
// index (duplicates.ts keys), so it follows at once.
import fs from 'fs/promises'
import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { removeTracksByPaths, type TrackRow } from '../db.js'
import { moveFile } from '../fileMove.js'
import { withPathLock } from '../pathLock.js'
import { toLogicalTags } from '../tagKeys.js'
import { getAudioInfo, type AudioInfo } from './audio-info.js'
import { ALBUM_ARTIST_SQL, ALBUM_TITLE_SQL, albumIdentity, issueLabel, rowFacts, storedTrackHealth, type HealthPolicy } from './health.js'
import { duplicateSets, hasCopySuffix, type DuplicateReason } from './duplicates.js'
import { ensureSafeDirectory } from './organizeLibrary.js'

// Too long to compare on screen; the audio key already covers the fingerprint
const HIDDEN_TAGS = new Set(['acoustid_fingerprint'])
const LOSSLESS = new Set(['flac', 'wav', 'aiff', 'alac', 'ape', 'wv'])

export interface DuplicateCopy {
  path: string
  /** The path under the library, as shown. */
  relativePath: string
  format: string
  size: number | null
  duration: string | null
  /** From ffprobe; null when it could not read the file. */
  audio: Pick<AudioInfo, 'codec' | 'sampleRate' | 'bitDepth' | 'channels' | 'bitrate'> | null
  healthScore: number | null
  /** Integrity hits: label and what is wrong. */
  integrity: Array<{ key: string; label?: string; detail: string; severity?: string }>
  /** Embedded picture types; null when not read. */
  pictureTypes: number[] | null
  /** The file name ends in a copy suffix (" (1)", " - Copy"). */
  copySuffix: boolean
  /** The tags that differ between the copies of its set (logical keys). */
  tags: Record<string, unknown>
}

export interface DuplicateSetDetails {
  reasons: DuplicateReason[]
  /** The copies are in more than one folder: possibly different editions. No copy is suggested. */
  possible: boolean
  copies: DuplicateCopy[]
  /** The tags whose values differ between the copies. */
  tagDiffs: string[]
  /** The copy that looks best (no copy suffix, lossless, higher bitrate, fewer hits). Only a suggestion; null for a possible set. */
  suggested: string | null
}

/** Every track of the albums of these tracks (albums as Health groups them). */
function albumRows(db: Database.Database, paths: string[]): TrackRow[][] {
  const seeds = db.prepare('SELECT * FROM tracks WHERE path IN (SELECT value FROM json_each(?))').all(JSON.stringify(paths)) as TrackRow[]
  const albums = new Map<string, TrackRow>()
  for (const row of seeds) albums.set(albumIdentity(row), row)
  const of = db.prepare(`SELECT * FROM tracks WHERE ${ALBUM_ARTIST_SQL} = ? AND ${ALBUM_TITLE_SQL} = ? ORDER BY path`)
  return [...albums.values()].map(row => of.all(row.albumartist ?? row.artist ?? 'Unknown Artist', row.album ?? 'Unknown Album') as TrackRow[])
}

/** The sets of copies among the albums of these tracks, as rows. */
export function duplicateRowSets(db: Database.Database, paths: string[]): Array<{ reasons: DuplicateReason[]; possible: boolean; rows: TrackRow[] }> {
  return albumRows(db, paths).flatMap(rows => {
    const byPath = new Map(rows.map(r => [r.path, r]))
    return duplicateSets(rows).map(s => ({ reasons: s.reasons, possible: s.possible, rows: s.paths.map(p => byPath.get(p)!) }))
  })
}

const valueText = (v: unknown) => Array.isArray(v) ? v.join('; ') : v == null ? '' : String(v)

// Higher is better: no copy suffix, lossless, bitrate, fewer integrity hits
function rank(c: DuplicateCopy): number[] {
  return [c.copySuffix ? 0 : 1, LOSSLESS.has(c.format.toLowerCase()) ? 1 : 0, c.audio?.bitrate ?? 0, -c.integrity.length, c.healthScore ?? 0]
}
const better = (a: DuplicateCopy, b: DuplicateCopy) => {
  const [ra, rb] = [rank(a), rank(b)]
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] > rb[i]
  return false
}

/** The copies of each duplicated track in the albums of these tracks, side by side. */
export async function duplicateDetails(db: Database.Database, paths: string[], config: Pick<Config, 'libraryPath' | 'bins'>, policy: HealthPolicy): Promise<DuplicateSetDetails[]> {
  const out: DuplicateSetDetails[] = []
  for (const set of duplicateRowSets(db, paths)) {
    const tagsOf = set.rows.map(r => {
      try { return toLogicalTags(JSON.parse(r.tags_json || '{}')) } catch { return {} }
    })
    const keys = [...new Set(tagsOf.flatMap(t => Object.keys(t)))].filter(k => !HIDDEN_TAGS.has(k)).sort()
    const tagDiffs = keys.filter(k => new Set(tagsOf.map(t => valueText(t[k]))).size > 1)
    const copies: DuplicateCopy[] = []
    for (const [i, row] of set.rows.entries()) {
      let audio: DuplicateCopy['audio'] = null
      try {
        const { info } = await getAudioInfo(row.path, config.bins.ffprobe)
        audio = { codec: info.codec, sampleRate: info.sampleRate, bitDepth: info.bitDepth, channels: info.channels, bitrate: info.bitrate }
      } catch { /* shown as unknown */ }
      const health = storedTrackHealth(row, policy)
      copies.push({
        path: row.path,
        relativePath: path.relative(config.libraryPath, row.path),
        format: row.format,
        size: row.file_size ?? null,
        duration: row.duration ?? null,
        audio,
        healthScore: row.health_score ?? null,
        integrity: health.issues.filter(x => x.detail !== undefined).map(x => ({ key: x.key, label: issueLabel(x).label, detail: x.detail!, severity: x.severity })),
        pictureTypes: rowFacts(row).pictureTypes,
        copySuffix: hasCopySuffix(row.path),
        tags: Object.fromEntries(tagDiffs.map(k => [k, tagsOf[i][k] ?? null])),
      })
    }
    const suggested = set.possible ? null : copies.reduce((best, c) => better(c, best) ? c : best).path
    out.push({ reasons: set.reasons, possible: set.possible, copies, tagDiffs, suggested })
  }
  return out
}

export type ResolveAction = 'move' | 'delete'

export interface ResolveResult {
  moved: Array<{ path: string; to: string }>
  deleted: string[]
  errors: Array<{ path: string; error: string }>
}

/** Thrown when a request to remove copies is not safe to carry out (400). */
export class ResolveRefused extends Error {}

const isWithin = (root: string, p: string) => {
  const rel = path.relative(root, p)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** The holding folder of a config, as an absolute path. */
export const holdingFolder = (config: Pick<Config, 'libraryPath' | 'duplicatesFolder'>) =>
  path.join(path.resolve(config.libraryPath), config.duplicatesFolder || '.graffiti-duplicates')

/** `name (n).ext` for n = 2, 3...: the next name to try when one is taken. */
function numbered(p: string, n: number): string {
  const ext = path.extname(p)
  return path.join(path.dirname(p), `${path.basename(p, ext)} (${n})${ext}`)
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false)

/** Moves a file to the holding folder; a taken name gets a number, nothing is replaced. */
async function moveToHolding(file: string, root: string, holding: string, db: Database.Database): Promise<string> {
  const wanted = path.join(holding, path.relative(root, file))
  await ensureSafeDirectory(root, path.dirname(wanted))
  for (let n = 1; n <= 1000; n++) {
    const destination = n === 1 ? wanted : numbered(wanted, n)
    if (await exists(destination)) continue
    try {
      const { sourceNotRemoved } = await moveFile(file, destination, {
        beforeRemovingSource: () => { removeTracksByPaths(db, [file]) },
      })
      if (sourceNotRemoved) throw new Error(`Copied to ${destination}, but the original could not be removed: ${sourceNotRemoved}`)
      return destination
    } catch (err) {
      // Taken meanwhile: moveFile never replaces it, try the next name
      if ((err as Error).message.startsWith('A file already exists at')) continue
      throw err
    }
  }
  throw new Error('No free name in the holding folder')
}

/** Why a file is not on disk as the index has it (size and mtime), or null. */
async function changedOnDisk(row: TrackRow): Promise<string | null> {
  let st
  try { st = await fs.lstat(row.path) } catch { return `${path.basename(row.path)} is no longer on disk` }
  if (!st.isFile()) return `${path.basename(row.path)} is not a file`
  if (st.size !== row.file_size || Math.floor(st.mtimeMs / 1000) !== row.file_mtime) {
    return `${path.basename(row.path)} changed since it was scanned: rescan the library first`
  }
  return null
}

/**
 * Why `file` must not be removed now, or null. Checked against the index and
 * the disk as they are now: the file is a copy in a set, the set keeps a
 * copy listed in `keep`, and every copy kept is on disk as indexed; the file
 * itself too, so what the user compared is what goes.
 */
async function removalProblem(db: Database.Database, file: string, keep: Set<string>): Promise<string | null> {
  const set = duplicateRowSets(db, [file]).find(s => s.rows.some(r => r.path === file))
  if (!set) return `Not a duplicate in the index: ${file}`
  const kept = set.rows.filter(r => keep.has(r.path))
  if (!kept.length) return `Pick a copy to keep for ${path.basename(file)}`
  for (const row of [...kept, set.rows.find(r => r.path === file)!]) {
    const problem = await changedOnDisk(row)
    if (problem) return problem
  }
  return null
}

// Resolves run one at a time, so two requests can't each keep the copy the
// other removes
let queue: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn)
  queue = run.catch(() => {})
  return run
}

/**
 * Removes the copies in `remove`. Every file to remove must be a copy in a
 * set of duplicates (worked out again here, from the index), each set must
 * keep at least one copy listed in `keep`, and the kept copies must be on
 * disk as indexed: the last copy of a track is never removed. Any problem
 * before the start refuses the whole request; one found later (the disk
 * changed meanwhile) leaves that file in place.
 */
export function resolveDuplicates(
  db: Database.Database,
  config: Pick<Config, 'libraryPath' | 'duplicatesFolder'>,
  request: { keep: string[]; remove: string[]; action: ResolveAction },
): Promise<ResolveResult> {
  return oneAtATime(() => resolveNow(db, config, request))
}

async function resolveNow(
  db: Database.Database,
  config: Pick<Config, 'libraryPath' | 'duplicatesFolder'>,
  request: { keep: string[]; remove: string[]; action: ResolveAction },
): Promise<ResolveResult> {
  const remove = [...new Set(request.remove)]
  const keep = new Set(request.keep)
  if (remove.some(p => keep.has(p))) throw new ResolveRefused('A file cannot be both kept and removed')
  for (const p of remove) {
    const problem = await removalProblem(db, p, keep)
    if (problem) throw new ResolveRefused(problem)
  }
  const root = path.resolve(config.libraryPath)
  const holding = holdingFolder(config)
  if (!isWithin(root, holding)) throw new ResolveRefused('The holding folder must be inside the library')
  const result: ResolveResult = { moved: [], deleted: [], errors: [] }
  for (const file of remove) {
    try {
      if (!isWithin(root, path.resolve(file))) throw new Error('Only files in the library can be removed')
      // Again, just before: an earlier removal or the disk may have changed things
      const problem = await removalProblem(db, file, keep)
      if (problem) throw new Error(problem)
      if (request.action === 'delete') {
        await withPathLock(file, () => fs.unlink(file).catch(err => {
          // Already gone: it leaves the index all the same
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }))
        removeTracksByPaths(db, [file])
        result.deleted.push(file)
      } else {
        result.moved.push({ path: file, to: await moveToHolding(file, root, holding, db) })
      }
    } catch (err) {
      result.errors.push({ path: file, error: (err as Error).message })
    }
  }
  return result
}

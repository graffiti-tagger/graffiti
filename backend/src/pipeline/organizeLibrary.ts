import fs from 'fs/promises'
import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getAllTracks, getDb, getTrackByPath, moveTrackSideRows } from '../db.js'
import { libraryDestination } from './promote.js'
import { moveFile, MoveRollbackError, MOVE_WORK_MARK } from '../fileMove.js'
import { currentSignal, uncancellable } from '../cancel.js'
import { isSupportedAudio, isUnsupportedAudio } from '../audioFormats.js'
import { duplicateNameKey } from './duplicates.js'

export interface PathReview {
  path: string
  destination?: string
  error?: string
}

/** What happened to the other files of a folder that audio was moved out of. */
export interface FolderReport {
  folder: string
  /** The folder the sidecar files were moved to: where all of this folder's audio went. */
  destination?: string
  /** Names of the sidecar files moved. */
  moved: string[]
  /** Sidecar files left in the folder, and why. */
  left: Array<{ name: string; reason: string }>
  /** Whether the folder was empty afterwards and removed. */
  removed: boolean
}

export interface OrganizeResult {
  results: PathReview[]
  folders: FolderReport[]
}

function isWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Where the path template puts a file in the library, from its stored tags. */
export function destinationFor(file: string, tagsJson: string, config: Config): string {
  const root = path.resolve(config.libraryPath)
  if (!isWithin(root, path.resolve(file))) throw new Error('File is outside the configured library')
  const tags: unknown = JSON.parse(tagsJson)
  if (!tags || typeof tags !== 'object' || Array.isArray(tags) ||
      Object.values(tags).some(value => typeof value !== 'string' &&
        (!Array.isArray(value) || !value.every(item => typeof item === 'string')))) throw new Error('Invalid stored tags')
  const destination = path.resolve(libraryDestination(file, tags as Record<string, string | string[]>, config))
  if (!isWithin(root, destination)) throw new Error('Destination is outside the configured library')
  return destination
}

export function reviewLibraryPath(row: { path: string; tags_json: string }, config: Config): PathReview | null {
  if (!config.libraryPath) throw new Error('libraryPath not configured')
  try {
    const destination = destinationFor(row.path, row.tags_json, config)
    return path.resolve(row.path) === destination ? null : { path: row.path, destination }
  } catch (error) {
    return { path: row.path, error: (error as Error).message }
  }
}

export function reviewLibraryPaths(config: Config): PathReview[] {
  if (!config.libraryPath) throw new Error('libraryPath not configured')
  return getAllTracks(getDb()).flatMap(row => {
    const review = reviewLibraryPath(row, config)
    return review ? [review] : []
  })
}

export async function ensureSafeDirectory(root: string, dir: string): Promise<void> {
  let current = root
  for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try { await fs.mkdir(current) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = await fs.lstat(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Destination contains a symlink or non-directory')
  }
}

/**
 * Moves reviewed tracks. Then, for each folder tracks were moved out of: when
 * every audio file in it went to the same new folder, its other files (cover
 * art, .cue, .log, .m3u...) follow, never overwriting a file there. Folders
 * left empty are removed, up to but never including the library root.
 * Pass all of a folder's moves in one call: a folder whose audio is moved
 * over several calls keeps its sidecar files.
 */
export async function organizeLibrary(
  moves: Array<{ path: string; destination: string }>, config: Config, db: Database.Database = getDb(),
  onProgress?: (done: number) => void,
): Promise<OrganizeResult> {
  if (!config.libraryPath) throw new Error('libraryPath not configured')
  const root = path.resolve(config.libraryPath)
  const results: PathReview[] = []
  let done = 0
  for (const move of moves) {
    // A cancel stops between files; the folders of files moved so far are still tidied
    if (currentSignal()?.aborted) break
    if (done) onProgress?.(done)
    done++
    const file = move.path
    try {
      const row = getTrackByPath(db, file)
      if (!row) throw new Error('Track is no longer in the library')
      const destination = destinationFor(file, row.tags_json, config)
      if (destination !== move.destination) throw new Error('Destination changed since review; refresh the list')
      if (path.resolve(file) === destination) continue
      await moveIndexedTrack(db, root, file, destination)
      results.push({ path: file, destination })
    } catch (error) {
      results.push({ path: file, error: (error as Error).message })
    }
  }
  onProgress?.(done)
  return { results, folders: await uncancellable(() => tidySourceFolders(root, results)) }
}

/**
 * Moves an indexed track within the library, never over a file. The index
 * row (and the rows that follow a track) moves before the source goes; if
 * it can't, the move is undone.
 */
export async function moveIndexedTrack(db: Database.Database, root: string, file: string, destination: string): Promise<void> {
  const realRoot = await fs.realpath(root)
  const realSource = await fs.realpath(file)
  if (!isWithin(realRoot, realSource) || !(await fs.lstat(file)).isFile()) throw new Error('Source is not a regular file inside the library')
  await ensureSafeDirectory(root, path.dirname(destination))
  try {
    const { sourceNotRemoved } = await moveFile(file, destination, {
      beforeRemovingSource: () => db.transaction(() => {
        const updated = db.prepare('UPDATE tracks SET path = ?, dup_name_key = ? WHERE path = ?').run(destination, duplicateNameKey(destination), file)
        if (updated.changes !== 1) throw new Error('Track changed during move')
        moveTrackSideRows(db, file, destination)
      })(),
    })
    if (sourceNotRemoved) throw new Error(`Moved in database, but source could not be removed: ${sourceNotRemoved}`)
  } catch (error) {
    if (error instanceof MoveRollbackError) {
      throw new Error(`Database update failed: ${error.error.message}; could not remove destination: ${error.cleanupError.message}`)
    }
    throw error
  }
}

export const isAudio = (name: string) => isSupportedAudio(name) || isUnsupportedAudio(name)
// Work files of a tag write (workFile.ts) or a move (fileMove.ts), in use or
// left by a crash: not an album's files
export const isWorkFile = (name: string) => name.startsWith('.') && (name.includes('.gt-work-') || name.includes(MOVE_WORK_MARK))

async function tidySourceFolders(root: string, results: PathReview[]): Promise<FolderReport[]> {
  // Source folder -> the folders its moved audio went to
  const destinations = new Map<string, Set<string>>()
  for (const r of results) {
    if (!r.destination) continue
    const folder = path.dirname(path.resolve(r.path))
    if (!destinations.has(folder)) destinations.set(folder, new Set())
    destinations.get(folder)!.add(path.dirname(r.destination))
  }
  const reports: FolderReport[] = []
  for (const [folder, targets] of destinations) {
    // Files at the library root aren't an album's sidecars; a rename within
    // the folder leaves them where they are
    if (!isWithin(root, folder) || (targets.size === 1 && targets.has(folder))) continue
    const report: FolderReport = { folder, moved: [], left: [], removed: false }
    let entries: import('fs').Dirent[]
    try { entries = await fs.readdir(folder, { withFileTypes: true }) } catch { continue }
    const sidecars = entries.filter(e => e.isFile() && !isAudio(e.name) && !isWorkFile(e.name)).map(e => e.name).sort()
    const audioLeft = entries.some(e => e.isFile() && isAudio(e.name))
    const leaveAll = (reason: string) => { report.left = sidecars.map(name => ({ name, reason })) }
    if (audioLeft) leaveAll('Some audio files stay in this folder')
    else if (targets.size > 1) leaveAll(`This folder's audio was split across ${targets.size} folders: ${[...targets].join(', ')}`)
    else {
      report.destination = [...targets][0]
      for (const name of sidecars) {
        try {
          const { sourceNotRemoved } = await moveFile(path.join(folder, name), path.join(report.destination, name))
          report.moved.push(name)
          if (sourceNotRemoved) report.left.push({ name, reason: `Copied, but the original could not be removed: ${sourceNotRemoved}` })
        } catch (error) {
          report.left.push({ name, reason: (error as Error).message })
        }
      }
    }
    // Remove the folder, and parents it was the last thing in, while empty
    for (let d = folder; isWithin(root, d); d = path.dirname(d)) {
      try { await fs.rmdir(d) } catch { break }
      if (d === folder) report.removed = true
    }
    if (report.moved.length || report.left.length || report.removed) reports.push(report)
  }
  return reports
}

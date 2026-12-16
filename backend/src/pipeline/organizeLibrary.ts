import fs from 'fs/promises'
import { constants } from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getAllTracks, getDb, getTrackByPath } from '../db.js'
import { libraryDestination } from './promote.js'

export interface PathReview {
  path: string
  destination?: string
  error?: string
}

function isWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function destinationFor(file: string, tagsJson: string, config: Config): string {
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

async function ensureSafeDirectory(root: string, dir: string): Promise<void> {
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

export async function organizeLibrary(moves: Array<{ path: string; destination: string }>, config: Config, db: Database.Database = getDb()): Promise<PathReview[]> {
  if (!config.libraryPath) throw new Error('libraryPath not configured')
  const root = path.resolve(config.libraryPath)
  const results: PathReview[] = []
  for (const move of moves) {
    const file = move.path
    try {
      const row = getTrackByPath(db, file)
      if (!row) throw new Error('Track is no longer in the library')
      const destination = destinationFor(file, row.tags_json, config)
      if (destination !== move.destination) throw new Error('Destination changed since review; refresh the list')
      if (path.resolve(file) === destination) continue
      const realRoot = await fs.realpath(root)
      const realSource = await fs.realpath(file)
      if (!isWithin(realRoot, realSource) || !(await fs.lstat(file)).isFile()) throw new Error('Source is not a regular file inside the library')
      await ensureSafeDirectory(root, path.dirname(destination))
      const hardLinkUnsupportedCodes = new Set(['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOSYS'])
      
      try {
        await fs.link(file, destination)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!code || !hardLinkUnsupportedCodes.has(code)) throw error
        await fs.copyFile(file, destination, constants.COPYFILE_EXCL)
      }
      try {
        db.transaction(() => {
          const updated = db.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(destination, file)
          if (updated.changes !== 1) throw new Error('Track changed during move')
          db.prepare('UPDATE track_tag_prefs SET path = ? WHERE path = ?').run(destination, file)
          db.prepare('UPDATE acoustid_submission_queue SET path = ? WHERE path = ?').run(destination, file)
        })()
      } catch (error) {
        try { await fs.unlink(destination) } catch (cleanup) {
          throw new Error(`Database update failed: ${(error as Error).message}; could not remove destination: ${(cleanup as Error).message}`)
        }
        throw error
      }
      try {
        await fs.unlink(file)
      } catch (error) {
        throw new Error(`Moved in database, but source could not be removed: ${(error as Error).message}`)
      }
      results.push({ path: file, destination })
    } catch (error) {
      results.push({ path: file, error: (error as Error).message })
    }
  }
  return results
}

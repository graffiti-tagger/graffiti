import fs from 'fs/promises'
import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from './config.js'
import { removeTracksByPaths } from './db.js'
import { assertWithinRoots, configRoots, PathAccessError } from './pathGuard.js'

/**
 * Delete files inside the configured library, inbox or backup folders,
 * drop them from the database and remove folders left empty.
 */
export async function deleteLibraryFiles(
  filePaths: string[],
  config: Pick<Config, 'libraryPath' | 'inboxPath' | 'backupPath'>,
  db: Database.Database,
): Promise<{ deleted: string[]; errors: Array<{ path: string; error: string; refused?: boolean }> }> {
  const deleted: string[] = []
  const alreadyGone: string[] = []
  const errors: Array<{ path: string; error: string; refused?: boolean }> = []
  const roots = configRoots(config)

  for (const filePath of filePaths) {
    try {
      await assertWithinRoots(filePath, roots)
    } catch (err) {
      if (!(err instanceof PathAccessError)) throw err
      errors.push({ path: filePath, error: err.message, refused: true })
      continue
    }
    try {
      await fs.unlink(filePath)
      deleted.push(filePath)
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') alreadyGone.push(filePath)
      errors.push({ path: filePath, error: (err as Error).message })
    }
  }

  // Drop only files that are gone from disk. A file that failed to delete, or
  // was refused because it is outside the configured folders, stays indexed.
  removeTracksByPaths(db, [...deleted, ...alreadyGone])

  // Best-effort: remove empty directories left behind
  const dirs = [...new Set(deleted.map(p => path.dirname(p)))]
  for (const dir of dirs) {
    try {
      const remaining = await fs.readdir(dir)
      if (remaining.length === 0) await fs.rmdir(dir)
    } catch { /* ignore */ }
  }

  return { deleted, errors }
}

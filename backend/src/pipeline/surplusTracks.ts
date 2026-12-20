import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getTrackByPath, healthAlbumRows } from '../db.js'
import { albumHealth, SURPLUS_TRACKS, type HealthPolicy } from './health.js'
import { changedOnDisk, holdingFolder, isWithin, moveToHolding, oneAtATime, ResolveRefused } from './resolveDuplicates.js'

// "Move out" for surplus tracks: the files go to the duplicates holding
// folder under the same path, as duplicates do (resolveDuplicates.ts), and
// leave the index. Only files the surplus check names now, on disk as
// indexed, inside the library; never replacing a file. Runs one at a time
// with duplicate removals.

/** The surplus files among these tracks, as the check names them now. */
function surplusNow(db: Database.Database, paths: string[], policy: HealthPolicy): Set<string> {
  const out = new Set<string>()
  for (const rows of healthAlbumRows(db, paths)) {
    for (const f of albumHealth(rows, policy).issues.find(i => i.key === SURPLUS_TRACKS)?.files ?? []) out.add(f.path)
  }
  return out
}

async function problemWith(db: Database.Database, file: string, policy: HealthPolicy): Promise<string | null> {
  const row = getTrackByPath(db, file)
  if (!row) return `Not in the index: ${file}`
  if (!surplusNow(db, [file], policy).has(file)) return `Not a surplus track: ${path.basename(file)}`
  return changedOnDisk(row)
}

export function moveSurplus(
  db: Database.Database, config: Pick<Config, 'libraryPath' | 'duplicatesFolder'>, policy: HealthPolicy, paths: string[],
): Promise<{ moved: Array<{ path: string; to: string }>; errors: Array<{ path: string; error: string }> }> {
  return oneAtATime(async () => {
    const files = [...new Set(paths)]
    const root = path.resolve(config.libraryPath)
    const holding = holdingFolder(config)
    if (!isWithin(root, holding)) throw new ResolveRefused('The holding folder must be inside the library')
    // Never all of an album, whatever the check says
    const going = new Set(files)
    for (const rows of healthAlbumRows(db, files)) {
      if (rows.every(r => going.has(r.path))) throw new ResolveRefused(`That would leave ${rows[0].album ?? 'the album'} with no files`)
    }
    for (const f of files) {
      if (!isWithin(root, path.resolve(f))) throw new ResolveRefused('Only files in the library can be moved out')
      const problem = await problemWith(db, f, policy)
      if (problem) throw new ResolveRefused(problem)
    }
    const result = { moved: [] as Array<{ path: string; to: string }>, errors: [] as Array<{ path: string; error: string }> }
    for (const f of files) {
      try {
        // Again, just before: once one file leaves, another may no longer be
        // surplus, and the disk may have changed meanwhile
        const problem = await problemWith(db, f, policy)
        if (problem) throw new Error(problem)
        result.moved.push({ path: f, to: await moveToHolding(f, root, holding, db) })
      } catch (err) {
        result.errors.push({ path: f, error: (err as Error).message })
      }
    }
    return result
  })
}

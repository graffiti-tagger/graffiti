import fs from 'fs/promises'
import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getTrackByPath, healthAlbumRows } from '../db.js'
import { moveFile } from '../fileMove.js'
import { removeIgnores } from '../healthIgnores.js'
import { refreshFolderCovers } from '../scanner.js'
import type { HealthPolicy } from './health.js'
import { destinationFor, ensureSafeDirectory, isAudio, isWorkFile, moveIndexedTrack } from './organizeLibrary.js'
import { mixedFolders, SURPLUS_TRACKS, type FolderRelease } from './releaseTracks.js'
import { changedOnDisk, isWithin, oneAtATime, ResolveRefused } from './resolveDuplicates.js'

// Splitting a folder that mixes releases (releaseTracks.ts) into one folder
// per release. The fix the user can pick for a mix of releases.
// - Each release goes to the folder the path template gives its files (the
//   most common one). File names are kept: only the folder changes. Tags are
//   not touched.
// - When the template gives two releases the same folder, the later one (the
//   one with fewer files here) gets its year added, else its number of
//   tracks, else the start of its release ID: "Album (2003)".
// - A file whose destination is taken stays where it is: never replaced.
// - The folder's other files (images, .cue, .log...) stay with the release
//   with the most files here (folderFiles 'majority', the default), or are
//   also copied to every other release's folder ('copy'). While audio stays
//   in the folder, its other files stay too.
// - Shown first as a preview; the split runs only as previewed, once the
//   user confirmed, and only if every file to move is on disk as indexed.
//   One at a time with the other moves (resolveDuplicates.ts); each file is
//   checked again just before it moves, and one that fails stays. Each move
//   is the file and its index row together (moveIndexedTrack), so a failure
//   part way leaves the index matching the disk. Nothing leaves the library
//   and no file is replaced.
//   Then: the index follows each file (with its ignores), surplus ignores on
//   the files split out are removed (they are no longer surplus), the
//   emptied folder is removed, and the folder-cover flags are refreshed.

export type FolderFiles = 'majority' | 'copy'
export interface SplitMove { from: string; to: string }
export interface FolderFileMove extends SplitMove { copy: boolean }

export interface SplitRelease {
  id: string
  name: string
  /** The folder its files go to. */
  folder: string
  /** What was added to the template's folder to tell it apart, e.g. "2003". */
  added?: string
  moves: SplitMove[]
  /** Its files already in that folder. */
  stays: string[]
}

export interface SplitPlan {
  folder: string
  releases: SplitRelease[]
  /** Files that can't move: their destination is taken. They stay. */
  conflicts: Array<{ path: string; to: string; reason: string }>
  /** Files with no release ID: they stay. */
  noRelease: string[]
  /** The folder's other files: moved (or copied) where. */
  folderFiles: FolderFileMove[]
  /** Why the folder's other files stay, when they do. */
  folderFilesNote?: string
  /** What the user needs to know: the template gives releases one folder. */
  note?: string
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false)

function mode(values: string[]): string | undefined {
  const counts = new Map<string, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/** Something that tells release r apart from release other, for a folder name. */
function distinction(r: FolderRelease, other: FolderRelease): string[] {
  return [
    r.year && r.year !== other.year ? r.year : null,
    r.size && r.size !== other.size ? `${r.size} tracks` : null,
    r.id.slice(0, 8),
  ].filter((x): x is string => !!x)
}

async function planFolder(
  db: Database.Database, config: Config, root: string,
  mix: { folder: string; releases: FolderRelease[]; noRelease: string[] }, folderFiles: FolderFiles,
): Promise<SplitPlan> {
  const source = mix.folder
  const conflicts: SplitPlan['conflicts'] = []
  const failed = new Set<string>()
  // Each release's folder from the template
  const wanted = mix.releases.map(r => {
    const folders = r.paths.flatMap(p => {
      try {
        return [path.dirname(destinationFor(p, getTrackByPath(db, p)?.tags_json ?? '{}', config))]
      } catch (err) {
        conflicts.push({ path: p, to: '', reason: (err as Error).message })
        failed.add(p)
        return []
      }
    })
    return mode(folders) ?? source
  })
  // Told apart where the template gives two releases one folder
  const taken = new Map<string, FolderRelease>()
  const releases: SplitRelease[] = []
  const added: string[] = []
  for (const [i, r] of mix.releases.entries()) {
    let folder = wanted[i]
    let extra: string | undefined
    const other = taken.get(folder)
    if (other) {
      extra = distinction(r, other).find(d => !taken.has(`${folder} (${d})`)) ?? r.id
      folder = `${folder} (${extra})`
      added.push(`"(${extra})" is added to the folder of ${r.name}`)
    }
    taken.set(folder, r)
    releases.push({ id: r.id, name: r.name, folder, ...(extra ? { added: extra } : {}), moves: [], stays: [] })
  }
  // Each file's move; a destination taken means it stays
  const targets = new Set<string>()
  for (const [i, r] of mix.releases.entries()) {
    for (const from of r.paths) {
      if (failed.has(from)) continue
      const to = path.join(releases[i].folder, path.basename(from))
      if (to === from) { releases[i].stays.push(from); continue }
      if (!isWithin(root, to)) { conflicts.push({ path: from, to, reason: 'Outside the library' }); continue }
      if (targets.has(to) || await exists(to)) { conflicts.push({ path: from, to, reason: 'A file already exists there' }); continue }
      targets.add(to)
      releases[i].moves.push({ from, to })
    }
  }

  // The folder's other files
  let names: string[] = []
  try {
    names = (await fs.readdir(source, { withFileTypes: true }))
      .filter(e => e.isFile() && !isAudio(e.name) && !isWorkFile(e.name)).map(e => e.name).sort()
  } catch { /* gone */ }
  const majority = releases[0]
  const majorityHere = majority.folder === source
  const audioStays = mix.noRelease.length > 0 || conflicts.length > 0 || releases.some(r => r.stays.length > 0 && r !== majority)
  const moveWithMajority = !majorityHere && !audioStays
  const copyTo = folderFiles === 'copy'
    ? releases.filter(r => r.folder !== source && !(moveWithMajority && r === majority)).map(r => r.folder)
    : []
  const files: FolderFileMove[] = []
  for (const name of names) {
    for (const folder of copyTo) files.push({ from: path.join(source, name), to: path.join(folder, name), copy: true })
    if (moveWithMajority) files.push({ from: path.join(source, name), to: path.join(majority.folder, name), copy: false })
  }
  const plan: SplitPlan = {
    folder: source,
    releases,
    conflicts,
    noRelease: mix.noRelease,
    folderFiles: files,
  }
  if (names.length && !majorityHere && audioStays) plan.folderFilesNote = 'An audio file stays in this folder, so its other files stay too.'
  if (added.length) {
    plan.note = `Your path template gives ${mix.releases.length === 2 ? 'both releases' : 'these releases'} the same folder: ${added.join('; ')}.`
  }
  return plan
}

/** The split of each folder of these tracks' albums that mixes releases. */
export async function planSplit(db: Database.Database, config: Config, paths: string[], folderFiles: FolderFiles = 'majority'): Promise<SplitPlan[]> {
  if (!config.libraryPath) throw new ResolveRefused('libraryPath not configured')
  const root = path.resolve(config.libraryPath)
  const asked = new Set(paths.map(p => path.dirname(p)))
  const plans: SplitPlan[] = []
  for (const mix of mixedFolders(healthAlbumRows(db, paths).flat())) {
    if (!asked.has(mix.folder) || !isWithin(root, mix.folder)) continue
    plans.push(await planFolder(db, config, root, mix, folderFiles))
  }
  return plans
}

const releaseIdOf = (facts: string | null | undefined): string | undefined => {
  try { return facts ? (JSON.parse(facts) as { r?: string }).r : undefined } catch { return undefined }
}

const moveKeys = (moves: SplitMove[]) => moves.map(m => `${m.from}\0${m.to}`).sort().join('\n')

export interface SplitResult {
  moved: SplitMove[]
  errors: Array<{ path: string; error: string }>
  folderFiles: { done: FolderFileMove[]; left: Array<{ path: string; reason: string }> }
  removedFolders: string[]
}

/**
 * Splits as previewed: moves must be the preview's moves, unchanged. Any
 * problem before the start refuses the whole request; one found later (the
 * disk changed meanwhile) leaves that file in place.
 */
export function splitReleases(
  db: Database.Database, config: Config, policy: HealthPolicy,
  request: { paths: string[]; moves: SplitMove[]; folderFiles?: FolderFiles },
): Promise<SplitResult> {
  return oneAtATime(async () => {
    const plans = await planSplit(db, config, request.paths, request.folderFiles)
    if (!plans.length) throw new ResolveRefused('No folder here mixes releases')
    const moves = plans.flatMap(p => p.releases.flatMap(r => r.moves))
    if (moveKeys(moves) !== moveKeys(request.moves)) throw new ResolveRefused('The folders changed since the preview: look at the preview again')
    for (const m of moves) {
      const problem = await changedOnDisk(getTrackByPath(db, m.from)!)
      if (problem) throw new ResolveRefused(problem)
    }

    const root = path.resolve(config.libraryPath)
    const result: SplitResult = { moved: [], errors: [], folderFiles: { done: [], left: [] }, removedFolders: [] }
    for (const plan of plans) {
      for (const [i, release] of plan.releases.entries()) {
        for (const m of release.moves) {
          try {
            // Again, just before: still indexed, still of this release, on disk as indexed
            const row = getTrackByPath(db, m.from)
            if (!row) throw new Error('No longer in the index')
            if (releaseIdOf(row.release_facts) !== release.id) throw new Error('Its release changed since the preview')
            const changed = await changedOnDisk(row)
            if (changed) throw new Error(changed)
            await moveIndexedTrack(db, root, m.from, m.to)
            result.moved.push(m)
            // Split out of the mix, so no longer surplus: its "keep it" goes
            if (i > 0) removeIgnores(db, 'track', [m.to], SURPLUS_TRACKS)
          } catch (err) {
            result.errors.push({ path: m.from, error: (err as Error).message })
          }
        }
      }
      // The folder's other files: copies, then the move with the biggest release
      let audioLeft = false
      try { audioLeft = (await fs.readdir(plan.folder)).some(isAudio) } catch { /* gone */ }
      for (const f of plan.folderFiles) {
        if (!f.copy && audioLeft) { result.folderFiles.left.push({ path: f.from, reason: 'Some audio files stay in this folder' }); continue }
        try {
          await ensureSafeDirectory(root, path.dirname(f.to))
          const { sourceNotRemoved } = await moveFile(f.from, f.to, { copy: f.copy })
          result.folderFiles.done.push(f)
          if (sourceNotRemoved) result.folderFiles.left.push({ path: f.from, reason: `Copied, but the original could not be removed: ${sourceNotRemoved}` })
        } catch (err) {
          result.folderFiles.left.push({ path: f.from, reason: (err as Error).message })
        }
      }
      // The emptied folder, and parents it was the last thing in
      for (let d = plan.folder; isWithin(root, d); d = path.dirname(d)) {
        try { await fs.rmdir(d) } catch { break }
        result.removedFolders.push(d)
      }
      // The folder-cover flags (and scores) of every folder touched
      for (const folder of new Set([plan.folder, ...plan.releases.map(r => r.folder)])) {
        try {
          if (await exists(folder)) await refreshFolderCovers(folder, policy)
        } catch (err) {
          result.errors.push({ path: folder, error: `Folder covers not refreshed: ${(err as Error).message}` })
        }
      }
    }
    return result
  })
}

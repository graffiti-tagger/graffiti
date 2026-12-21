import fs from 'fs/promises'
import path from 'path'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getTrackByPath, healthAlbumRows, type TrackRow } from '../db.js'
import { moveFile } from '../fileMove.js'
import { removeIgnores } from '../healthIgnores.js'
import { refreshFolderCovers } from '../scanner.js'
import { albumHealth, type HealthPolicy } from './health.js'
import { destinationFor, ensureSafeDirectory, isAudio, isWorkFile, moveIndexedTrack } from './organizeLibrary.js'
import { sanitizePart } from './promote.js'
import { describeRelease, mixedFolders, releaseIdOf, SURPLUS_TRACKS } from './releaseTracks.js'
import { changedOnDisk, holdingFolder, isWithin, oneAtATime, ResolveRefused } from './resolveDuplicates.js'

// Splitting an album whose folders mix releases (releaseTracks.ts) so that
// each release has one folder of its own. The fix the user can pick for a mix.
// - The whole album is planned together: every release goes to one folder,
//   from every folder of the album, so a split never leaves a new mix.
// - Each release goes to the folder the path template gives its files (the
//   most common one). File names are kept: only the folder changes. Tags are
//   not touched.
// - A folder is taken when another release of this plan goes there, or when
//   the index holds files of another release in it (that would be a new
//   mix). A release alone in a folder of its own keeps it. Otherwise the
//   release (bigger releases choose first; on a tie, the one with more files
//   in the folder already) gets its year
//   added, else its number of tracks, else the start of its MusicBrainz
//   release ID: "Album (2003)". Every part is sanitised like a template part.
// - Never into the duplicates holding folder or the inbox. A file whose
//   destination exists on disk stays where it is: never replaced.
// - The folder's other files (images, .cue, .log...) stay with the release
//   with the most files in that folder (folderFiles 'majority', the
//   default), or are also copied to the folders of the other releases in it
//   ('copy'). While audio stays in a folder, its other files stay too.
// - Shown first as a preview; the split runs only as previewed, once the
//   user confirmed, and only if every file to move is on disk as indexed.
//   Only the other files listed in the preview move. One at a time with the
//   other moves (resolveDuplicates.ts); each file is checked again just
//   before it moves, and one that fails stays. Each move is the file and its
//   index row together (moveIndexedTrack), so a failure part way leaves the
//   index matching the disk. Nothing leaves the library; no file is replaced.
// - Afterwards: "Keep it" ignores are removed from files no longer surplus,
//   emptied folders are removed, and folder-cover flags are refreshed.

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

/** The split of one album. */
export interface SplitPlan {
  /** The first folder that mixes releases: where paths are shown from. */
  folder: string
  /** The album's folders that files leave or that mix releases. */
  sources: string[]
  releases: SplitRelease[]
  /** Files that can't move, and why. They stay. */
  conflicts: Array<{ path: string; to: string; reason: string }>
  /** Files with no release ID: they stay. */
  noRelease: string[]
  /** The folders' other files: moved (or copied) where. */
  folderFiles: FolderFileMove[]
  /** Why some folders' other files stay, when they do. */
  folderFilesNote?: string
  /** What the user needs to know: a folder was told apart, and why. */
  note?: string
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function mode(values: string[]): string | undefined {
  const counts = new Map<string, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/** The tracks the index holds directly in a folder. */
function indexedIn(db: Database.Database, folder: string): TrackRow[] {
  const prefix = folder.endsWith(path.sep) ? folder : folder + path.sep
  return (db.prepare('SELECT * FROM tracks WHERE substr(path, 1, ?) = ?').all(prefix.length, prefix) as TrackRow[])
    .filter(r => !r.path.slice(prefix.length).includes(path.sep))
}

type Release = { id: string; rows: TrackRow[]; name: string; year?: string; size?: number }

/** Words that can tell release r apart from another, for a folder name: safe as one path part. */
function distinctions(r: Release, other?: { year?: string; size?: number }): string[] {
  return [
    r.year && r.year !== other?.year ? r.year : null,
    r.size && r.size !== other?.size ? `${r.size} track${r.size !== 1 ? 's' : ''}` : null,
    UUID.test(r.id) ? r.id.slice(0, 8) : null,
    // Nothing in the tags tells them apart: numbered
    ...Array.from({ length: 8 }, (_, i) => String(i + 2)),
  ].filter((x): x is string => !!x).map(sanitizePart)
}

async function planAlbum(
  db: Database.Database, config: Config, root: string, rows: TrackRow[], folderFiles: FolderFiles,
): Promise<SplitPlan> {
  const conflicts: SplitPlan['conflicts'] = []
  const noRelease = rows.filter(r => !releaseIdOf(r)).map(r => r.path)
  const byId = new Map<string, TrackRow[]>()
  for (const r of rows) {
    const id = releaseIdOf(r)
    if (id) byId.set(id, [...(byId.get(id) ?? []), r])
  }
  // Each release's folder from the template: the most common one
  const wantedOf = new Map<string, string | undefined>()
  for (const [id, list] of byId) {
    wantedOf.set(id, mode(list.flatMap(row => {
      try {
        return [path.dirname(destinationFor(row.path, row.tags_json, config))]
      } catch (err) {
        conflicts.push({ path: row.path, to: '', reason: (err as Error).message })
        return []
      }
    })))
  }
  const already = (id: string) => byId.get(id)!.filter(row => path.dirname(row.path) === wantedOf.get(id)).length
  // Bigger releases choose their folder first; on a tie, the one with more files there already
  const releases: Release[] = [...byId].sort((a, b) => b[1].length - a[1].length || already(b[0]) - already(a[0]) || (a[0] < b[0] ? -1 : 1))
    .map(([id, list]) => ({ id, rows: list, ...describeRelease(list) }))
  const ours = new Set(rows.map(r => r.path))
  const holding = holdingFolder(config)
  const inbox = config.inboxPath ? path.resolve(config.inboxPath) : null

  /** Why a release can't have this folder, or null. */
  const assigned = new Map<string, Release>()
  async function takenBy(folder: string, r: Release): Promise<{ year?: string; size?: number } | null> {
    const planned = assigned.get(folder)
    if (planned && planned !== r) return planned
    // Files of another release already there, other than this album's (they move to their own folders)
    const others = indexedIn(db, folder).filter(t => !ours.has(t.path) && releaseIdOf(t) && releaseIdOf(t) !== r.id)
    if (others.length) return describeRelease(others)
    return null
  }
  const refusal = async (folder: string): Promise<string | null> => {
    if (!isWithin(root, folder)) return 'Outside the library'
    if (folder === holding || isWithin(holding, folder)) return 'Inside the duplicates holding folder'
    if (inbox && (folder === inbox || isWithin(inbox, folder))) return 'Inside the inbox'
    try {
      if (!(await fs.lstat(folder)).isDirectory()) return 'A file has the folder\'s name'
    } catch { /* not there yet */ }
    return null
  }

  // A release alone in a folder of its own keeps it
  const keeps = new Map<Release, string>()
  for (const r of releases) {
    const folders = new Set(r.rows.map(row => path.dirname(row.path)))
    if (folders.size !== 1) continue
    const [folder] = folders
    if (indexedIn(db, folder).every(t => !releaseIdOf(t) || releaseIdOf(t) === r.id)) { keeps.set(r, folder); assigned.set(folder, r) }
  }

  const out: SplitRelease[] = []
  const added: string[] = []
  for (const r of releases) {
    if (keeps.has(r)) {
      out.push({ id: r.id, name: r.name, folder: keeps.get(r)!, moves: [], stays: [] })
      continue
    }
    const wanted = wantedOf.get(r.id)
    let folder: string | undefined
    let extra: string | undefined
    if (wanted) {
      const other = await takenBy(wanted, r)
      if (!other) folder = wanted
      else {
        for (const d of distinctions(r, other)) {
          const candidate = `${wanted} (${d})`
          if (!(await takenBy(candidate, r))) { folder = candidate; extra = d; break }
        }
      }
    }
    const problem = folder ? await refusal(folder) : null
    if (!folder || problem) {
      const reason = problem ?? 'No folder of its own: the template\'s folder holds another release'
      for (const row of r.rows) if (!conflicts.some(c => c.path === row.path)) conflicts.push({ path: row.path, to: folder ?? '', reason })
      continue
    }
    assigned.set(folder, r)
    if (extra) added.push(`"(${extra})" is added to the folder of ${r.name}`)
    out.push({ id: r.id, name: r.name, folder, ...(extra ? { added: extra } : {}), moves: [], stays: [] })
  }

  // Each file's move; a destination taken means it stays
  const targets = new Set<string>()
  const blocked = new Set(conflicts.map(c => c.path))
  for (const rel of out) {
    for (const row of byId.get(rel.id)!) {
      const from = row.path
      if (blocked.has(from)) continue
      const to = path.join(rel.folder, path.basename(from))
      if (to === from) { rel.stays.push(from); continue }
      if (targets.has(to) || await exists(to)) { conflicts.push({ path: from, to, reason: 'A file already exists there' }); continue }
      targets.add(to)
      rel.moves.push({ from, to })
    }
  }

  // Each source folder's other files
  const destOf = new Map(out.map(r => [r.id, r.folder]))
  const staying = new Set([...noRelease, ...conflicts.map(c => c.path)])
  const arriving = new Set(out.flatMap(r => r.moves.map(m => path.dirname(m.to))))
  const sources = [...new Set(rows.map(r => path.dirname(r.path)))].sort()
    .filter(s => out.some(r => r.moves.some(m => path.dirname(m.from) === s)))
  const files: FolderFileMove[] = []
  const notes: string[] = []
  for (const source of sources) {
    let names: string[] = []
    try {
      names = (await fs.readdir(source, { withFileTypes: true }))
        .filter(e => e.isFile() && !isAudio(e.name) && !isWorkFile(e.name)).map(e => e.name).sort()
    } catch { /* gone */ }
    if (!names.length) continue
    const here = rows.filter(r => path.dirname(r.path) === source)
    const majorityId = mode(here.flatMap(r => releaseIdOf(r) ?? []))
    const majorityDest = majorityId ? destOf.get(majorityId) : undefined
    const majorityHere = !majorityDest || majorityDest === source
    const audioStays = here.some(r => staying.has(r.path)) || arriving.has(source)
      || out.some(r => r.stays.some(p => path.dirname(p) === source))
    const moveWithMajority = !majorityHere && !audioStays
    const copyTo = folderFiles === 'copy'
      ? [...new Set(here.flatMap(r => destOf.get(releaseIdOf(r) ?? '') ?? []))]
        .filter(f => f !== source && !(moveWithMajority && f === majorityDest))
      : []
    for (const name of names) {
      for (const folder of copyTo) files.push({ from: path.join(source, name), to: path.join(folder, name), copy: true })
      if (moveWithMajority) files.push({ from: path.join(source, name), to: path.join(majorityDest!, name), copy: false })
    }
    if (!majorityHere && audioStays) notes.push(path.basename(source))
  }

  const mixed = mixedFolders(rows).map(m => m.folder)
  const plan: SplitPlan = {
    folder: mixed[0] ?? sources[0] ?? path.dirname(rows[0].path),
    sources: [...new Set([...mixed, ...sources])].sort(),
    releases: out,
    conflicts,
    noRelease,
    folderFiles: files,
  }
  if (notes.length) plan.folderFilesNote = `An audio file stays in ${notes.join(', ')}, so its other files stay too.`
  if (added.length) {
    plan.note = `The folder your path template gives is taken by another release: ${added.join('; ')}.`
  }
  return plan
}

/** The split of each album of these tracks with a folder that mixes releases. */
export async function planSplit(db: Database.Database, config: Config, paths: string[], folderFiles: FolderFiles = 'majority'): Promise<SplitPlan[]> {
  if (!config.libraryPath) throw new ResolveRefused('libraryPath not configured')
  const root = path.resolve(config.libraryPath)
  const plans: SplitPlan[] = []
  for (const rows of healthAlbumRows(db, paths)) {
    const inLibrary = rows.filter(r => isWithin(root, r.path))
    if (!mixedFolders(inLibrary).length) continue
    plans.push(await planAlbum(db, config, root, inLibrary, folderFiles))
  }
  return plans
}

const keys = (moves: SplitMove[]) => moves.map(m => `${m.from}\0${m.to}`).sort().join('\n')

export interface SplitResult {
  moved: SplitMove[]
  errors: Array<{ path: string; error: string }>
  folderFiles: { done: FolderFileMove[]; left: Array<{ path: string; reason: string }> }
  removedFolders: string[]
}

/**
 * Splits as previewed: moves must be the preview's moves, unchanged, and
 * only the other files listed in folderFileMoves (from the preview) move.
 * Any problem before the start refuses the whole request; one found later
 * (the disk changed meanwhile) leaves that file in place.
 */
export function splitReleases(
  db: Database.Database, config: Config, policy: HealthPolicy,
  request: { paths: string[]; moves: SplitMove[]; folderFiles?: FolderFiles; folderFileMoves?: FolderFileMove[] },
): Promise<SplitResult> {
  return oneAtATime(async () => {
    const plans = await planSplit(db, config, request.paths, request.folderFiles)
    if (!plans.length) throw new ResolveRefused('No folder here mixes releases')
    const moves = plans.flatMap(p => p.releases.flatMap(r => r.moves))
    if (keys(moves) !== keys(request.moves)) throw new ResolveRefused('The folders changed since the preview: look at the preview again')
    for (const m of moves) {
      const problem = await changedOnDisk(getTrackByPath(db, m.from)!)
      if (problem) throw new ResolveRefused(problem)
    }
    const confirmedFiles = new Set((request.folderFileMoves ?? []).map(f => `${f.from}\0${f.to}\0${f.copy}`))

    const root = path.resolve(config.libraryPath)
    const result: SplitResult = { moved: [], errors: [], folderFiles: { done: [], left: [] }, removedFolders: [] }
    for (const plan of plans) {
      const movedHere: string[] = []
      for (const release of plan.releases) {
        for (const m of release.moves) {
          try {
            // Again, just before: still indexed, still of this release, on disk as indexed
            const row = getTrackByPath(db, m.from)
            if (!row) throw new Error('No longer in the index')
            if (releaseIdOf(row) !== release.id) throw new Error('Its release changed since the preview')
            const changed = await changedOnDisk(row)
            if (changed) throw new Error(changed)
            await moveIndexedTrack(db, root, m.from, m.to)
            result.moved.push(m)
            movedHere.push(m.to)
          } catch (err) {
            result.errors.push({ path: m.from, error: (err as Error).message })
          }
        }
      }
      // "Keep it" goes from the files the split made no longer surplus
      try {
        const still = new Set(healthAlbumRows(db, movedHere).flatMap(album =>
          albumHealth(album, policy).issues.find(i => i.key === SURPLUS_TRACKS)?.files?.map(f => f.path) ?? []))
        const resolved = movedHere.filter(p => !still.has(p))
        if (resolved.length) removeIgnores(db, 'track', resolved, SURPLUS_TRACKS)
      } catch (err) {
        result.errors.push({ path: plan.folder, error: `Ignores not updated: ${(err as Error).message}` })
      }
      // The other files: as previewed and confirmed; copies first, then the moves
      const audioLeft = new Map<string, boolean>()
      for (const source of plan.sources) {
        try { audioLeft.set(source, (await fs.readdir(source)).some(isAudio)) } catch { audioLeft.set(source, false) }
      }
      for (const f of [...plan.folderFiles].sort((a, b) => Number(b.copy) - Number(a.copy))) {
        if (!confirmedFiles.has(`${f.from}\0${f.to}\0${f.copy}`)) continue
        if (!f.copy && audioLeft.get(path.dirname(f.from))) { result.folderFiles.left.push({ path: f.from, reason: 'Some audio files stay in this folder' }); continue }
        try {
          await ensureSafeDirectory(root, path.dirname(f.to))
          const { sourceNotRemoved } = await moveFile(f.from, f.to, { copy: f.copy })
          result.folderFiles.done.push(f)
          if (sourceNotRemoved) result.folderFiles.left.push({ path: f.from, reason: `Copied, but the original could not be removed: ${sourceNotRemoved}` })
        } catch (err) {
          result.folderFiles.left.push({ path: f.from, reason: (err as Error).message })
        }
      }
      // Emptied folders, and parents they were the last thing in
      for (const source of plan.sources) {
        for (let d = source; isWithin(root, d); d = path.dirname(d)) {
          try { await fs.rmdir(d) } catch { break }
          result.removedFolders.push(d)
        }
      }
      // The folder-cover flags (and scores) of every folder touched
      for (const folder of new Set([...plan.sources, ...plan.releases.map(r => r.folder)])) {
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

import fs from 'fs/promises'
import path from 'path'
import { ITagDriver, TagMap } from './drivers/ITagDriver.js'
import { getDb, upsertTrack, getTrackByPath, removeOrphanedTracks, TrackRow } from './db.js'
import { readConfig } from './config.js'
import { driverFor } from './drivers/index.js'
import { computeHealth, hasFrontCover, healthPolicy, storedTrackHealth, type HealthPolicy, type IgnoredIssues } from './pipeline/health.js'
import { trackIgnores } from './healthIgnores.js'
import { folderCoverRank, listFolderImages, type FolderImage } from './art.js'
import { currentProbes, integrityCheckOn, probeWanted, withProbe } from './pipeline/integrityChecks.js'
import { structureFacts, tagLayoutFacts, type StructureWanted } from './pipeline/structureChecks.js'
import { errorDetails, log } from './eventLog.js'
import { isSupportedAudio } from './audioFormats.js'
import { CancelledError, currentSignal, isCancelled } from './cancel.js'



/**
 * When a track is first seen: the file's birth time where the filesystem
 * gives one (never later than now), else now. upsertTrack only uses it for a
 * new row, so writes and rescans don't change it.
 */
export function firstSeenOf(stat: { birthtimeMs: number }, nowMs = Date.now()): number {
  return Math.floor(Math.min(stat.birthtimeMs > 0 ? stat.birthtimeMs : nowMs, nowMs) / 1000)
}

export interface ScanResult {
  scanned: number
  added: number
  updated: number
  skipped: number
  errors: number
  removed: number
  durationMs: number
}

/**
 * Checks that the library folder can be scanned. A missing, unreadable or
 * (when tracks are indexed under it) empty folder usually means a drive or
 * network share is not mounted; scanning it would remove every track from
 * the index, so the scan stops with an error instead.
 */
async function checkLibraryRoot(libraryPath: string): Promise<void> {
  const hint = 'Is the drive or network share mounted? Nothing was removed from the index.'
  let stat: import('fs').Stats
  try {
    stat = await fs.stat(libraryPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new Error(`Library folder not found: ${libraryPath}. ${hint}`)
    throw new Error(`Cannot read library folder ${libraryPath}: ${(err as Error).message}. ${hint}`)
  }
  if (!stat.isDirectory()) throw new Error(`Library path is not a folder: ${libraryPath}. Nothing was removed from the index.`)
  let entries: string[]
  try {
    entries = await fs.readdir(libraryPath)
  } catch (err) {
    throw new Error(`Cannot read library folder ${libraryPath}: ${(err as Error).message}. ${hint}`)
  }
  if (entries.length === 0) {
    const prefix = libraryPath.endsWith(path.sep) ? libraryPath : libraryPath + path.sep
    const indexed = getDb().prepare('SELECT 1 FROM tracks WHERE substr(path, 1, ?) = ? LIMIT 1').get(prefix.length, prefix)
    if (indexed) throw new Error(`Library folder ${libraryPath} is empty but tracks are indexed under it. ${hint}`)
  }
}

/** Audio files under `dir`, and subfolders that could not be read. */
async function walkAudioFiles(dir: string): Promise<{ files: string[]; unreadable: string[] }> {
  const files: string[] = []
  const unreadable: string[] = []

  async function walk(current: string) {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (err) {
      if (current === dir) throw err
      unreadable.push(current)
      log.warn('scan', 'Could not read folder; its tracks stay in the index', { path: current, details: errorDetails(err) })
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.resolve(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (isSupportedAudio(entry.name)) {
        files.push(full)
      }
    }
  }

  await walk(dir)
  return { files, unreadable }
}

function firstStr(tags: TagMap, key: string): string | null {
  const v = tags[key]
  if (!v) return null
  return Array.isArray(v) ? (v[0] ?? null) : v
}

/** The picture types in a file; [] (with a warning) when they can't be read. */
async function pictureTypesOrWarn(driver: ITagDriver, filePath: string): Promise<number[]> {
  try {
    return await driver.readPictureTypes(filePath)
  } catch (err) {
    log.warn('art', `Could not check for embedded art: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return []
  }
}

/** The art and health columns of a track. */
function healthColumns(
  tagsJson: string, pictureTypes: number[], duration: string | null, policy: ReturnType<typeof healthPolicy>,
  integrity: { json: string | null; size: number; mtime: number }, folderCover: boolean, ignored: IgnoredIssues,
) {
  const probes = currentProbes(integrity.json, integrity.size, integrity.mtime)
  return {
    // The front cover, by the rule health uses
    has_cover_art: hasFrontCover(pictureTypes) ? 1 : 0,
    picture_types: JSON.stringify(pictureTypes),
    has_folder_cover: folderCover ? 1 : 0,
    health_score: computeHealth(tagsJson, { pictureTypes, duration, probes, folderCover }, policy, ignored),
  }
}

/** Whether a folder's images hold a cover for this album (folderCoverRank). */
const hasFolderCover = (images: FolderImage[], album: string | null): boolean =>
  images.some(i => folderCoverRank(i.name, album) !== null)

/**
 * Brings has_folder_cover (and health) up to date for the indexed tracks
 * directly in a folder, after a cover image there was added or removed.
 * Track files are not read.
 */
export async function refreshFolderCovers(folder: string, policy?: HealthPolicy, folderImages?: FolderImage[]): Promise<void> {
  const db = getDb()
  const pol = policy ?? healthPolicy(await readConfig())
  const images = folderImages ?? await listFolderImages(folder)
  const prefix = folder.endsWith(path.sep) ? folder : folder + path.sep
  const rows = (db.prepare('SELECT * FROM tracks WHERE substr(path, 1, ?) = ?').all(prefix.length, prefix) as TrackRow[])
    .filter(r => !r.path.slice(prefix.length).includes(path.sep))
  const update = db.prepare('UPDATE tracks SET has_folder_cover = ?, health_score = ? WHERE path = ?')
  db.transaction(() => {
    for (const row of rows) {
      const flag = hasFolderCover(images, row.album) ? 1 : 0
      if (row.has_folder_cover === flag) continue
      update.run(flag, storedTrackHealth({ ...row, has_folder_cover: flag }, pol, trackIgnores(db, row.path)).score, row.path)
    }
  })()
}

/** Which structure checks (integrityChecks.ts) are on. */
function structureWanted(healthChecks: unknown): StructureWanted | null {
  if (!probeWanted('structure', healthChecks)) return null
  return {
    mp3: integrityCheckOn('mp3_crc', healthChecks),
    flacMd5: integrityCheckOn('flac_md5', healthChecks),
    m4a: integrityCheckOn('m4a_structure', healthChecks),
    tagFormats: integrityCheckOn('tag_formats', healthChecks),
  }
}

/**
 * The track's integrity_json with the structure checks run on the file as
 * it is now (size, mtime). Unchanged when they are off; a file that can't be
 * read keeps no structure result.
 */
async function withStructure(filePath: string, json: string | null, size: number, mtime: number, wanted: StructureWanted | null): Promise<string | null> {
  if (!wanted) return json
  try {
    const facts = await structureFacts(filePath, wanted)
    return withProbe(json, 'structure', { size, mtime, at: Date.now(), ...facts })
  } catch (err) {
    log.warn('scan', `Structure check failed: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    return withProbe(json, 'structure', null)
  }
}

/**
 * Adds the tag blocks to an unchanged file's structure result when it has
 * none (results from before the tag format check), and its health with
 * them. Reads only the file's first and last bytes.
 */
async function addTagLayout(row: TrackRow, policy: HealthPolicy): Promise<void> {
  const structure = currentProbes(row.integrity_json, row.file_size, row.file_mtime).structure
  if (!structure || structure.tagLayout) return
  try {
    const tagLayout = await tagLayoutFacts(row.path)
    if (!tagLayout) return
    const record = { ...structure, tagLayout }
    const json = withProbe(row.integrity_json, 'structure', record)
    const db = getDb()
    db.prepare('UPDATE tracks SET integrity_json = ?, health_score = ? WHERE path = ?')
      .run(json, storedTrackHealth({ ...row, integrity_json: json }, policy, trackIgnores(db, row.path)).score, row.path)
  } catch (err) {
    log.warn('scan', `Tag formats not read: ${(err as Error).message}`, { path: row.path, details: errorDetails(err) })
  }
}

export async function rescanFile(filePath: string, driver: ITagDriver): Promise<void> {
  const db = getDb()
  const cfg = await readConfig()
  const existing = getTrackByPath(db, filePath)
  const [stat, tags, info, pictureTypes] = await Promise.all([
    fs.stat(filePath),
    driver.readTags(filePath),
    driver.readFileInfo(filePath),
    pictureTypesOrWarn(driver, filePath),
  ])
  const duration = info.duration ?? existing?.duration ?? null
  const ext = path.extname(filePath).toLowerCase().slice(1)
  const tagsJson = JSON.stringify(tags)
  const mtime = Math.floor(stat.mtimeMs / 1000)
  const integrityJson = await withStructure(filePath, existing?.integrity_json ?? null, stat.size, mtime, structureWanted(cfg.healthChecks))
  const folderCover = hasFolderCover(await listFolderImages(path.dirname(filePath)), firstStr(tags, 'album'))
  upsertTrack(db, {
    path:        filePath,
    format:      ext,
    file_size:      stat.size,
    file_mtime:     mtime,
    file_birthtime: Math.floor((stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs) / 1000),
    first_seen:     firstSeenOf(stat),
    title:          firstStr(tags, 'title'),
    artist:         firstStr(tags, 'artist'),
    albumartist:    firstStr(tags, 'albumartist'),
    album:          firstStr(tags, 'album'),
    tracknumber:    firstStr(tags, 'tracknumber'),
    discnumber:     firstStr(tags, 'discnumber'),
    date:           firstStr(tags, 'date'),
    genre:          firstStr(tags, 'genre'),
    duration,
    tags_json:      tagsJson,
    integrity_json: integrityJson,
    ...healthColumns(tagsJson, pictureTypes, duration, healthPolicy(cfg), { json: integrityJson, size: stat.size, mtime }, folderCover, trackIgnores(db, filePath)),
  })
}

/**
 * Re-reads every file, including unchanged ones, and drops rows for files
 * that are gone. Rows are replaced in place, so a failure part-way leaves the
 * old rows rather than an empty index.
 */
export async function rebuildLibrary(
  libraryPath: string,
  driver: ITagDriver,
  options: Omit<ScanOptions, 'force'> = {},
): Promise<ScanResult> {
  return scanLibrary(libraryPath, driver, { ...options, force: true })
}

export interface ScanOptions {
  force?: boolean
  /** Files looked at so far (scanned or unchanged), of all audio files found. */
  onProgress?: (done: number, total: number) => void
}

/**
 * A job cancel (see jobs.ts) stops between folders and throws
 * CancelledError. Folders done so far stay updated; no rows are removed.
 */
export async function scanLibrary(
  libraryPath: string,
  driver: ITagDriver,
  options: ScanOptions = {}
): Promise<ScanResult> {
  const kind = options.force ? 'Rebuild' : 'Scan'
  log.info('scan', `${kind} started`, { path: libraryPath })
  try {
    const result = await scan(libraryPath, driver, options.force ?? false, options.onProgress)
    const counts = `${result.added} added, ${result.updated} updated, ${result.skipped} unchanged, ${result.removed} removed, ${result.errors} errors`
    log.info('scan', `${kind} finished: ${counts}`, { path: libraryPath, details: { ...result } })
    return result
  } catch (err) {
    // The job runner logs a cancel
    if (!isCancelled(err)) log.error('scan', `${kind} failed: ${(err as Error).message}`, { path: libraryPath, details: errorDetails(err) })
    throw err
  }
}

async function scan(libraryPath: string, driver: ITagDriver, force: boolean, onProgress?: (done: number, total: number) => void): Promise<ScanResult> {
  const signal = currentSignal()
  const stopIfCancelled = () => { if (signal?.aborted) throw new CancelledError() }
  const start = Date.now()
  const db = getDb()
  const cfg = await readConfig()
  const policy = healthPolicy(cfg)
  const wantedStructure = structureWanted(cfg.healthChecks)
  const result: ScanResult = {
    scanned: 0, added: 0, updated: 0, skipped: 0, errors: 0, removed: 0, durationMs: 0,
  }

  await checkLibraryRoot(libraryPath)
  const { files: allFiles, unreadable } = await walkAudioFiles(libraryPath)

  // Group by directory — FLAC batch reads operate per-directory
  const byDir = new Map<string, string[]>()
  for (const f of allFiles) {
    const dir = path.dirname(f)
    if (!byDir.has(dir)) byDir.set(dir, [])
    byDir.get(dir)!.push(f)
  }

  let seen = 0
  onProgress?.(0, allFiles.length)
  for (const [dir, dirFiles] of byDir) {
    stopIfCancelled()
    onProgress?.(seen, allFiles.length)
    seen += dirFiles.length
    // A cover image added or removed changes no audio file: unchanged tracks
    // are brought up to date below too
    const images = await listFolderImages(dir)
    // Stat all files in the directory up front
    const stats = await Promise.all(dirFiles.map(f => fs.stat(f).catch(err => {
      log.warn('scan', `File not scanned: ${(err as Error).message}`, { path: f, details: errorDetails(err) })
      return null
    })))

    // Separate files that need scanning from those that are unchanged
    const toScan: string[] = []
    for (let i = 0; i < dirFiles.length; i++) {
      const stat = stats[i]
      if (!stat) { result.errors++; continue }

      const mtime = Math.floor(stat.mtimeMs / 1000)
      const existing = getTrackByPath(db, dirFiles[i])

      if (!force && existing && existing.file_mtime === mtime) {
        result.skipped++
        if (wantedStructure?.tagFormats) await addTagLayout(existing, policy)
      } else {
        toScan.push(dirFiles[i])
      }
    }

    if (toScan.length === 0) { await refreshFolderCovers(dir, policy, images); continue }

    // Batch read tags, durations, and cover art for all files that need it
    let tagMap: Map<string, TagMap>
    let durationMap: Map<string, string | null>
    let pictureMap: Map<string, number[]>
    const integrityMap = new Map<string, string | null>()
    try {
      const [tags, durations, artResults] = await Promise.all([
        driver.readTagsBatch(toScan),
        driver.readDurationsBatch(toScan),
        Promise.all(toScan.map(async f => [f, await pictureTypesOrWarn(driver, f)] as [string, number[]])),
      ])
      tagMap = tags
      durationMap = durations
      pictureMap = new Map(artResults)
      // Structure checks, one file at a time (an MP3 is read in full)
      for (const f of toScan) {
        stopIfCancelled()
        const stat = stats[dirFiles.indexOf(f)]
        if (!stat) continue
        const existing = getTrackByPath(db, f)
        integrityMap.set(f, await withStructure(f, existing?.integrity_json ?? null, stat.size, Math.floor(stat.mtimeMs / 1000), wantedStructure))
      }
    } catch (err) {
      stopIfCancelled()
      log.error('scan', `Could not scan files in ${path.dirname(toScan[0])}`, { path: path.dirname(toScan[0]), details: errorDetails(err) })
      result.errors += toScan.length
      continue
    }

    // A cancel may have cut the reads short: don't store what they left
    stopIfCancelled()
    // Upsert the whole directory in a single transaction
    db.transaction(() => {
      for (const filePath of toScan) {
        // Unreadable tags were logged by the driver; don't index the file with empty tags
        const tags = tagMap.get(filePath)
        if (!tags) { result.errors++; continue }
        const statIdx = dirFiles.indexOf(filePath)
        const stat = stats[statIdx]
        if (!stat) continue

        const existing = getTrackByPath(db, filePath)
        const isNew = !existing
        const ext = path.extname(filePath).toLowerCase().slice(1)
        const tagsJson = JSON.stringify(tags)
        const duration = durationMap.get(filePath) ?? null
        const integrityJson = integrityMap.get(filePath) ?? existing?.integrity_json ?? null
        const mtime = Math.floor(stat.mtimeMs / 1000)

        upsertTrack(db, {
          path:        filePath,
          format:      ext,
          file_size:      stat.size,
          file_mtime:     mtime,
          file_birthtime: Math.floor((stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs) / 1000),
          first_seen:     firstSeenOf(stat),
          title:          firstStr(tags, 'title'),
          artist:         firstStr(tags, 'artist'),
          albumartist:    firstStr(tags, 'albumartist'),
          album:          firstStr(tags, 'album'),
          tracknumber:    firstStr(tags, 'tracknumber'),
          discnumber:     firstStr(tags, 'discnumber'),
          date:           firstStr(tags, 'date'),
          genre:          firstStr(tags, 'genre'),
          duration,
          tags_json:      tagsJson,
          integrity_json: integrityJson,
          ...healthColumns(tagsJson, pictureMap.get(filePath) ?? [], duration, policy, { json: integrityJson, size: stat.size, mtime }, hasFolderCover(images, firstStr(tags, 'album')), trackIgnores(db, filePath)),
        })

        if (isNew) result.added++
        else result.updated++
        result.scanned++
      }
    })()
    await refreshFolderCovers(dir, policy, images)
  }

  stopIfCancelled()
  onProgress?.(allFiles.length, allFiles.length)
  // Remove DB rows for files that no longer exist on disk. Rows under folders
  // that could not be read are kept: those files may still be there.
  result.removed = removeOrphanedTracks(db, allFiles, unreadable)
  if (unreadable.length) log.warn('scan', `${unreadable.length} folder(s) could not be read; their tracks were kept`, { details: { folders: unreadable.slice(0, 50) } })

  result.durationMs = Date.now() - start
  return result
}

/**
 * After the Fix pipeline has rewritten files, bring their database rows up to
 * date: tags, columns, cover art flag and health. Updating health alone left
 * the stored tags stale, so Tag Audit "Repair" would write the old tags back.
 */
export async function refreshFixedTracks(paths: string[]): Promise<void> {
  for (const filePath of paths) {
    try {
      await rescanFile(filePath, driverFor(filePath))
    } catch (err) {
      // One file failing doesn't stop the others; its row keeps the old tags
      log.warn('library', `Library entry not refreshed: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    }
  }
}

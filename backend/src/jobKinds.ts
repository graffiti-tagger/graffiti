// The long-running operations, each started as a job of the job runner
// (jobs.ts). The routes (routes/) keep their endpoints and SSE streams; this module
// is what runs behind them.
import path from 'path'
import type { Config } from './config.js'
import { startJob, type JobInfo } from './jobs.js'
import { uncancellable } from './cancel.js'
import { processFiles, type ProcessEvent } from './pipeline/process.js'
import { refetchAlbums, type RefetchEvent } from './pipeline/refetchAlbums.js'
import { runReplayGain, libraryReplayGainGroups } from './pipeline/replaygain.js'
import { removeIgnoredTags, type RemoveIgnoredResult } from './pipeline/removeIgnoredTags.js'
import { scanLibrary, rescanFile, refreshFixedTracks, type ScanResult } from './scanner.js'
import { driverFor, TagDrivers } from './drivers/index.js'
import { getDb } from './db.js'
import { errorDetails, log } from './eventLog.js'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export interface Started { job: JobInfo; done: Promise<void> }

/**
 * Processing (inbox) or Fix (library): the pipeline on these files, with
 * each event passed to `send`. A cancel stops between files and ends each
 * file part way with a `cancelled` phase.
 */
export function startProcessRun(kind: 'process' | 'fix', paths: string[], config: Config, send: (event: ProcessEvent) => void): Started {
  const label = kind === 'fix' ? `Fix (${plural(paths.length, 'file')})` : `Processing ${plural(paths.length, 'file')}`
  return startJob({ kind, label, paths, unit: 'files' }, async job => {
    job.progress(0, paths.length)
    const outcomes = { done: 0, review: 0, failed: 0 }
    const count = (event: ProcessEvent) => {
      if ('phase' in event && event.path) {
        if (event.phase === 'done') outcomes.done++
        else if (event.phase === 'needs-review') outcomes.review++
        else if (event.phase === 'error') outcomes.failed++
        job.progress(outcomes.done + outcomes.review + outcomes.failed)
      }
      send(event)
    }
    const where = { path: path.dirname(paths[0]) }
    if (kind === 'fix') log.info('fix', `Fix started for ${paths.length} file(s)`, where)
    try {
      await processFiles(paths, config, count)
      if (kind === 'fix') {
        // Files the run wrote to need their rows refreshed, cancelled or not
        await uncancellable(() => refreshFixedTracks(paths))
        if (!job.signal.aborted) {
          const summary = `Fix finished: ${outcomes.done} done, ${outcomes.review} need review, ${outcomes.failed} failed`
          if (outcomes.failed) log.warn('fix', summary, where)
          else log.info('fix', summary, where)
        }
      }
    } catch (err) {
      if (job.signal.aborted) throw err
      log.error(kind, `${kind === 'fix' ? 'Fix' : 'Processing'} stopped: ${(err as Error).message}`, { details: errorDetails(err) })
      send({ path: '', phase: 'error', error: (err as Error).message })
    }
    return outcomes
  })
}

/** Refetch albums from MusicBrainz. A cancel stops before the next album, or before an album is written. */
export function startRefetchRun(
  paths: string[], config: Config, send: (event: RefetchEvent) => void, dryRun: boolean, minScore?: number,
): Started {
  const label = `${dryRun ? 'Refetch preview' : 'Refetch'} (${plural(paths.length, 'track')})`
  return startJob({ kind: 'refetch', label, paths, access: dryRun ? 'read' : 'write', unit: 'albums' }, async job => {
    try {
      await refetchAlbums(paths, config, send, dryRun, minScore, { onProgress: (done, total) => job.progress(done, total) })
    } catch (err) {
      if (job.signal.aborted) throw err
      send({ path: '', phase: 'album', album: '', status: 'error', message: (err as Error).message })
    }
  })
}

export interface LibraryReplayGainState { failed: number; errors: string[] }

/**
 * ReplayGain for the whole library, or the folders with a track missing it.
 * Returns null when there is nothing to do. rsgain isn't killed on cancel
 * (it writes the files): the run stops before the next folder.
 */
export function startLibraryReplayGain(scope: 'missing' | 'all', config: Config): (Started & { total: number }) | null {
  const rows = getDb().prepare('SELECT path, tags_json FROM tracks').all() as { path: string; tags_json: string }[]
  const byDir = libraryReplayGainGroups(rows, scope)
  const total = [...byDir.values()].reduce((n, g) => n + g.length, 0)
  if (total === 0) return null
  // rsgain writes every file of each folder
  const folders = [...byDir.values()].map(g => path.dirname(g[0]))
  const started = startJob({
    kind: 'replaygain', label: `Library ReplayGain (${scope})`, paths: folders, group: 'library-replaygain', unit: 'files',
  }, async job => {
    const state: LibraryReplayGainState = { failed: 0, errors: [] }
    job.report(state)
    job.progress(0, total)
    log.info('replaygain', `Library ReplayGain started (${scope}): ${total} files`)
    let done = 0
    for (const group of byDir.values()) {
      if (job.signal.aborted) break
      try {
        await runReplayGain(group, config.bins.rsgain, config.replaygainStandard)
        const driver = driverFor(group[0])
        await uncancellable(() => Promise.all(group.map(p => rescanFile(p, driver))))
        done += group.length
      } catch (err: unknown) {
        state.failed += group.length
        if (state.errors.length < 20) state.errors.push(`${path.dirname(group[0])}: ${(err as Error).message}`)
        log.error('replaygain', `ReplayGain failed: ${(err as Error).message}`, { path: path.dirname(group[0]), details: errorDetails(err) })
      }
      job.progress(done)
    }
    if (!job.signal.aborted) {
      const summary = `Library ReplayGain finished: ${done} done, ${state.failed} failed`
      if (state.failed) log.warn('replaygain', summary)
      else log.info('replaygain', summary)
    }
    return state
  })
  return { ...started, total }
}

/** Scan (changed files) or rebuild (every file) the library index. One at a time; stops between folders. */
export function startScan(force: boolean, config: Config): Started {
  const kind = force ? 'rebuild' : 'scan'
  const driver = new TagDrivers(config.bins, { batchFlac: config.batchFlac })
  return startJob({
    kind, label: force ? 'Library rebuild' : 'Library scan', paths: [config.libraryPath], access: 'read',
    group: 'library-index', unit: 'files',
  }, async job => {
    // scanLibrary logs start, finish and failure itself
    const result: ScanResult = await scanLibrary(config.libraryPath, driver, {
      force, onProgress: (done, total) => job.progress(done, total),
    })
    return result
  })
}

/** Removes the ignored tags from these files. Stops between files. */
export function startRemoveIgnoredTags(paths: string[], keys: string[], onProgress: (done: number, total: number, path: string) => void): Started {
  return startJob({ kind: 'remove-ignored-tags', label: 'Remove ignored tags', paths, unit: 'files' }, async job => {
    job.progress(0, paths.length)
    const result: RemoveIgnoredResult = await removeIgnoredTags(paths, keys, (done, total, p) => {
      job.progress(done, total)
      onProgress(done, total, p)
    })
    return result
  })
}

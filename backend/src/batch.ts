import type { Config } from './config.js'
import { processFiles, type ProcessEvent } from './pipeline/process.js'
import { albumGainGroups, runReplayGain } from './pipeline/replaygain.js'
import { promoteFiles } from './pipeline/promote.js'
import { errorDetails, log } from './eventLog.js'
import { configRoots, isSymlinkedOut, SYMLINK_OUTSIDE } from './pathGuard.js'
import { startJob, heldPaths, waitForJob, type JobHandle } from './jobs.js'

// A batch job is a job of the job runner (jobs.ts, kind "batch"), with the
// same id. This module keeps the batch-specific detail that
// GET /api/inbox/batch/:id reports, until the job is dismissed.

export type BatchStage = 'queued' | 'processing' | 'replaygain' | 'promoting' | 'done' | 'error' | 'cancelled'

export interface BatchOptions {
  replaygain: boolean
  promote: boolean
  /** Copy into the library and leave the originals in the inbox, instead of moving. */
  copy?: boolean
}

export interface BatchJob {
  id: string
  stage: BatchStage
  total: number
  processed: number
  ready: number
  needsReview: string[]
  failed: Array<{ path: string; error: string }>
  /** Files left out because another running job already has them. */
  skipped: string[]
  replaygainDone: number
  promoted: number
  /** Files in the library whose original could not be removed from the inbox. */
  warnings: Array<{ path: string; warning: string }>
  /** Album folder images promote left in the inbox, and why. */
  imagesLeft: Array<{ path: string; reason: string }>
  startedAt: number
  finishedAt: number | null
  /** A cancel was asked for and the job is stopping (POST /api/jobs/:id/cancel). */
  cancelling?: boolean
  error?: string
}

const jobs = new Map<string, BatchJob>()

export const waitForBatchJob = (id: string): Promise<void> => waitForJob(id)

export const listBatchJobs = () => [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
export const getBatchJob = (id: string) => jobs.get(id)
export const snapshotJob = (job: BatchJob): BatchJob => ({
  ...job, needsReview: [...job.needsReview], failed: [...job.failed], skipped: [...job.skipped], warnings: [...job.warnings], imagesLeft: [...(job.imagesLeft ?? [])],
})

export function dismissBatchJob(id: string): boolean {
  const job = jobs.get(id)
  if (!job || (job.stage !== 'done' && job.stage !== 'error' && job.stage !== 'cancelled')) return false
  return jobs.delete(id)
}

// Runs detached from the HTTP request, so closing the browser or dialog never interrupts it.
// Tracks needing human review are left in the inbox; everything else is scanned and promoted.
export function startBatchJob(
  paths: string[],
  config: Config,
  opts: BatchOptions,
): BatchJob {
  // Files another running job holds are left out, not processed twice: the
  // watcher and manual batches can be handed the same files, and processing
  // one file in two jobs at once races tag writes and promotes.
  const unique = [...new Set(paths)]
  const held = new Set(heldPaths(unique))
  const mine = unique.filter(p => !held.has(p))
  const job: BatchJob = {
    id: '', stage: 'queued', total: mine.length, processed: 0, ready: 0,
    needsReview: [], failed: [], skipped: unique.filter(p => held.has(p)),
    replaygainDone: 0, promoted: 0, warnings: [], imagesLeft: [], startedAt: Date.now(), finishedAt: null,
  }
  const { job: info } = startJob(
    { kind: 'batch', label: `Batch job (${mine.length} file${mine.length === 1 ? '' : 's'})`, paths: mine, unit: 'files' },
    handle => {
      job.id = handle.id
      handle.signal.addEventListener('abort', () => { job.cancelling = true }, { once: true })
      return run(job, handle, mine, config, opts)
    })
  job.id = info.id
  jobs.set(job.id, job)
  if (job.skipped.length) log.warn('batch', `${job.skipped.length} file(s) skipped: already in another running job`, { details: { job: job.id, skipped: job.skipped } })
  return job
}

async function run(job: BatchJob, handle: JobHandle, paths: string[], config: Config, opts: BatchOptions) {
  log.info('batch', `Job started: ${paths.length} file${paths.length === 1 ? '' : 's'}`, { details: { job: job.id, replaygain: opts.replaygain, promote: opts.promote } })
  const ready: string[] = []
  const { signal } = handle
  handle.progress(0, paths.length)
  try {
    job.stage = 'processing'
    const onEvent = (e: ProcessEvent) => {
      if (!('phase' in e) || !e.path) return
      if (e.phase === 'done') { job.processed++; job.ready++; ready.push(e.path) }
      else if (e.phase === 'needs-review') { job.processed++; job.needsReview.push(e.path) }
      else if (e.phase === 'error') { job.processed++; job.failed.push({ path: e.path, error: e.error ?? 'processing failed' }) }
      handle.progress(job.processed)
    }
    await processFiles(paths, config, onEvent)

    let toPromote = ready
    if (signal.aborted) toPromote = []
    else if (opts.replaygain && ready.length) {
      job.stage = 'replaygain'
      // Album gain over each whole album (its tracks in the folder); only
      // this job's ready files are promoted afterwards (others may still be
      // under review). Other albums in the same folder are not touched.
      const groups = await albumGainGroups(ready)
      const readySet = new Set(ready)
      const roots = configRoots(config)
      toPromote = []
      for (const group of groups) {
        // Cancelled: stop before the next album; files already done stay in the inbox
        if (signal.aborted) { toPromote = []; break }
        const mineInGroup = group.filter(p => readySet.has(p))
        // rsgain writes to every file of the album, including ones not
        // in this job, so not to an album holding symlinks to files elsewhere
        const linked = []
        for (const p of group) if (await isSymlinkedOut(p, roots)) linked.push(p)
        if (linked.length) {
          const error = `ReplayGain: not run, the folder has symlinked files (${SYMLINK_OUTSIDE}): ${linked.map(p => p.replace(/^.*\//, '')).join(', ')}`
          for (const p of mineInGroup) job.failed.push({ path: p, error })
          log.warn('security', error, { path: group[0].replace(/\/[^/]*$/, '') })
          continue
        }
        try {
          await runReplayGain(group, config.bins.rsgain, config.replaygainStandard)
          job.replaygainDone += mineInGroup.length
          toPromote.push(...mineInGroup)
        } catch (err) {
          for (const p of mineInGroup) job.failed.push({ path: p, error: `ReplayGain: ${(err as Error).message}` })
          log.error('replaygain', `ReplayGain failed, so the album was not promoted: ${(err as Error).message}`, { path: group[0] ? group[0].replace(/\/[^/]*$/, '') : null, details: errorDetails(err) })
        }
      }
    }

    if (opts.promote && toPromote.length && !signal.aborted) {
      job.stage = 'promoting'
      const { promoted, errors, warnings, folderImages } = await promoteFiles(toPromote, config, { copy: opts.copy ? toPromote : [] })
      job.promoted = promoted.length
      job.failed.push(...errors)
      job.warnings.push(...warnings)
      job.imagesLeft.push(...folderImages.left)
    }
    job.stage = signal.aborted ? 'cancelled' : 'done'
  } catch (err) {
    if (signal.aborted) job.stage = 'cancelled'
    else {
      job.stage = 'error'
      job.error = (err as Error).message
      log.error('batch', `Job failed: ${job.error}`, { details: { job: job.id, ...errorDetails(err) } })
    }
  } finally {
    job.cancelling = false
    job.finishedAt = Date.now()
    if (job.stage === 'done') {
      const parts = [`${job.promoted} promoted`, `${job.needsReview.length} left for review`, `${job.failed.length} failed`]
      const message = `Job finished: ${parts.join(', ')} (of ${job.total})`
      const details = { job: job.id, needsReview: job.needsReview, failed: job.failed }
      if (job.failed.length) log.error('batch', message, { details })
      else if (job.needsReview.length) log.warn('batch', message, { details })
      else log.info('batch', message, { details: { job: job.id } })
    }
  }
}

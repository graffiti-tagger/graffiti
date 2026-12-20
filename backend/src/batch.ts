import { randomUUID } from 'crypto'
import type { Config } from './config.js'
import { processFiles, type ProcessEvent } from './pipeline/process.js'
import { albumGainGroups, runReplayGain } from './pipeline/replaygain.js'
import { promoteFiles } from './pipeline/promote.js'
import { errorDetails, log } from './eventLog.js'
import { configRoots, isSymlinkedOut, SYMLINK_OUTSIDE } from './pathGuard.js'

export type BatchStage = 'queued' | 'processing' | 'replaygain' | 'promoting' | 'done' | 'error'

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
  startedAt: number
  finishedAt: number | null
  error?: string
}

const jobs = new Map<string, BatchJob>()
const running = new Map<string, Promise<void>>()
// Files held by a running job. The watcher and manual batches can be handed
// the same files; processing one file in two jobs at once races tag writes
// and promotes.
const busy = new Set<string>()

export const waitForBatchJob = (id: string): Promise<void> => running.get(id) ?? Promise.resolve()

export const listBatchJobs = () => [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
export const getBatchJob = (id: string) => jobs.get(id)
export const snapshotJob = (job: BatchJob): BatchJob => ({
  ...job, needsReview: [...job.needsReview], failed: [...job.failed], skipped: [...job.skipped], warnings: [...job.warnings],
})

export function dismissBatchJob(id: string): boolean {
  const job = jobs.get(id)
  if (!job || (job.stage !== 'done' && job.stage !== 'error')) return false
  return jobs.delete(id)
}

// Runs detached from the HTTP request, so closing the browser or dialog never interrupts it.
// Tracks needing human review are left in the inbox; everything else is scanned and promoted.
export function startBatchJob(
  paths: string[],
  config: Config,
  opts: BatchOptions,
): BatchJob {
  const unique = [...new Set(paths)]
  const mine = unique.filter(p => !busy.has(p))
  const job: BatchJob = {
    id: randomUUID(), stage: 'queued', total: mine.length, processed: 0, ready: 0,
    needsReview: [], failed: [], skipped: unique.filter(p => busy.has(p)),
    replaygainDone: 0, promoted: 0, warnings: [], startedAt: Date.now(), finishedAt: null,
  }
  for (const p of mine) busy.add(p)
  jobs.set(job.id, job)
  log.info('batch', `Job started: ${mine.length} file${mine.length === 1 ? '' : 's'}`, { details: { job: job.id, replaygain: opts.replaygain, promote: opts.promote } })
  if (job.skipped.length) log.warn('batch', `${job.skipped.length} file(s) skipped: already in another running job`, { details: { job: job.id, skipped: job.skipped } })
  const p = run(job, mine, config, opts).finally(() => {
    for (const path of mine) busy.delete(path)
    running.delete(job.id)
  })
  running.set(job.id, p)
  return job
}

async function run(job: BatchJob, paths: string[], config: Config, opts: BatchOptions) {
  const ready: string[] = []
  try {
    job.stage = 'processing'
    const onEvent = (e: ProcessEvent) => {
      if (!('phase' in e) || !e.path) return
      if (e.phase === 'done') { job.processed++; job.ready++; ready.push(e.path) }
      else if (e.phase === 'needs-review') { job.processed++; job.needsReview.push(e.path) }
      else if (e.phase === 'error') { job.processed++; job.failed.push({ path: e.path, error: e.error ?? 'processing failed' }) }
    }
    await processFiles(paths, config, onEvent)

    let toPromote = ready
    if (opts.replaygain && ready.length) {
      job.stage = 'replaygain'
      // Scan per album folder so album gain is computed over the whole album
      // Album gain over each whole album folder; only this job's ready files
      // are promoted afterwards (others may still be under review).
      const byDir = await albumGainGroups(ready)
      const readySet = new Set(ready)
      const roots = configRoots(config)
      toPromote = []
      for (const group of byDir.values()) {
        const mineInGroup = group.filter(p => readySet.has(p))
        // rsgain writes to every file of the album folder, including ones not
        // in this job, so not to a folder holding symlinks to files elsewhere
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

    if (opts.promote && toPromote.length) {
      job.stage = 'promoting'
      const { promoted, errors, warnings } = await promoteFiles(toPromote, config, { copy: opts.copy ? toPromote : [] })
      job.promoted = promoted.length
      job.failed.push(...errors)
      job.warnings.push(...warnings)
    }
    job.stage = 'done'
  } catch (err) {
    job.stage = 'error'
    job.error = (err as Error).message
    log.error('batch', `Job failed: ${job.error}`, { details: { job: job.id, ...errorDetails(err) } })
  } finally {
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

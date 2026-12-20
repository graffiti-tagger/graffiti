// The AcoustID submission queue, checked in the background: every 15
// minutes, and once 30 s after startup to pick up submissions from a
// previous session. Once AcoustID has imported a submission, the file gets
// its acoustid_id tag; submissions still pending after 24 hours are dropped.
import { getDb, getPendingSubmissions, resolveSubmissions, updateSubmissionsChecked, removeStaleSubmissions } from './db.js'
import { updateTags } from './tagWriter.js'
import { rescanFile } from './scanner.js'
import { driverFor } from './drivers/index.js'
import { getSubmissionStatus } from './pipeline/acoustid.js'
import { ACOUSTID_APP_KEY } from './constants.js'
import { currentSignal } from './cancel.js'
import { startJob, JobConflictError } from './jobs.js'
import { errorDetails, log } from './eventLog.js'

const ACOUSTID_POLL_INTERVAL = 15 * 60 * 1000
const ACOUSTID_BATCH_SIZE = 10

async function pollAcoustIDQueue() {
  const db = getDb()
  const removed = removeStaleSubmissions(db)
  if (removed > 0) log.info('acoustid', `Dropped ${removed} AcoustID submission(s) still pending after 24 hours`)

  const pending = getPendingSubmissions(db)
  if (pending.length === 0) return
  log.debug('acoustid', `Checking ${pending.length} pending AcoustID submission(s)`)

  for (let i = 0; i < pending.length; i += ACOUSTID_BATCH_SIZE) {
    if (currentSignal()?.aborted) return
    const batch = pending.slice(i, i + ACOUSTID_BATCH_SIZE)
    const batchIds = batch.map(r => r.submission_id)
    try {
      const statuses = await getSubmissionStatus(batchIds, ACOUSTID_APP_KEY)
      updateSubmissionsChecked(db, batchIds)

      const resolved: number[] = []
      for (const status of statuses) {
        const row = batch.find(r => r.submission_id === status.id)
        if (!row) continue
        if (status.status === 'imported' && status.acoustidId) {
          try {
            await updateTags(row.path, { acoustid_id: status.acoustidId }, { source: 'acoustid', reason: 'AcoustID ID written' })
            await rescanFile(row.path, driverFor(row.path))
          } catch (err) {
            log.warn('acoustid', `Could not write the AcoustID tag: ${(err as Error).message}`, { path: row.path })
          }
          resolved.push(status.id)
        } else if (status.status === 'error') {
          log.warn('acoustid', 'AcoustID rejected the fingerprint submission; removed from the queue', { path: row.path, details: { submission: status.id } })
          resolved.push(status.id)
        }
      }
      if (resolved.length > 0) resolveSubmissions(db, resolved)
    } catch (err) {
      log.warn('acoustid', `AcoustID submission status check failed: ${(err as Error).message}`)
    }
  }
}

// Each check is a job, so it shows in GET /api/jobs and can be cancelled.
// When another job holds one of the files, the check waits for the next round.
function runAcoustIDCheck() {
  const pending = getPendingSubmissions(getDb())
  try {
    startJob({ kind: 'acoustid', label: 'AcoustID submission check', paths: pending.map(r => r.path), unit: 'submissions' }, async job => {
      job.progress(0, pending.length)
      await pollAcoustIDQueue().catch(err => log.warn('acoustid', `AcoustID queue check failed: ${err.message}`, { details: errorDetails(err) }))
      job.progress(pending.length)
    })
  } catch (err) {
    if (!(err instanceof JobConflictError)) throw err
    log.debug('acoustid', `AcoustID submission check postponed: ${err.message}`)
  }
}

export function startAcoustIDQueueChecks(): void {
  setInterval(runAcoustIDCheck, ACOUSTID_POLL_INTERVAL)
  setTimeout(runAcoustIDCheck, 30_000)
}

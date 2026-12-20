// Long-running jobs on the server (see backend/src/jobs.ts): finding one,
// cancelling it, and the line that says how a cancelled job ended.
import { getJSON, sendJSON } from '../lib/api.js'

export const isRunningJob = job => job?.status === 'running' || job?.status === 'cancelling'

export function cancelJob(id) {
  return sendJSON(`/api/jobs/${encodeURIComponent(id)}/cancel`, 'POST')
}

export function getJob(id) {
  return getJSON(`/api/jobs/${encodeURIComponent(id)}`)
}

/** The newest running job of this kind, or null. */
export async function findRunningJob(kind) {
  const jobs = await getJSON('/api/jobs')
  return (Array.isArray(jobs) ? jobs : []).find(j => j.kind === kind && isRunningJob(j)) ?? null
}

/** "Cancelled after 3 of 10 files". `unit` overrides the job's own. */
export function cancelledText(job, unit = job?.unit) {
  const done = job?.done ?? 0
  const total = job?.total ?? 0
  const u = unit && unit !== 'items' ? ` ${unit}` : ''
  return `Cancelled after ${done} of ${total}${u}`
}

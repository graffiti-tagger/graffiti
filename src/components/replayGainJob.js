// ReplayGain on an album, as a background job (POST answers 202; the job
// runs rsgain). Album pages, Health and the Fix dialog all start it here, so
// each knows when the album's ReplayGain is already running (useJobBusy).
import { jobClient } from '../lib/jobClient.js'

const dirOf = p => p.slice(0, p.lastIndexOf('/'))

/** The tag of an album's ReplayGain job: its folder. */
export const replayGainTag = paths => `replaygain:${paths.length ? dirOf(paths[0]) : ''}`

/**
 * Runs ReplayGain on these files and resolves when it has finished (throws
 * when it failed or was cancelled). The page can be left meanwhile: the job
 * shows in the top bar's job list.
 */
export function runReplayGainJob(paths, { endpoint = '/api/library/replaygain', client = jobClient, ...opts } = {}) {
  return client.run(endpoint, { paths }, { tag: replayGainTag(paths), ...opts })
}

/** The toast for a ReplayGain run that did not finish: [message, tone]. */
export function replayGainProblem(err, name = '') {
  const what = name ? `ReplayGain on ${name}` : 'ReplayGain'
  if (err?.cancelled) return [`${what}: ${err.message}`, 'warn']
  // Refused at start: a job already has these files
  if (err?.status === 409) return [`${what} is already running${err.body?.job?.label ? ` (${err.body.job.label})` : ''}.`, 'warn']
  return [`${what} failed: ${err?.message ?? 'unknown error'}`, 'error']
}

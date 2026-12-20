// ReplayGain on an album, as a background job (POST answers 202; the job
// runs rsgain). Album pages, Health and the Fix dialog all start it here, so
// each knows when the album's ReplayGain is already running (useJobBusy).
import { jobClient } from '../lib/jobClient.js'

const dirOf = p => p.slice(0, p.lastIndexOf('/'))

/** The tag of an album's ReplayGain job: its folder. */
export const replayGainTag = paths => `replaygain:${paths.length ? dirOf(paths[0]) : ''}`

/**
 * Runs ReplayGain on these files and resolves with the job's result when it
 * has finished (throws when it failed or was cancelled). The page can be
 * left meanwhile: the job shows in the top bar's job list.
 *
 * `album: true` when fixing an album (Health, Fix, the album page): the
 * server runs rsgain once over every track Health counts as the album,
 * whatever its folder or release ID, and warns if the gain still differs.
 * Without it the files are split into albums by folder, album tags and
 * release ID, as for the inbox.
 */
export function runReplayGainJob(paths, { endpoint = '/api/library/replaygain', client = jobClient, album = false, ...opts } = {}) {
  return client.run(endpoint, { paths, ...(album ? { album: true } : {}) }, { tag: replayGainTag(paths), ...opts })
}

/** The toast for a finished ReplayGain run on `count` tracks: [message, tone]; the job's warning when it has one. */
export function replayGainOutcome(result, count, name = '') {
  if (result?.warning) return [`ReplayGain${name ? ` on ${name}` : ''}: ${result.warning}`, 'warn']
  return [`ReplayGain written to ${count} track${count !== 1 ? 's' : ''}${name ? ` of ${name}` : ''}`, 'success']
}

/** The toast for a ReplayGain run that did not finish: [message, tone]. */
export function replayGainProblem(err, name = '') {
  const what = name ? `ReplayGain on ${name}` : 'ReplayGain'
  if (err?.cancelled) return [`${what}: ${err.message}`, 'warn']
  // Refused at start: a job already has these files
  if (err?.status === 409) return [`${what} is already running${err.body?.job?.label ? ` (${err.body.job.label})` : ''}.`, 'warn']
  return [`${what} failed: ${err?.message ?? 'unknown error'}`, 'error']
}

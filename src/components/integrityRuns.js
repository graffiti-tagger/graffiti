// Integrity checks in the UI: what a check costs, what a library run would
// take (GET /api/integrity/runs gives the plan), and how far a running one
// has got. Costly checks must look costly before and while they run.

/** Badge colours by cost tier: fast (no real cost), slow (CPU and disk), network (an outside service). */
export const COST_TONE = { fast: 'var(--green)', slow: 'var(--yellow)', network: 'var(--pink)' }
export const COST_WORD = { fast: 'Fast', slow: 'Slow', network: 'Network' }

/** Severity words, for integrity issues. */
export const SEVERITY_WORD = { error: 'Damaged', warning: 'Warning', info: 'Info' }

const n = x => Number(x).toLocaleString('en-US')

/** Seconds as short text: "40 s", "12 min", "4 h 40 min", "2 d 3 h". */
export function durationText(sec) {
  const s = Math.max(0, Math.round(sec))
  if (s < 90) return `${Math.max(1, s)} s`
  const min = Math.round(s / 60)
  if (min < 90) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`
  const d = Math.floor(h / 24)
  return `${d} d${h % 24 ? ` ${h % 24} h` : ''}`
}

/** A low–high range of seconds as text; one value when they round the same. */
export function rangeText([low, high]) {
  const a = durationText(low)
  const b = durationText(high)
  return a === b ? `about ${a}` : `about ${a}–${b}`
}

const unitWord = (plan, count) => {
  const one = plan.unit === 'albums' ? 'album' : 'track'
  return `${n(count)} ${one}${count === 1 ? '' : 's'}`
}

/**
 * What starting a run would take for this library, as lines for the
 * confirmation: what is checked, the per-item cost or the requests at the
 * rate limit, and the total time.
 */
export function estimateLines(plan) {
  const lines = []
  const skip = plan.checked ? ` (${unitWord(plan, plan.checked)} already checked and unchanged are skipped)` : ''
  lines.push(`${unitWord(plan, plan.pending)} to check${plan.unit === 'albums' ? `, ${n(plan.pendingTracks)} tracks` : ''}${skip}.`)
  if (plan.service) {
    lines.push(`${n(plan.requests)} ${plan.service} request${plan.requests === 1 ? '' : 's'} at ${plan.ratePerSec} per second.`)
  } else if (plan.secPerItem) {
    lines.push(`${plan.secPerItem[0]}–${plan.secPerItem[1]} s per ${plan.unit === 'albums' ? 'album' : 'track'}, reading every file in full.`)
  }
  lines.push(`Estimated time: ${rangeText(plan.estimateSec)}.`)
  return lines
}

/** Whether a run is costly enough to say so loudly: over 10 minutes, or any network use. */
export const isCostly = plan => Boolean(plan.service) || plan.estimateSec[1] > 600

export const isActive = job => job?.status === 'running' || job?.status === 'cancelling'

/** Seconds left from the rate so far; null until one item is done. */
export function etaSeconds(job, now = Date.now()) {
  if (!job || !job.done || !job.total || job.done >= job.total) return null
  const elapsed = (now - job.startedAt) / 1000
  return (elapsed / job.done) * (job.total - job.done)
}

/** "120 of 3,600 tracks · about 40 min left". */
export function progressText(job, now = Date.now()) {
  const unit = job.unit && job.unit !== 'items' ? ` ${job.unit}` : ''
  const parts = [`${n(job.done)} of ${n(job.total)}${unit}`]
  if (job.status === 'cancelling') parts.push('cancelling')
  else {
    const eta = etaSeconds(job, now)
    parts.push(eta === null ? 'working out the time left' : `about ${durationText(eta)} left`)
  }
  return parts.join(' · ')
}

/** How a finished run ended, for its status line. */
export function finishedText(job) {
  const unit = job.unit && job.unit !== 'items' ? ` ${job.unit}` : ''
  const problems = job.result?.problems ?? 0
  const failed = job.result?.failed ?? 0
  if (job.status === 'cancelled') return `Cancelled after ${n(job.done)} of ${n(job.total)}${unit}. Start it again to carry on.`
  if (job.status === 'failed') return `Stopped: ${job.error ?? 'failed'}`
  return `Done: ${n(job.done)}${unit} checked, ${n(problems)} problem${problems === 1 ? '' : 's'}${failed ? `, ${n(failed)} not checked` : ''}.`
}

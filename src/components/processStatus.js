// Per-file and overall status for the process panel, derived from the steps
// and phase the backend streams, so the badge, the album header and the
// summary always agree.

export const PIPELINE_STEPS = [
  { id: 'integrity',   label: 'File integrity'  },
  { id: 'audio',       label: 'Audio stream'    },
  { id: 'fingerprint', label: 'Fingerprint'     },
  { id: 'acoustid',    label: 'AcoustID'        },
  { id: 'duplicate',   label: 'Duplicate check' },
  { id: 'musicbrainz', label: 'MusicBrainz'     },
  { id: 'tags',        label: 'Tag quality'     },
  { id: 'art',         label: 'Cover art'       },
]

export function blankFileStatus() {
  return {
    phase: 'idle',
    steps: Object.fromEntries(PIPELINE_STEPS.map(s => [s.id, { status: 'pending', message: null, detail: null }])),
    result: null,
  }
}

const stopRunningSteps = steps => Object.fromEntries(Object.entries(steps)
  .map(([id, s]) => [id, s.status === 'running' ? { ...s, status: 'skipped' } : s]))

/** One file's status after an event from the process stream. */
export function applyProcessEvent(fs, event) {
  let next = fs
  if (event.step) {
    next = {
      ...next,
      steps: { ...next.steps, [event.step]: { status: event.status, message: event.message ?? null, detail: event.detail ?? null } },
    }
  }
  // Cancelled before it finished: back to idle, so it can be processed again
  if (event.phase === 'cancelled') return cancelFile(next)
  if (event.phase) {
    next = { ...next, phase: event.phase, result: event.result ?? null, reason: event.reason ?? null }
    if (event.phase === 'error') {
      next = { ...next, error: event.error ?? 'Processing failed', errorDetail: event.detail ?? null, steps: stopRunningSteps(next.steps) }
    } else {
      next = { ...next, error: null, errorDetail: null }
    }
  }
  return next
}

/** A file whose run was cancelled before it finished: idle again, with a note. */
export function cancelFile(fs) {
  return { ...fs, phase: 'idle', result: null, error: null, errorDetail: null, note: 'Cancelled before this file finished', steps: stopRunningSteps(fs.steps ?? {}) }
}

/** Marks a file failed outside the stream (network error, promote refused). */
export function failFile(fs, error, detail = null) {
  return { ...fs, phase: 'error', error, errorDetail: detail, steps: stopRunningSteps(fs.steps ?? {}) }
}

const READY_PHASES = new Set(['done', 'tagged', 'rg-done', 'promoted'])

/** 'idle' | 'running' | 'failed' | 'review' | 'ready' */
export function fileOutcome(fs) {
  if (!fs) return 'idle'
  if (fs.phase === 'error' || Object.values(fs.steps ?? {}).some(s => s.status === 'error')) return 'failed'
  if (fs.phase === 'running') return 'running'
  if (fs.phase === 'needs-review') return 'review'
  if (READY_PHASES.has(fs.phase)) return 'ready'
  return 'idle'
}

const READY_LABEL = { done: 'READY', tagged: 'TAGGED', 'rg-done': 'RG DONE', promoted: 'PROMOTED' }

/** The badge for a file row: { label, tone } with tone one of idle, running, ok, warn, error. */
export function statusBadge(fs) {
  switch (fileOutcome(fs)) {
    case 'failed':  return { label: 'FAILED', tone: 'error' }
    case 'review':  return { label: 'REVIEW', tone: 'warn' }
    case 'running': return { label: '…', tone: 'running' }
    case 'ready':   return { label: READY_LABEL[fs.phase] ?? 'READY', tone: 'ok' }
    default:        return { label: 'IDLE', tone: 'idle' }
  }
}

/** Counts of each outcome, and a line such as "2 ready · 1 needs review · 1 failed". */
export function summarizeOutcomes(statuses) {
  const counts = { idle: 0, running: 0, ready: 0, review: 0, failed: 0 }
  for (const fs of statuses) counts[fileOutcome(fs)]++
  const parts = []
  if (counts.running) parts.push(`${counts.running} running`)
  if (counts.ready) parts.push(`${counts.ready} ready`)
  if (counts.review) parts.push(`${counts.review} ${counts.review === 1 ? 'needs' : 'need'} review`)
  if (counts.failed) parts.push(`${counts.failed} failed`)
  return { ...counts, text: parts.join(' · ') }
}

const MAX_MESSAGE = 100

/**
 * The message to show for a step, and the detail behind it. A message with
 * no detail that is long or spans lines (raw tool output from an older
 * backend) is cut to its first line, and the whole text becomes the detail.
 */
export function stepText(step) {
  const message = step?.message ?? null
  const detail = step?.detail ?? null
  if (!message || detail) return { message, detail }
  const firstLine = message.split('\n')[0].trim()
  if (firstLine === message && message.length <= MAX_MESSAGE) return { message, detail: null }
  const short = firstLine.length > MAX_MESSAGE ? `${firstLine.slice(0, MAX_MESSAGE - 1)}…` : firstLine
  return { message: short, detail: message }
}

/**
 * A file's tag health score, as the backend worked it out from the mandatory
 * tags in Settings (backend/src/pipeline/health.ts). null when it has none.
 */
export function resultHealth(result) {
  return typeof result?.health === 'number' ? result.health : null
}

/** A file's result once a release's tags are written: no tags missing, and its score with them. */
export function acceptedResult(result) {
  if (!result) return result
  return { ...result, tagIssues: [], health: result.healthOnceTagged ?? result.health }
}

/**
 * A file after art was fetched for its accepted match (POST
 * /api/art/fetch-missing): the art step is done when art was added, or says
 * the archive has none. A file that already had art is unchanged.
 */
export function withAcceptedArt(fs, outcome, path) {
  if (!fs || !outcome) return fs
  if (outcome.added?.includes(path)) {
    return { ...fs, steps: { ...fs.steps, art: { status: 'ok', message: 'Added for the accepted release', detail: null } }, result: fs.result && { ...fs.result, artPresent: true } }
  }
  if (outcome.notFound && !outcome.had?.includes(path)) {
    return { ...fs, steps: { ...fs.steps, art: { status: 'warn', message: 'The Cover Art Archive has no art for this release', detail: null } } }
  }
  return fs
}

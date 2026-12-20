import React from 'react'
import { Link } from 'react-router-dom'
import CancelJobButton from './CancelJobButton.jsx'
import { isActiveJob, jobProgressText } from '../lib/jobClient.js'
import { useJobs } from '../hooks/useJobs.js'
import { useIsMobile } from '../hooks/useBreakpoint.js'

// How the long actions show their progress:
// - JobBar: one job's label, a bar and "n of N", with Cancel.
// - BusyOverlay: covers a dialog while an action that has to finish first
//   runs there, saying what is happening.
// - RunningJobs: the jobs running now and the last few that finished (Health).
// - JobIndicator: a small button in the top bar while jobs run, opening RunningJobs.

const pct = job => job?.total ? Math.min(100, Math.round(((job.done ?? 0) / job.total) * 100)) : null

export function JobBar({ job, label = job?.label, cancel = true }) {
  const p = pct(job)
  const active = isActiveJob(job)
  const text = active ? jobProgressText(job) : finishedText(job)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }} title={label}>{label}</span>
        {!active && <span title={job?.warning || undefined} style={{ color: job?.status === 'failed' ? 'var(--pink)' : job?.warning ? 'var(--yellow)' : 'var(--ink-3)', fontSize: 11, flexShrink: 0 }}>{text}</span>}
        {active && cancel && job?.id && <CancelJobButton key={job.id} jobId={job.id} cancelling={job.status === 'cancelling'} />}
      </div>
      {active && (
        <>
          <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={job.total || undefined} aria-valuenow={job.total ? job.done : undefined}
            aria-valuetext={text}
            style={{ height: 4, background: 'var(--bg-3)', position: 'relative', overflow: 'hidden' }}>
            <div style={{ position: 'absolute', inset: 0, width: p == null ? '30%' : `${p}%`, background: 'var(--cyan)', transition: 'width 0.2s' }} />
          </div>
          <span style={{ color: 'var(--ink-3)', fontSize: 11 }}>{text}</span>
        </>
      )}
      {!active && job?.warning && <span style={{ color: 'var(--ink-3)', fontSize: 11 }}>{job.warning}</span>}
    </div>
  )
}

function finishedText(job) {
  if (!job) return ''
  if (job.status === 'failed') return 'Failed'
  if (job.status === 'cancelled') return `Cancelled (${job.done ?? 0} of ${job.total ?? 0})`
  // Finished, but did not fully do what it was for (the warning says why)
  if (job.warning) return 'Done, with a warning'
  return 'Done'
}

/**
 * Covers its positioned parent (a dialog) while an action runs that the
 * dialog has to wait for. `title` says what is happening; `job` gives n of N
 * and Cancel when there is a server job; without one, `done`/`total` can
 * give the count.
 */
export function BusyOverlay({ title, job, done, total, unit = '', onCancel }) {
  const ref = React.useRef(null)
  React.useEffect(() => { ref.current?.focus() }, [])
  const count = job ? jobProgressText(job) : total ? `${done ?? 0} of ${total}${unit ? ` ${unit}` : ''}` : ''
  return (
    <div style={{
      position: 'absolute', inset: 0, zIndex: 5, background: 'color-mix(in oklab, var(--bg-0) 82%, transparent)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
    }}>
      <div ref={ref} tabIndex={-1} role="status" aria-live="polite" style={{
        background: 'var(--bg-1)', border: '1.5px solid var(--line)', padding: 16, minWidth: 240, maxWidth: 420,
        display: 'flex', flexDirection: 'column', gap: 10, outline: 'none',
      }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{title}</div>
        {job ? <JobBar job={job} label={job.label ?? title} cancel={!onCancel} /> : count && <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{count}</div>}
        {onCancel && <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  )
}

const RECENT_MS = 10 * 60 * 1000

/** Jobs running now, then those that finished in the last few minutes (up to `recent`). */
export function RunningJobs({ recent = 3, empty = 'Nothing is running.' }) {
  const jobs = useJobs()
  const active = jobs.filter(isActiveJob)
  const now = Date.now()
  const finished = jobs.filter(j => !isActiveJob(j) && j.finishedAt && now - j.finishedAt < RECENT_MS).slice(0, recent)
  if (!active.length && !finished.length) return empty ? <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{empty}</div> : null
  return (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
      {[...active, ...finished].map(j => (
        <li key={j.id} title={j.error || undefined} style={{ color: j.status === 'failed' ? 'var(--pink)' : undefined }}><JobBar job={j} /></li>
      ))}
    </ul>
  )
}

/** The Health page's panel of jobs: shown while something runs or has just finished. */
export function JobsPanel({ style }) {
  const jobs = useJobs()
  const now = Date.now()
  if (!jobs.some(j => isActiveJob(j) || (j.finishedAt && now - j.finishedAt < RECENT_MS))) return null
  return (
    <div className="panel" style={style}>
      <div className="panel-hd"><span className="title" id="running-jobs">Jobs</span></div>
      <div style={{ padding: '12px 14px' }} aria-labelledby="running-jobs"><RunningJobs /></div>
    </div>
  )
}

/** Top bar: how many jobs run, opening the list. Hidden when nothing runs. */
export function JobIndicator() {
  const jobs = useJobs()
  const isMobile = useIsMobile()
  const [open, setOpen] = React.useState(false)
  const panel = React.useRef(null)
  const active = jobs.filter(isActiveJob)
  React.useEffect(() => {
    if (!open) return
    const close = e => { if (!panel.current?.parentElement?.contains(e.target)) setOpen(false) }
    const esc = e => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', esc) }
  }, [open])
  if (!active.length && !open) return null
  const text = `${active.length} running`
  return (
    <span style={{ position: 'relative' }}>
      <button type="button" className="btn sm" aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(o => !o)}
        title={active.map(j => `${j.label}: ${jobProgressText(j)}`).join('\n')}
        style={{ fontSize: 11, padding: '4px 10px', minHeight: 32, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <span aria-hidden="true" className="gt-spin" style={{ color: 'var(--cyan)' }}>↻</span>
        <span>{text}</span>
      </button>
      {open && (
        <div ref={panel} role="dialog" aria-label="Running jobs" style={{
          ...(isMobile ? { position: 'fixed', left: 8, right: 8, top: 56 } : { position: 'absolute', right: 0, top: 'calc(100% + 6px)', width: 360 }),
          zIndex: 300, maxHeight: '70dvh', overflowY: 'auto',
          background: 'var(--bg-1)', border: '1.5px solid var(--line)', boxShadow: '3px 3px 0 var(--pink)', padding: 12,
          display: 'flex', flexDirection: 'column', gap: 12,
        }}>
          <RunningJobs />
          <div style={{ display: 'flex', gap: 16, fontSize: 12 }}>
            <Link to="/health" onClick={() => setOpen(false)} style={{ color: 'var(--cyan)' }}>Health</Link>
            <Link to="/events" onClick={() => setOpen(false)} style={{ color: 'var(--cyan)' }}>Event log</Link>
          </div>
        </div>
      )}
    </span>
  )
}

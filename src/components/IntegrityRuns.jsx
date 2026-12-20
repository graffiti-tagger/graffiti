import React from 'react'
import { useNavigate } from 'react-router-dom'
import CancelJobButton from './CancelJobButton.jsx'
import { getJSON, sendJSON, errorMessage } from '../lib/api.js'
import { COST_TONE, estimateLines, finishedText, isActive, isCostly, progressText, rangeText } from './integrityRuns.js'

// The integrity checks that run over the whole library, on the Health page.
// None runs on its own: each shows its cost, and starting one shows what it
// would take for this library and asks first. While it runs: progress, time
// left and Cancel. Its start, problems and finish go to the event log.

const refreshLibrary = () => window.dispatchEvent(new CustomEvent('gt:library-refresh'))

export const CostBadge = ({ cost, style }) => cost ? (
  <span title={cost.text} style={{
    display: 'inline-block', padding: '1px 7px', fontSize: 11, lineHeight: 1.5, whiteSpace: 'normal',
    border: `1px solid ${COST_TONE[cost.tier]}`, color: COST_TONE[cost.tier], ...style,
  }}>
    {cost.text}
  </span>
) : null

function ConfirmRun({ plan, onCancel, onStart, starting }) {
  const startRef = React.useRef(null)
  React.useEffect(() => {
    const previous = document.activeElement
    startRef.current?.focus()
    const onKey = e => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); previous?.focus?.() }
  }, [onCancel])
  const costly = isCostly(plan)
  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={onCancel}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="run-confirm-title" aria-describedby="run-confirm-body" onClick={e => e.stopPropagation()}
        style={{ background: 'var(--bg-1)', border: '1.5px solid var(--line)', padding: 20, maxWidth: 480, width: '100%' }}>
        <h2 id="run-confirm-title" style={{ margin: '0 0 10px', fontFamily: 'var(--f-display)', fontSize: 18 }}>Run {plan.label}?</h2>
        <div id="run-confirm-body" style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
          <CostBadge cost={plan.cost} style={{ marginBottom: 10 }} />
          <ul style={{ margin: '8px 0', paddingLeft: 18 }}>
            {estimateLines(plan).map(line => <li key={line}>{line}</li>)}
          </ul>
          {costly && (
            <p style={{ margin: '8px 0 0', color: COST_TONE[plan.cost.tier] }}>
              {plan.service
                ? `This sends ${plan.requests.toLocaleString('en-US')} requests to ${plan.service}, spaced to its rate limit.`
                : 'This keeps the CPU and disk busy for a long time.'}
              {' '}You can cancel at any time; checked {plan.unit} keep their results and the next run carries on.
            </p>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
          <button ref={startRef} type="button" className="btn primary" disabled={starting} onClick={onStart}>
            {starting ? 'Starting…' : `Start (${rangeText(plan.estimateSec)})`}
          </button>
        </div>
      </div>
    </div>
  )
}

function RunRow({ plan, now, onConfirm }) {
  const navigate = useNavigate()
  const job = plan.job
  const active = isActive(job)
  const pct = active && job.total ? Math.round((job.done / job.total) * 100) : 0
  return (
    <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{plan.label}</div>
          <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>
            {plan.enabled
              ? `${plan.checks.filter(c => c.enabled).map(c => c.label).join(', ')}. ${plan.pending.toLocaleString('en-US')} ${plan.unit} to check.`
              : <>Off. Turn on {plan.checks.map(c => c.label).join(' or ')} in{' '}
                <button type="button" className="text-btn" style={{ color: 'var(--cyan)', fontSize: 12, textDecoration: 'underline' }}
                  onClick={() => navigate('/settings', { state: { section: 'tags' } })}>Settings → Tags</button>.</>}
          </div>
          <CostBadge cost={plan.cost} style={{ marginTop: 6 }} />
        </div>
        <div style={{ flexShrink: 0 }}>
          {active
            ? <CancelJobButton key={job.id} jobId={job.id} cancelling={job.status === 'cancelling'} />
            : <button type="button" className="btn sm" disabled={!plan.enabled || plan.pending === 0} onClick={() => onConfirm(plan)}
                title={!plan.enabled ? 'Turned off in Settings → Tags' : plan.pending === 0 ? `No ${plan.unit} left to check` : undefined}>Run…</button>}
        </div>
      </div>
      {active && (
        <div role="status" aria-live="polite" style={{ fontSize: 12, color: 'var(--ink-2)' }}>
          <div aria-hidden="true" style={{ height: 6, background: 'var(--bg-3)', margin: '2px 0 4px' }}>
            <div style={{ height: '100%', width: `${pct}%`, background: COST_TONE[plan.cost.tier] }} />
          </div>
          Running: {progressText(job, now)}
          {job.result?.problems ? ` · ${job.result.problems} problem${job.result.problems === 1 ? '' : 's'} so far` : ''}
        </div>
      )}
      {!active && job && (
        <div role="status" style={{ fontSize: 12, color: job.status === 'done' && !job.result?.problems ? 'var(--green)' : 'var(--yellow)' }}>
          {finishedText(job)}
        </div>
      )}
    </div>
  )
}

export default function IntegrityRuns() {
  const [runs, setRuns] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [confirm, setConfirm] = React.useState(null)
  const [starting, setStarting] = React.useState(false)
  const [now, setNow] = React.useState(Date.now())
  const wasActive = React.useRef(false)

  const load = React.useCallback(async () => {
    try {
      const data = await getJSON('/api/integrity/runs')
      setRuns(data.runs)
      setError(null)
      setNow(Date.now())
      const active = data.runs.some(r => isActive(r.job))
      // A run finished: Health shows its results
      if (wasActive.current && !active) refreshLibrary()
      wasActive.current = active
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  React.useEffect(() => { load() }, [load])
  const anyActive = runs?.some(r => isActive(r.job))
  React.useEffect(() => {
    if (!anyActive) return
    const id = setInterval(load, 2000)
    return () => clearInterval(id)
  }, [anyActive, load])

  const start = async () => {
    setStarting(true)
    try {
      await sendJSON(`/api/integrity/runs/${confirm.id}`, 'POST', { confirmed: true })
      setConfirm(null)
      await load()
    } catch (e) {
      setError(errorMessage(e))
      setConfirm(null)
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="panel" style={{ marginBottom: 14 }}>
      <div className="panel-hd">
        <span className="title" id="integrity-runs">Integrity checks</span>
        <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>On the whole library, when you start them</span>
      </div>
      {error && <div role="alert" style={{ padding: '10px 14px', fontSize: 12, color: 'var(--pink)' }}>{error}</div>}
      {!runs && !error && <div style={{ padding: '10px 14px', fontSize: 12, color: 'var(--ink-4)' }}>Loading…</div>}
      {runs?.map(plan => <RunRow key={plan.id} plan={plan} now={now} onConfirm={setConfirm} />)}
      {confirm && <ConfirmRun plan={confirm} starting={starting} onCancel={() => setConfirm(null)} onStart={start} />}
    </div>
  )
}

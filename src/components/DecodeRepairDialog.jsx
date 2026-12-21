import React from 'react'
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import { jobClient } from '../lib/jobClient.js'
import { BusyOverlay } from './JobProgress.jsx'
import { previewRepair, repairOutcome, runRepair, salvageWarning } from './decodeRepair.js'

// ─── DecodeRepairDialog ───────────────────────────────────────────────────────
//
// Repair (lossless) or salvage (loses audio) of FLAC files the full decode
// flagged. The preview reads each file and lists what will change, what is
// not kept and, for a salvage, how much audio is lost and where. Nothing
// changes until the user confirms; a salvage also needs its loss ticked.
// The repair runs as a job, as previewed: a file changed since is refused.
//
// Props:
//   paths     string[]              — the files
//   mode      'lossless'|'salvage'
//   onChanged () => void            — after files were repaired
//   onClose   () => void

const name = p => p.split(/[\\/]/).pop() ?? p

function FilePlan({ plan }) {
  return (
    <li style={{ border: '1.5px solid var(--line)', background: 'var(--bg-1)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
      <span className="mono" style={{ overflowWrap: 'anywhere', fontWeight: 600 }}>{name(plan.path)}</span>
      {plan.refused
        ? <span role="note" style={{ color: 'var(--pink)' }}>Not changed: {plan.refused}</span>
        : (
          <>
            {plan.loss && <span role="note" style={{ color: 'var(--yellow)' }}>Audio lost: {plan.loss.text}</span>}
            {plan.originalKept && plan.mode !== 'salvage' && (
              <span role="note" style={{ color: 'var(--ink-3)' }}>The metadata is rewritten, so the original is kept in the holding folder either way.</span>
            )}
            <ul style={{ margin: 0, paddingLeft: 18 }}>{plan.changes.map(c => <li key={c}>{c}</li>)}</ul>
            {plan.kept?.length > 0 && (
              <div style={{ color: 'var(--ink-3)' }}>
                Kept as they are:
                <ul style={{ margin: 0, paddingLeft: 18 }}>{plan.kept.map(k => <li key={k}>{k}</li>)}</ul>
              </div>
            )}
            {plan.dropped.length > 0 && (
              <div style={{ color: 'var(--yellow)' }}>
                Not kept:
                <ul style={{ margin: 0, paddingLeft: 18 }}>{plan.dropped.map(d => <li key={d}>{d}</li>)}</ul>
              </div>
            )}
          </>
        )}
    </li>
  )
}

const DecodeRepairDialog = ({ paths, mode, onChanged, onClose }) => {
  const salvage = mode === 'salvage'
  const [plans, setPlans] = React.useState(null) // null = loading
  const [loadError, setLoadError] = React.useState(null)
  const [keepOriginal, setKeepOriginal] = React.useState(true)
  const [accepted, setAccepted] = React.useState(false)
  const [job, setJob] = React.useState(null)
  const [running, setRunning] = React.useState(false)
  const [done, setDone] = React.useState(null)

  const load = React.useCallback(() => {
    setLoadError(null)
    setPlans(null)
    previewRepair(sendJSON, paths, mode).then(setPlans, e => setLoadError(errorMessage(e)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  React.useEffect(() => { load() }, [load])

  const ok = (plans ?? []).filter(p => !p.refused)
  const title = salvage ? 'SALVAGE — LOSES AUDIO' : 'REPAIR — KEEPS THE AUDIO'

  const run = async () => {
    setRunning(true)
    try {
      const runJob = (url, body) => jobClient.run(url, body, { onStart: setJob, onUpdate: setJob })
      const result = await runRepair(runJob, ok, mode, salvage ? true : keepOriginal)
      const text = repairOutcome(result, mode)
      const bad = (result?.refused?.length ?? 0) > 0
      setDone(text)
      toast(text, { tone: bad ? 'error' : 'success', timeout: bad ? 8000 : undefined })
      onChanged?.()
    } catch (e) {
      toast(`${salvage ? 'Salvage' : 'Repair'} failed: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 })
    } finally {
      setRunning(false)
      setJob(null)
      setAccepted(false)
      load()
    }
  }

  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={running ? undefined : onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label={salvage ? 'Salvage files' : 'Repair files'} aria-busy={running || undefined}
        style={{ width: 'min(96vw, 760px)', maxHeight: '90dvh', boxShadow: `4px 4px 0 var(--${salvage ? 'yellow' : 'cyan'})`, position: 'relative' }}>
        {running && <BusyOverlay title={salvage ? 'Salvaging…' : 'Repairing…'} job={job ?? undefined} />}
        <div className="dialog-bar" style={{ padding: '8px 16px', minHeight: 48, gap: 12, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 14, letterSpacing: '0.04em' }}>{title}</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose} disabled={running} style={{ padding: '3px 10px', fontSize: 11 }}>✕ Close</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, background: 'var(--bg-0)' }}>
          {loadError ? (
            <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>
              Could not inspect the files: {loadError} <button className="btn sm" onClick={load}>Retry</button>
            </div>
          ) : plans === null ? (
            <div role="status" style={{ fontSize: 12, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>Inspecting the files…</div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                {salvage
                  ? 'Salvage keeps every whole block of audio as it is, turns damaged blocks into silence and ends a cut-short file at its last whole block. Use it only when you have no other copy.'
                  : 'Repair changes only what is around the audio. Each file is decoded before and after: if the audio differs at all, the file is left as it was.'}
                {' '}Nothing changes until you confirm.
              </div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {plans.map(p => <FilePlan key={p.path} plan={p} />)}
              </ul>
              {ok.length > 0 && (salvage ? (
                <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12, color: 'var(--yellow)', cursor: 'pointer' }}>
                  <input type="checkbox" checked={accepted} onChange={e => setAccepted(e.target.checked)} style={{ accentColor: 'var(--yellow)', marginTop: 2 }} />
                  <span>{salvageWarning(ok)}</span>
                </label>
              ) : (
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" checked={keepOriginal} onChange={e => setKeepOriginal(e.target.checked)} style={{ accentColor: 'var(--cyan)' }} />
                  Keep the originals in the holding folder
                </label>
              ))}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="btn sm primary" disabled={!ok.length || running || (salvage && !accepted)} onClick={run}>
                  {salvage ? 'Salvage' : 'Repair'} {ok.length} file{ok.length !== 1 ? 's' : ''}
                </button>
                {done && <span role="status" style={{ fontSize: 12, color: 'var(--green)' }}>{done}</span>}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default DecodeRepairDialog

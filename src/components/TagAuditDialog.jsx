import React from 'react'
import { jobClient, isActiveJob } from '../lib/jobClient.js'
import { cancelJob } from './jobs.js'
import { BusyOverlay } from './JobProgress.jsx'

// The audit reads every file (a job, with n of N and Cancel over the
// dialog). Its results are only shown here, so closing the dialog while it
// reads cancels it; a repair is left to finish.
export default function TagAuditDialog({ onClose, onComplete }) {
  const [results, setResults] = React.useState(null)
  const [running, setRunning] = React.useState(false)
  const [job, setJob] = React.useState(null)
  const [repairing, setRepairing] = React.useState(false)
  const [error, setError] = React.useState(null)
  const jobRef = React.useRef(null)
  React.useEffect(() => { jobRef.current = job }, [job])
  // Closing the dialog stops a read-only audit
  React.useEffect(() => () => {
    const j = jobRef.current
    if (j?.id && j.access === 'read' && isActiveJob(j)) cancelJob(j.id).catch(() => {})
  }, [])

  const run = async (paths, repair = false) => {
    setRunning(true)
    setRepairing(repair)
    setJob(null)
    setError(null)
    try {
      const data = await jobClient.run('/api/library/audit-tags', { ...(paths ? { paths } : {}), repair }, { onStart: setJob, onUpdate: setJob })
      setResults(previous => repair
        ? previous.map(item => data.results.find(result => result.path === item.path) ?? item)
        : data.results)
      if (repair) onComplete?.()
    } catch (e) { setError(e.message) } finally { setRunning(false); setJob(null) }
  }

  const mismatches = results?.filter(item => item.differing.length) ?? []
  const failures = results?.filter(item => item.error) ?? []
  return (
    <div className="dialog-backdrop" style={{ zIndex: 200 }}>
      <div className="dialog" role="dialog" aria-label="Database tag audit" style={{ position: 'relative', width: 700, maxHeight: '85dvh', padding: 20, gap: 12 }}>
        {running && <BusyOverlay title={repairing ? 'Writing the database tags to the files…' : 'Reading the tags of every file…'} job={job ?? undefined} />}
        <strong>DATABASE TAG AUDIT</strong>
        <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Compare stored tags with files. Repair writes database values for differing tags and verifies them; other file tags are preserved.</div>
        {error && <div style={{ color: 'var(--pink)' }}>{error}</div>}
        {results && <div style={{ fontSize: 12 }}>{results.length} files checked · {mismatches.length} differ · {failures.length} errors</div>}
        <div style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto', fontSize: 12, overflowWrap: 'anywhere' }}>
          {[...mismatches, ...failures].map(item => <div key={item.path} style={{ padding: 8, borderBottom: '1px solid var(--line-soft)' }}>
            <div>{item.path}</div>
            <div style={{ color: item.error ? 'var(--pink)' : 'var(--yellow)' }}>{item.error || item.differing.join(', ')}</div>
          </div>)}
        </div>
        <div className="dialog-bar wrap" style={{ gap: 8 }}>
          <button className="btn primary" disabled={running} onClick={() => run()}>{running ? 'Working…' : 'Scan tags'}</button>
          {results && (
            <button className="btn" disabled={running || !mismatches.length} title={mismatches.length ? undefined : 'No file differs from the database'} onClick={() => {
              if (window.confirm(`Write database tags to ${mismatches.length} files?`)) run(mismatches.map(item => item.path), true)
            }}>{mismatches.length ? `Repair ${mismatches.length} differing file${mismatches.length === 1 ? '' : 's'}` : 'Nothing to repair'}</button>
          )}
          <button className="btn" disabled={running} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}

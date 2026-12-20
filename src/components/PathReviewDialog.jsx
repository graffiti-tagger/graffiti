import React from 'react'
import { jobClient } from '../lib/jobClient.js'
import { BusyOverlay } from './JobProgress.jsx'
import { relativeTo, pathDiff, pathChanges, initialSelection, libraryRootOf } from './pathReview.js'

const mono = { fontFamily: 'var(--f-mono)', overflowWrap: 'anywhere' }

// Old and new path, relative to the library, with the changed part marked.
const PathChange = ({ from, to }) => {
  const d = pathDiff(from, to)
  return (
    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <span style={{ ...mono, color: 'var(--ink-3)' }}>
        {d.prefix}
        {d.removed && <del style={{ background: 'color-mix(in oklch, var(--pink) 25%, transparent)', color: 'var(--ink-1)' }}>{d.removed}</del>}
        {d.suffix}
      </span>
      <span style={{ ...mono, color: 'var(--ink-3)' }}>
        <span aria-hidden="true" style={{ color: 'var(--ink-4)' }}>→ </span>
        {d.prefix}
        {d.added && <ins style={{ background: 'color-mix(in oklch, var(--green) 25%, transparent)', color: 'var(--ink-1)', textDecoration: 'none' }}>{d.added}</ins>}
        {d.suffix}
      </span>
    </span>
  )
}

export default function PathReviewDialog({ onClose, onComplete }) {
  const [results, setResults] = React.useState([])
  const [root, setRoot] = React.useState(null)
  const [selected, setSelected] = React.useState({})
  const [running, setRunning] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [loaded, setLoaded] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const [moving, setMoving] = React.useState(null) // the move job, for progress

  const refresh = async () => {
    setRunning(true)
    setError(null)
    try {
      const response = await fetch('/api/library/path-review')
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Path review failed')
      setResults(data.results)
      setRoot(libraryRootOf(data.libraryPath, data.results))
      setSelected(initialSelection(data.results))
      setLoaded(true)
    } catch (e) { setError(e.message) } finally { setRunning(false) }
  }

  React.useEffect(() => { refresh() }, [])
  const movable = results.filter(item => item.destination)
  const moves = movable.filter(item => selected[item.path])
  const allSelected = movable.length > 0 && moves.length === movable.length
  const toggleAll = () => setSelected(allSelected ? {} : Object.fromEntries(movable.map(item => [item.path, true])))

  const move = async () => {
    if (!window.confirm(`Move ${moves.length} files to their reviewed destinations? Existing files will not be overwritten.`)) return
    setRunning(true)
    setMoving({ status: 'running', done: 0, total: moves.length, unit: 'files' })
    setError(null)
    try {
      // A job: n of N over the dialog, and Cancel (stops between files)
      const data = await jobClient.run('/api/library/path-review', { moves: moves.map(({ path, destination }) => ({ path, destination })) },
        { onStart: setMoving, onUpdate: setMoving })
      const completed = data.results.filter(item => !item.error)
      const failures = data.results.filter(item => item.error)
      setResults(previous => previous.filter(item => !completed.some(done => done.path === item.path))
        .map(item => failures.find(failed => failed.path === item.path) ?? item))
      const leftBehind = (data.folders ?? []).reduce((n, f) => n + f.left.length, 0)
      setMessage(`${completed.length} moved; ${failures.length} failed.` +
        (leftBehind ? ` ${leftBehind} other files (cover art, .cue...) stayed in their old folders; see the event log.` : '') +
        ' Refresh to review current paths.')
      setSelected({})
      onComplete?.()
    } catch (e) {
      setError(e.message)
      // Files moved before a cancel or failure: refresh shows where things are now
      if (e.job) { onComplete?.(); refresh() }
    } finally { setRunning(false); setMoving(null) }
  }

  return (
    <div className="dialog-backdrop" style={{ zIndex: 200 }}>
      <div className="dialog" role="dialog" aria-label="Review file paths" style={{ position: 'relative', width: 800, maxHeight: '85dvh', padding: 20, gap: 12 }}>
        {moving && <BusyOverlay title="Moving files to their reviewed paths…" job={moving} />}
        <strong>REVIEW FILE PATHS</strong>
        <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
          Destinations use database tags and the current library path template. Existing files are never overwritten.
          {root && <> Paths are relative to <span style={mono}>{root}</span>.</>}
        </div>
        {error && <div style={{ color: 'var(--pink)' }}>{error}</div>}
        {message && <div style={{ fontSize: 12 }}>{message}</div>}
        {loaded && !results.length && <div style={{ fontSize: 12 }}>All indexed files follow the current pattern.</div>}
        {movable.length > 0 && (
          <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
            <input type="checkbox" disabled={running} checked={allSelected} onChange={toggleAll} />
            Select all ({movable.length})
          </label>
        )}
        <div style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto', fontSize: 12 }}>
          {results.map(item => {
            const from = relativeTo(root, item.path)
            const to = item.destination ? relativeTo(root, item.destination) : null
            return (
              <label key={item.path} style={{ display: 'flex', gap: 8, padding: 8, borderBottom: '1px solid var(--line-soft)', alignItems: 'flex-start' }}>
                <input type="checkbox" disabled={!item.destination || running} checked={!!selected[item.path]} onChange={e => setSelected(previous => ({ ...previous, [item.path]: e.target.checked }))} />
                {to ? (
                  <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                    <PathChange from={from} to={to} />
                    {!pathChanges(item.path, item.destination) && (
                      <span style={{ color: 'var(--ink-4)' }}>Looks the same: only the Unicode form of the name differs.</span>
                    )}
                  </span>
                ) : (
                  <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                    <span style={{ ...mono, color: 'var(--ink-3)' }}>{from}</span>
                    <span style={{ color: 'var(--pink)' }}>{item.error}</span>
                  </span>
                )}
              </label>
            )
          })}
        </div>
        <div className="dialog-bar wrap" style={{ gap: 8 }}>
          {movable.length > 0 && (
            <button className="btn primary" disabled={running || !moves.length} title={moves.length ? undefined : 'Select the files to move'} onClick={move}>{running ? 'Working…' : moves.length ? `Move ${moves.length} selected` : 'Move selected'}</button>
          )}
          <button className="btn" disabled={running} onClick={refresh}>Refresh</button>
          <button className="btn" disabled={running} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}

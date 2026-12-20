import React from 'react'
import { BusyOverlay } from '../../components/JobProgress.jsx'
import { groupPlan, editId } from './albumTags.js'
import { tagLabel } from './TagField.jsx'

const Change = ({ row, checked, onChange, context }) => (
  <label style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 9em) minmax(0, 1fr)', gap: '4px 10px', alignItems: 'baseline', padding: '6px 0', borderBottom: '1px solid var(--line-soft)', fontSize: 13, cursor: 'pointer' }}>
    <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} style={{ accentColor: 'var(--green)' }} />
    <span style={{ color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>{tagLabel(row.key)}</span>
    <span style={{ overflowWrap: 'anywhere' }}>
      {row.current ? <span style={{ color: 'var(--pink)', textDecoration: 'line-through' }}>{row.current}</span> : <span style={{ color: 'var(--ink-4)' }}>empty</span>}
      {' → '}
      {row.proposed ? <span style={{ color: 'var(--green)' }}>{row.proposed}</span> : <span style={{ color: 'var(--ink-4)' }}>empty</span>}
      {context && <span style={{ color: 'var(--ink-3)' }}> · {context}</span>}
    </span>
  </label>
)

/**
 * Each file's change before an album edit that replaces a value is written.
 * Untick a change to leave that file's tag as it is.
 */
export default function EditReviewDialog({ plan, trackCount, writing, error, onWrite, onClose }) {
  const [optOut, setOptOut] = React.useState(() => new Set())
  const grouped = groupPlan(plan, trackCount)
  const total = plan.files.reduce((n, f) => n + f.rows.length, 0)
  const ticked = total - optOut.size
  const toggle = (ids, on) => setOptOut(prev => {
    const next = new Set(prev)
    for (const id of ids) on ? next.delete(id) : next.add(id)
    return next
  })
  const titleId = React.useId()

  React.useEffect(() => {
    const onKey = e => { if (e.key === 'Escape' && !writing) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, writing])

  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={() => !writing && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={e => e.stopPropagation()} style={{ position: 'relative', width: 640, maxHeight: '86dvh' }}>
        {writing?.total > 0 && <BusyOverlay title="Writing tags…" done={writing.done} total={writing.total} unit="files" onCancel={writing.cancel} />}
        <div className="dialog-bar" style={{ padding: '14px 18px', borderBottom: '1.5px solid var(--line)' }}>
          <span id={titleId} style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.04em' }}>REVIEW CHANGES</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" aria-label="Close" onClick={onClose} disabled={writing}>✕</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: '14px 18px', minHeight: 0 }}>
          <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--ink-2)' }}>
            This edit replaces tags that have a value. Untick a change to keep that file's value.
          </p>
          {grouped.album.length > 0 && (
            <section style={{ marginBottom: 16 }}>
              <h3 className="label">Every track ({trackCount})</h3>
              {grouped.album.map(r => {
                const ids = r.paths.map(p => editId(p, r.key))
                return <Change key={r.key} row={r} checked={ids.every(id => !optOut.has(id))} onChange={on => toggle(ids, on)} />
              })}
            </section>
          )}
          {grouped.tracks.map(f => (
            <section key={f.path} style={{ marginBottom: 14 }}>
              <h3 className="label mono" style={{ textTransform: 'none', letterSpacing: 0, overflowWrap: 'anywhere' }}>{f.filename}</h3>
              {f.rows.map(r => {
                const id = editId(f.path, r.key)
                return <Change key={r.key} row={r} checked={!optOut.has(id)} onChange={on => toggle([id], on)} />
              })}
            </section>
          ))}
        </div>
        <div className="dialog-bar wrap" style={{ padding: '12px 18px', borderTop: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          {error && <span role="alert" style={{ color: 'var(--pink)', fontSize: 12 }}>{error}</span>}
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={onClose} disabled={writing}>Cancel</button>
          <button className="btn primary" onClick={() => onWrite(optOut)} disabled={writing || ticked === 0}>
            {writing ? 'Writing…' : ticked === 0 ? 'No changes selected' : `Write ${ticked} change${ticked === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  )
}

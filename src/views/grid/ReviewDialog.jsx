import React from 'react'
import { BusyOverlay } from '../../components/JobProgress.jsx'

/**
 * The per-file review of changes that replace a value already in a file.
 * Each row can be unticked; nothing is written until Write.
 */
export default function ReviewDialog({ rows, writing, onWrite, onBack, onDiscard }) {
  const [skip, setSkip] = React.useState(() => new Set())
  const keyOf = r => `${r.id}\u0000${r.key}`
  const chosen = rows.filter(r => !skip.has(keyOf(r)))
  const files = new Set(chosen.map(r => r.id)).size
  const dialogRef = React.useRef(null)
  React.useEffect(() => { dialogRef.current?.querySelector('button.primary')?.focus() }, [])

  return (
    <div className="dialog-backdrop" style={{ zIndex: 200 }} onKeyDown={e => { if (e.key === 'Escape' && !writing) onBack() }}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-labelledby="grid-review-title" style={{ position: 'relative', width: 860 }}>
        {writing?.total > 0 && <BusyOverlay title="Writing tags…" done={writing.done} total={writing.total} unit="files" onCancel={writing.cancel} />}
        <div className="dialog-bar" style={{ padding: '12px 16px', borderBottom: '1.5px solid var(--line)', justifyContent: 'space-between' }}>
          <h2 id="grid-review-title" style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: 14, letterSpacing: '0.04em' }}>REVIEW CHANGES</h2>
          <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>These replace values already in the files. Nothing is written until you press Write.</span>
        </div>
        <div style={{ overflow: 'auto', minHeight: 0, flex: 1 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--ink-3)', position: 'sticky', top: 0, background: 'var(--bg-1)' }}>
                <th style={{ width: 36 }}><span className="sr-only">Write</span></th>
                <th>Track</th><th>Tag</th><th>Now</th><th>After</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const on = !skip.has(keyOf(r))
                return (
                  <tr key={keyOf(r)} style={{ borderTop: '1px solid var(--line-soft)', opacity: on ? 1 : 0.5 }}>
                    <td style={{ textAlign: 'center' }}>
                      <input type="checkbox" checked={on} aria-label={`Write ${r.tag} on ${r.track}`} style={{ accentColor: 'var(--green)' }}
                        onChange={() => setSkip(s => { const n = new Set(s); n.has(keyOf(r)) ? n.delete(keyOf(r)) : n.add(keyOf(r)); return n })} />
                    </td>
                    <td title={r.path} style={{ overflowWrap: 'anywhere' }}>{r.track}</td>
                    <td>{r.tag}</td>
                    <td style={{ color: 'var(--pink)', textDecoration: 'line-through', overflowWrap: 'anywhere' }}>{r.from}</td>
                    <td style={{ color: 'var(--green)', overflowWrap: 'anywhere' }}>{r.to || <span style={{ color: 'var(--ink-4)' }}>(empty)</span>}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="dialog-bar wrap" style={{ padding: '12px 16px', borderTop: '1.5px solid var(--line)', justifyContent: 'flex-end' }}>
          <button type="button" className="btn danger" onClick={onDiscard} disabled={writing} style={{ marginRight: 'auto' }}>Discard all</button>
          <button type="button" className="btn" onClick={onBack} disabled={writing}>Back to grid</button>
          <button type="button" className="btn primary" disabled={writing || chosen.length === 0} onClick={() => onWrite(chosen)}>
            {writing ? 'Writing…' : chosen.length === 0 ? 'No changes selected' : `Write ${chosen.length} change${chosen.length === 1 ? '' : 's'} to ${files} file${files === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  )
}

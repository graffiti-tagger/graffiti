import React from 'react'

export default function TagAuditDialog({ onClose, onComplete }) {
  const [results, setResults] = React.useState(null)
  const [running, setRunning] = React.useState(false)
  const [error, setError] = React.useState(null)

  const run = async (paths, repair = false) => {
    setRunning(true)
    setError(null)
    try {
      const response = await fetch('/api/library/audit-tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(paths ? { paths } : {}), repair }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Tag audit failed')
      setResults(previous => repair
        ? previous.map(item => data.results.find(result => result.path === item.path) ?? item)
        : data.results)
      if (repair) onComplete?.()
    } catch (e) { setError(e.message) } finally { setRunning(false) }
  }

  const mismatches = results?.filter(item => item.differing.length) ?? []
  const failures = results?.filter(item => item.error) ?? []
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'oklch(0 0 0 / 0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: 'var(--bg-1)', border: '2px solid var(--line)', width: 'min(96vw, 700px)', maxHeight: '85vh', display: 'flex', flexDirection: 'column', padding: 20, gap: 12 }}>
        <strong>DATABASE TAG AUDIT</strong>
        <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Compare stored tags with files. Repair writes database values for differing tags and verifies them; other file tags are preserved.</div>
        {error && <div style={{ color: 'var(--pink)' }}>{error}</div>}
        {results && <div style={{ fontSize: 12 }}>{results.length} files checked · {mismatches.length} differ · {failures.length} errors</div>}
        <div style={{ overflow: 'auto', fontSize: 12 }}>
          {[...mismatches, ...failures].map(item => <div key={item.path} style={{ padding: 8, borderBottom: '1px solid var(--line-soft)' }}>
            <div>{item.path}</div>
            <div style={{ color: item.error ? 'var(--pink)' : 'var(--yellow)' }}>{item.error || item.differing.join(', ')}</div>
          </div>)}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn primary" disabled={running} onClick={() => run()}>{running ? 'Working…' : 'Scan tags'}</button>
          <button className="btn" disabled={running || !mismatches.length} onClick={() => {
            if (window.confirm(`Write database tags to ${mismatches.length} files?`)) run(mismatches.map(item => item.path), true)
          }}>Repair differing files</button>
          <button className="btn" disabled={running} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}

import React from 'react'

/**
 * Shown while rows are ticked: set one tag on every selected track. Empty
 * tags are filled straight away; replacing a value goes to the review.
 */
export default function BulkBar({ count, columns, onApply, onClear, onReplayGain, rgRunning, isMobile }) {
  const editable = columns.filter(c => !c.readOnly)
  const [key, setKey] = React.useState(() => editable.find(c => c.key === 'genre')?.key ?? editable[0]?.key ?? '')
  const [value, setValue] = React.useState('')
  const apply = () => { if (key) onApply(key, value) }
  return (
    <div className="grid-bar" role="region" aria-label="Edit selected tracks">
      <span className="sel" aria-live="polite">{count} selected</span>
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, flex: isMobile ? '1 1 100%' : undefined }}>
        <span>Set</span>
        <select className="field" value={key} onChange={e => setKey(e.target.value)} aria-label="Tag to set">
          {editable.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        <span>to</span>
        <input className="field" value={value} onChange={e => setValue(e.target.value)} aria-label="New value"
          onKeyDown={e => { if (e.key === 'Enter') apply() }} placeholder="(empty)" style={{ width: isMobile ? undefined : 220 }} />
      </label>
      <button type="button" className="btn" onClick={apply} disabled={!key}>Apply to {count}</button>
      <button type="button" className="btn ghost" onClick={onReplayGain} disabled={rgRunning} title="Scan the selected tracks with rsgain and write ReplayGain tags">
        {rgRunning ? 'Scanning…' : 'ReplayGain'}
      </button>
      <button type="button" className="text-btn" onClick={onClear} style={{ fontWeight: 600, padding: '0 6px' }}>Clear selection</button>
    </div>
  )
}

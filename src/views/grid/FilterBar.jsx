import React from 'react'
import { chipParts } from './filters.js'
import FilterPanel from './FilterPanel.jsx'

/** The active filters as chips, Add filter, and Clear all. */
export default function FilterBar({ filters, labelOf, tagOptions, onAdd, onRemove, onClear, isMobile }) {
  const [open, setOpen] = React.useState(false)
  const addRef = React.useRef(null)
  const close = () => { setOpen(false); addRef.current?.focus() }

  React.useEffect(() => {
    if (!open || isMobile) return
    const onDoc = () => setOpen(false)
    document.addEventListener('click', onDoc)
    return () => document.removeEventListener('click', onDoc)
  }, [open, isMobile])

  return (
    <div className="grid-filters" role="region" aria-label="Filters">
      {filters.map((f, i) => {
        const { tag, match, value } = chipParts(f, labelOf)
        const text = [tag, match, value].filter(Boolean).join(' ')
        return (
          <span key={`${f.key}|${f.op}|${f.value ?? ''}`} className="grid-chip">
            <span>{tag}</span>
            {match && <span className="m">{match}</span>}
            {value && <span className="v" title={value}>{value}</span>}
            <button type="button" className="icon-btn" aria-label={`Remove filter: ${text}`} onClick={() => onRemove(i)}>×</button>
          </span>
        )
      })}
      <button
        ref={addRef}
        type="button"
        className="btn ghost"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={e => { e.stopPropagation(); setOpen(o => !o) }}
        style={{ color: 'var(--cyan)', minHeight: 32 }}
      >+ Add filter</button>
      {filters.length > 0 && <button type="button" className="text-btn" onClick={onClear} style={{ fontSize: 12, color: 'var(--ink-3)', padding: '0 6px' }}>Clear all</button>}
      {open && (
        <FilterPanel
          sheet={isMobile}
          tagOptions={tagOptions}
          labelOf={labelOf}
          onClose={close}
          onAdd={f => { onAdd(f); close() }}
        />
      )}
    </div>
  )
}

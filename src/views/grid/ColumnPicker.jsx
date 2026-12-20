import React from 'react'
import TagName, { tagHintId } from '../../components/TagName.jsx'
import { toggleColumn, moveColumn } from '../gridColumns.js'

/**
 * Which columns show, and their order (changed only here). Useful tags and
 * file columns first, every other tag under More tags; a search finds any.
 */
export default function ColumnPicker({ sections, columns, visible, onChange, onReset, onClose, sheet }) {
  const [find, setFind] = React.useState('')
  const [more, setMore] = React.useState(() => sections.more.some(c => visible.includes(c.key)))
  const findRef = React.useRef(null)
  React.useEffect(() => { findRef.current?.focus() }, [])

  const needle = find.trim().toLowerCase()
  const matches = c => !needle || String(c.label).toLowerCase().includes(needle) || c.key.includes(needle)
  const byKey = new Map(columns.map(c => [c.key, c]))
  const tags = sections.lead.filter(c => c.group && matches(c))
  const file = sections.lead.filter(c => !c.group && matches(c))
  const moreTags = sections.more.filter(matches)

  const option = c => (
    <label key={c.key}>
      <input
        type="checkbox"
        checked={visible.includes(c.key)}
        onChange={() => onChange(toggleColumn(visible, c.key))}
        aria-describedby={c.group ? tagHintId('pick', c.key) : undefined}
        style={{ accentColor: 'var(--green)' }}
      />
      {c.group ? <span><TagName tagKey={c.key} label={c.label} hintId={tagHintId('pick', c.key)} focusable={false} /></span> : c.label}
    </label>
  )

  const panel = (
    <div
      className={sheet ? 'grid-sheet' : 'grid-pop'}
      role="dialog"
      aria-modal={sheet ? 'true' : undefined}
      aria-labelledby="grid-cols-title"
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
      onClick={e => e.stopPropagation()}
      style={sheet ? undefined : { top: 'calc(100% + 6px)', right: 20, width: 460 }}
    >
      <div className="grid-pop-hd">
        <h2 id="grid-cols-title">COLUMNS</h2>
        <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>{visible.length} shown</span>
      </div>
      <div className="grid-pop-body">
        <input ref={findRef} className="field" placeholder="Find a tag" aria-label="Find a tag" value={find} onChange={e => setFind(e.target.value)} />

        {!needle && (
          <section aria-labelledby="grid-order-title">
            <span className="label" id="grid-order-title">Shown, in order</span>
            <ol className="grid-order" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {visible.map((k, i) => (
                <li key={k}>
                  <span>{byKey.get(k)?.label ?? k}</span>
                  <button type="button" className="btn sm" disabled={i === 0} aria-label={`Move ${byKey.get(k)?.label ?? k} left`} onClick={() => onChange(moveColumn(visible, k, -1))}>↑</button>
                  <button type="button" className="btn sm" disabled={i === visible.length - 1} aria-label={`Move ${byKey.get(k)?.label ?? k} right`} onClick={() => onChange(moveColumn(visible, k, 1))}>↓</button>
                </li>
              ))}
            </ol>
          </section>
        )}

        {tags.length > 0 && (
          <section>
            <span className="label">Useful tags</span>
            <div className="grid-cols">{tags.map(option)}</div>
          </section>
        )}
        {file.length > 0 && (
          <section>
            <span className="label">File</span>
            <div className="grid-cols">{file.map(option)}</div>
          </section>
        )}
        {moreTags.length > 0 && (
          <section>
            <button type="button" className="btn" aria-expanded={more || !!needle} onClick={() => setMore(m => !m)} style={{ width: '100%', justifyContent: 'space-between' }} disabled={!!needle}>
              <span>More tags ({moreTags.length})</span><span aria-hidden="true">{more || needle ? '▴' : '▾'}</span>
            </button>
            {(more || needle) && <div className="grid-cols" style={{ marginTop: 8 }}>{moreTags.map(option)}</div>}
          </section>
        )}
        {needle && tags.length + file.length + moreTags.length === 0 && <div style={{ color: 'var(--ink-3)' }}>No tag matches “{find}”.</div>}
      </div>
      <div className="grid-pop-ft" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="btn" onClick={onReset}>Reset to default</button>
        <button type="button" className="btn primary" onClick={onClose}>Done</button>
      </div>
    </div>
  )
  if (!sheet) return panel
  return <div className="grid-sheet-backdrop" onClick={onClose}>{panel}</div>
}

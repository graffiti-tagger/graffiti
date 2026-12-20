import React from 'react'
import { MATCH_OPS, needsValue, filterPresets } from './filters.js'
import { useLibraryValues, tracksLabel } from './useLibraryValues.js'

/**
 * Add filter: a tag (by its display name), a match and a value, with the
 * tag's values from the library and their counts. Presets add a ready-made
 * filter. On a phone it is a bottom sheet.
 */
export default function FilterPanel({ tagOptions, labelOf, onAdd, onClose, sheet }) {
  const [key, setKey] = React.useState(() => tagOptions.lead[0]?.key ?? '')
  const [op, setOp] = React.useState('contains')
  const [value, setValue] = React.useState('')
  const firstRef = React.useRef(null)
  const values = useLibraryValues(key, value, { enabled: needsValue(op) })

  React.useEffect(() => { firstRef.current?.focus() }, [])

  const canAdd = !!key && (!needsValue(op) || value.trim() !== '')
  const add = () => { if (canAdd) onAdd({ key, op, value }) }
  const onKeyDown = e => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose() }
  }

  const body = (
    <div
      className={sheet ? 'grid-sheet' : 'grid-pop'}
      role="dialog"
      aria-modal={sheet ? 'true' : undefined}
      aria-labelledby="grid-filter-title"
      onKeyDown={onKeyDown}
      style={sheet ? undefined : { top: '100%', left: 20, width: 440 }}
      onClick={e => e.stopPropagation()}
    >
      <div className="grid-pop-hd">
        <h2 id="grid-filter-title">ADD FILTER</h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose} style={{ fontSize: 18 }}>×</button>
      </div>
      <form className="grid-pop-body" onSubmit={e => { e.preventDefault(); add() }}>
        <label>
          <span className="label">Tag</span>
          <select ref={firstRef} className="field" value={key} onChange={e => setKey(e.target.value)}>
            <optgroup label="Useful tags">
              {tagOptions.lead.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
            </optgroup>
            {tagOptions.file.length > 0 && (
              <optgroup label="File">
                {tagOptions.file.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
              </optgroup>
            )}
            {tagOptions.more.length > 0 && (
              <optgroup label="More tags">
                {tagOptions.more.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
              </optgroup>
            )}
          </select>
        </label>
        <div role="group" aria-labelledby="grid-match-label">
          <span className="label" id="grid-match-label">Match</span>
          <div className="grid-match">
            {MATCH_OPS.map(m => (
              <button key={m.op} type="button" aria-pressed={op === m.op} onClick={() => setOp(m.op)}>{m.label}</button>
            ))}
          </div>
        </div>
        {needsValue(op) && (
          <div>
            <label>
              <span className="label">Value</span>
              <input className="field" value={value} onChange={e => setValue(e.target.value)} autoComplete="off" />
            </label>
            {values.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 4 }} id="grid-values-label">Values in your library</div>
                <div className="grid-values" role="group" aria-labelledby="grid-values-label">
                  {values.map(v => (
                    <button key={v.value} type="button" onClick={() => setValue(v.value)}>
                      <span>{v.value}</span><span className="n">{tracksLabel(v.count)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        <div>
          <span className="label" id="grid-presets-label">Presets</span>
          <div className="grid-match" role="group" aria-labelledby="grid-presets-label">
            {filterPresets(labelOf).map(p => (
              <button key={p.label} type="button" onClick={() => onAdd(p.filter)}>{p.label}</button>
            ))}
          </div>
        </div>
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
      <div className="grid-pop-ft">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={!canAdd} onClick={add}>Add filter</button>
      </div>
    </div>
  )
  if (!sheet) return body
  return <div className="grid-sheet-backdrop" onClick={onClose}>{body}</div>
}

import React from 'react'
import TagName, { tagHintId } from '../../components/TagName.jsx'
import { Pill } from '../../components/shell.jsx'
import { cellText } from './edits.js'
import { moveFocus, nextEditable, startsTyping } from './keyboard.js'
import CellEditor from './CellEditor.jsx'
import { columnLayout } from '../gridColumns.js'

export const CHECKBOX_COL_W = 36
const MIN_COL_W = 40

const healthTone = score => score >= 90 ? 'var(--green)' : score >= 60 ? 'var(--yellow)' : 'var(--pink)'

/**
 * The Grid's table. One cell has focus at a time (a single Tab stop): arrow
 * keys move it, Enter, F2 or typing edits it, Space selects the row.
 */
export default function GridTable({
  rows, cols, widths, onResize, sortKey, sortDir, onSort,
  selected, onToggleRow, allSelected, someSelected, onToggleAll,
  pendingFor, libraryPath, onCommit, onHealth, pinTitle,
}) {
  const [focus, setFocus] = React.useState({ row: 0, col: 0 })
  const [editing, setEditing] = React.useState(null) // { row, col, initial }
  const tableRef = React.useRef(null)
  const wantFocus = React.useRef(false)
  const editable = cols.map(c => !c.readOnly)

  const row = Math.min(focus.row, Math.max(0, rows.length - 1))
  const col = Math.min(focus.col, Math.max(0, cols.length - 1))

  React.useEffect(() => {
    if (!wantFocus.current) return
    wantFocus.current = false
    tableRef.current?.querySelector(`td[data-cell="${row}:${col}"]`)?.focus()
  })

  const focusCell = next => { wantFocus.current = true; setFocus(next) }

  const startEdit = (r, c, initial) => {
    const track = rows[r]
    if (!track || !editable[c]) return
    const key = cols[c].key
    const now = pendingFor(track.id, key)
    setFocus({ row: r, col: c })
    setEditing({ row: r, col: c, initial: initial ?? (now !== undefined ? now : cellText(track, key)) })
  }

  const onEditDone = ({ save, move, value }) => {
    const { row: r, col: c } = editing
    const track = rows[r]
    if (save && track) onCommit(track, cols[c].key, value)
    setEditing(null)
    if (move === 'down') focusCell({ row: Math.min(r + 1, rows.length - 1), col: c })
    else if (move === 'up') focusCell({ row: Math.max(r - 1, 0), col: c })
    else if (move === 'stay') focusCell({ row: r, col: c })
    else if (move === 'next' || move === 'prev') {
      const to = nextEditable({ row: r, col: c }, move === 'next' ? 1 : -1, editable, rows.length)
      if (to) startEdit(to.row, to.col)
      else focusCell({ row: r, col: c })
    }
  }

  const onCellKeyDown = (e, r, c) => {
    if (editing) return
    const to = moveFocus({ row: r, col: c }, e.key, { rows: rows.length, cols: cols.length })
    if (to) { e.preventDefault(); focusCell(to); return }
    const column = cols[c]
    if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      if (column.key === 'health') onHealth(rows[r])
      else startEdit(r, c)
    } else if (e.key === ' ') {
      e.preventDefault()
      onToggleRow(rows[r].id, r, e.shiftKey)
    } else if ((e.key === 'Backspace' || e.key === 'Delete') && editable[c]) {
      e.preventDefault()
      startEdit(r, c, '')
    } else if (startsTyping(e) && editable[c]) {
      e.preventDefault()
      startEdit(r, c, e.key)
    }
  }

  const resizeStart = (e, key, startW) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const onMove = ev => onResize(key, Math.max(MIN_COL_W, startW + ev.clientX - startX))
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const { colWidths, tableWidth } = columnLayout(cols, widths, { checkboxWidth: CHECKBOX_COL_W, pinTitle })

  const pin = c => pinTitle && c.key === 'title' ? 'pin2' : ''
  const pinStyle = c => pinTitle && c.key === 'title' ? { left: CHECKBOX_COL_W } : undefined

  return (
    <table ref={tableRef} className="grid-table" role="grid" aria-label="Tracks" aria-rowcount={rows.length + 1} style={{ width: tableWidth }}>
      <colgroup>
        <col style={{ width: CHECKBOX_COL_W }} />
        {cols.map((c, i) => <col key={c.key} style={{ width: colWidths[i] }} />)}
      </colgroup>
      <thead>
        <tr>
          <th className={pinTitle ? 'pin' : ''} style={{ textAlign: 'center', padding: 0, width: CHECKBOX_COL_W, minWidth: CHECKBOX_COL_W }}>
            <label className="cell-hit">
              <input
                type="checkbox"
                checked={allSelected}
                ref={el => { if (el) el.indeterminate = someSelected && !allSelected }}
                onChange={onToggleAll}
                aria-label="Select all loaded tracks"
                style={{ accentColor: 'var(--green)', cursor: 'pointer' }}
              />
            </label>
          </th>
          {cols.map((c, i) => {
            const sorted = sortKey === c.key
            const w = colWidths[i]
            return (
              <th key={c.key} className={pin(c)} style={{ ...pinStyle(c), textAlign: c.align || 'left' }}
                aria-sort={sorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <button type="button" className="text-btn" onClick={() => onSort(c.key)}
                  aria-describedby={c.group ? tagHintId('col', c.key) : undefined}
                  style={{ fontWeight: 700, width: '100%', justifyContent: c.align === 'right' ? 'flex-end' : 'flex-start' }}>
                  {c.group ? <TagName tagKey={c.key} label={c.label} hintId={tagHintId('col', c.key)} focusable={false} /> : c.label}
                  {sorted && <span aria-hidden="true" style={{ marginLeft: 6 }}>{sortDir === 'asc' ? '▲' : '▼'}</span>}
                </button>
                <ResizeHandle onMouseDown={e => resizeStart(e, c.key, w)} />
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, ri) => {
          const isSelected = selected.has(r.id)
          return (
            <tr key={r.id} aria-selected={isSelected}>
              <td className={pinTitle ? 'pin' : ''} style={{ textAlign: 'center', padding: 0, width: CHECKBOX_COL_W, minWidth: CHECKBOX_COL_W }}>
                <label className="cell-hit">
                  <input
                    type="checkbox"
                    tabIndex={-1}
                    checked={isSelected}
                    onChange={() => {}}
                    onClick={e => onToggleRow(r.id, ri, e.shiftKey)}
                    aria-label={`Select ${r.title || r.path || 'track'}`}
                    style={{ accentColor: 'var(--green)', cursor: 'pointer' }}
                  />
                </label>
              </td>
              {cols.map((c, ci) => {
                const isEditing = editing && editing.row === ri && editing.col === ci
                const pending = pendingFor(r.id, c.key)
                const raw = pending !== undefined ? pending : cellText(r, c.key)
                const shown = c.key === 'path' && libraryPath && raw.startsWith(libraryPath)
                  ? raw.slice(libraryPath.length).replace(/^[\\/]/, '')
                  : raw
                const focused = ri === row && ci === col
                const cls = [pin(c), c.readOnly ? 'ro' : 'edit', pending !== undefined ? 'pending' : '', isEditing ? 'editing' : ''].filter(Boolean).join(' ')
                const cellProps = {
                  className: cls,
                  style: { ...pinStyle(c), textAlign: c.align || 'left' },
                  'data-cell': `${ri}:${ci}`,
                  tabIndex: focused && !isEditing ? 0 : -1,
                  onKeyDown: e => onCellKeyDown(e, ri, ci),
                  onFocus: () => { if (!focused) setFocus({ row: ri, col: ci }) },
                }
                if (isEditing) {
                  return (
                    <td key={c.key} {...cellProps}>
                      <CellEditor
                        column={c}
                        track={r}
                        initial={editing.initial}
                        original={cellText(r, c.key)}
                        label={`${c.label} of ${r.title || 'track'}`}
                        onDone={onEditDone}
                      />
                    </td>
                  )
                }
                if (c.key === 'health') {
                  const score = r.health ?? null
                  return (
                    <td key={c.key} {...cellProps} onClick={() => score !== null && onHealth(r)} style={{ ...cellProps.style, cursor: score === null ? 'default' : 'pointer' }}
                      aria-label={score === null ? 'Health unknown' : `Health ${score}%. Enter to fix ${r.album || 'this album'}`}>
                      {score === null ? <span className="blank">—</span> : (
                        <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)', padding: '1px 6px', border: `1px solid ${healthTone(score)}`, color: healthTone(score), background: `color-mix(in oklch, ${healthTone(score)} 15%, transparent)` }}>{score}%</span>
                      )}
                    </td>
                  )
                }
                if (c.key === 'fmt') {
                  return <td key={c.key} {...cellProps}><Pill accent={raw === 'FLAC' ? 'green' : raw === 'MP3' ? 'cyan' : raw === 'OGG' ? 'yellow' : 'pink'}>{raw}</Pill></td>
                }
                return (
                  <td key={c.key} {...cellProps} title={shown.length > 30 ? shown : undefined} onClick={() => { if (!c.readOnly) startEdit(ri, ci) }}>
                    {pending !== undefined && <span aria-label="changed, not written yet" style={{ marginRight: 5 }}>●</span>}
                    {shown || <span className="blank" aria-label="empty">—</span>}
                  </td>
                )
              })}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function ResizeHandle({ onMouseDown }) {
  const [hover, setHover] = React.useState(false)
  return (
    <div
      aria-hidden="true"
      onMouseDown={onMouseDown}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ position: 'absolute', top: 0, right: 0, bottom: 0, width: 6, cursor: 'col-resize', display: 'flex', justifyContent: 'center', zIndex: 1 }}
    >
      <div style={{ width: 2, background: hover ? 'var(--green)' : 'transparent', transition: 'background 120ms' }} />
    </div>
  )
}

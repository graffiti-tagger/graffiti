import React from 'react'

export const DotsIcon = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
    <circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" />
  </svg>
)

/**
 * A button that opens a menu of actions (the "⋯" menus). items:
 * [{ label, onSelect, disabled?, danger?, hint? } | 'separator'].
 * Arrow keys move between items; Escape or a click outside closes it.
 */
export default function MenuButton({ label, items, align = 'right', children, className = 'btn ghost', style }) {
  const [open, setOpen] = React.useState(false)
  const wrap = React.useRef(null)
  const button = React.useRef(null)
  const id = React.useId()

  React.useEffect(() => {
    if (!open) return
    const onDown = e => { if (!wrap.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    wrap.current?.querySelector('[role="menuitem"]:not([aria-disabled="true"])')?.focus()
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
    }
  }, [open])

  const onMenuKey = e => {
    const all = [...wrap.current.querySelectorAll('[role="menuitem"]')]
    const i = all.indexOf(document.activeElement)
    if (e.key === 'Escape') { e.preventDefault(); setOpen(false); button.current?.focus() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); all[(i + 1) % all.length]?.focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); all[(i - 1 + all.length) % all.length]?.focus() }
    else if (e.key === 'Home') { e.preventDefault(); all[0]?.focus() }
    else if (e.key === 'End') { e.preventDefault(); all[all.length - 1]?.focus() }
    else if (e.key === 'Tab') setOpen(false)
  }

  return (
    <div ref={wrap} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(o => !o)}
        style={style}
      >{children ?? <DotsIcon />}</button>
      {open && (
        <div id={id} role="menu" aria-label={label} className="lib-menu" onKeyDown={onMenuKey}
          style={{ top: '100%', [align === 'right' ? 'right' : 'left']: 0 }}>
          {items.map((it, i) => it === 'separator'
            ? <div key={i} className="sep" role="separator" />
            : (
              <button
                key={i}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={it.danger ? 'danger' : undefined}
                aria-disabled={it.disabled || undefined}
                title={it.hint}
                onClick={() => { if (it.disabled) return; setOpen(false); it.onSelect() }}
              >{it.label}</button>
            ))}
        </div>
      )}
    </div>
  )
}

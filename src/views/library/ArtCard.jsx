import React from 'react'
import { pressable } from '../../lib/a11y.js'

// An image card (preview, label, actions) and the enlarged view, for the art step.
export const ArtCard = ({ url, label, sublabel, actions = [], onExpand, selected = false, onSelect, size = 160 }) => {
  const [loaded, setLoaded] = React.useState(false)
  const [errored, setErrored] = React.useState(false)
  const [hover, setHover] = React.useState(false)
  return (
    <div style={{ width: size, border: selected ? '2px solid var(--cyan)' : '1px solid var(--line)', background: 'var(--bg-0)', overflow: 'hidden' }}>
      <div
        style={{ width: '100%', height: size, background: 'var(--bg-2)', position: 'relative', cursor: onSelect ? 'pointer' : onExpand && loaded ? 'zoom-in' : 'default' }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        {...(onSelect ? { ...pressable(onSelect), 'aria-label': `Choose ${label}`, 'aria-pressed': selected } : onExpand && loaded ? { ...pressable(onExpand), 'aria-label': `Enlarge ${label}` } : {})}
      >
        {!errored && (
          <img
            src={url}
            onLoad={() => setLoaded(true)}
            onError={() => setErrored(true)}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: loaded ? 'block' : 'none' }}
            alt=""
          />
        )}
        {!loaded && !errored && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-4)', fontSize: 11 }}>Loading…</div>
        )}
        {errored && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-4)', fontSize: 11 }}>No preview</div>
        )}
        {hover && onExpand && !onSelect && loaded && (
          <div style={{ position: 'absolute', top: 6, right: 6, background: 'oklch(0 0 0 / 0.65)', color: 'white', fontSize: 14, lineHeight: 1, padding: '4px 5px', pointerEvents: 'none' }}>⤢</div>
        )}
      </div>
      <div style={{ padding: '7px 8px' }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</div>
        {sublabel && <div style={{ fontSize: 10, color: 'var(--ink-4)', marginBottom: 4 }}>{sublabel}</div>}
        {actions.map((a, i) => (
          <button
            key={i}
            className="btn ghost"
            onClick={a.onClick}
            disabled={a.disabled}
            style={{ fontSize: 10, padding: '3px 6px', marginTop: 3, width: '100%', color: a.color, borderColor: a.color, opacity: a.disabled ? 0.5 : 1 }}
          >
            {a.label}
          </button>
        ))}
      </div>
    </div>
  )
}

export const Lightbox = ({ url, label, sublabel, actions, onClose }) => {
  React.useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
  <div
    className="dialog-backdrop"
    style={{ zIndex: 130, '--backdrop': 'oklch(0 0 0 / 0.92)' }}
    onClick={e => { e.stopPropagation(); onClose() }}
  >
    <div
      onClick={e => e.stopPropagation()}
      className="dialog"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      style={{ maxWidth: 'min(100%, 960px)' }}
    >
      <div className="dialog-bar" style={{ padding: '10px 14px', borderBottom: '1px solid var(--line)', columnGap: 12 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>{label}</span>
        {sublabel && <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>{sublabel}</span>}
        <span style={{ flex: 1 }} />
        <button className="btn ghost" onClick={onClose} style={{ padding: '3px 8px', fontSize: 11 }}>✕ Close</button>
      </div>
      <img
        src={url}
        style={{ display: 'block', maxWidth: '100%', maxHeight: '72dvh', minHeight: 0, objectFit: 'contain', background: 'var(--bg-0)' }}
        alt={label}
      />
      {actions.length > 0 && (
        <div className="dialog-bar wrap" style={{ padding: '10px 14px', borderTop: '1px solid var(--line)', gap: 8 }}>
          {actions.map((a, i) => (
            <button
              key={i}
              className="btn ghost"
              onClick={a.onClick}
              disabled={a.disabled}
              style={{ fontSize: 11, color: a.color, borderColor: a.color, opacity: a.disabled ? 0.5 : 1 }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  </div>
  )
}

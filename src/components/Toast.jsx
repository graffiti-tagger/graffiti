import React from 'react'

// Lightweight non-blocking toast notifications. Replaces window.alert(...) with
// a stacked, auto-dismissing message list rendered top-right.
let pushToast = () => {}

export function toast(message, opts = {}) {
  pushToast({ message, tone: opts.tone ?? 'info', timeout: opts.timeout ?? 4000 })
}

export function ToastHost() {
  const [items, setItems] = React.useState([])
  React.useEffect(() => {
    pushToast = (t) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      setItems(list => [...list, { ...t, id }])
      if (t.timeout > 0) setTimeout(() => setItems(list => list.filter(i => i.id !== id)), t.timeout)
    }
    return () => { pushToast = () => {} }
  }, [])
  // The live region stays mounted (even when empty) so screen readers announce new toasts.
  return (
    <div role="status" aria-live="polite" style={{ position: 'fixed', top: 12, right: 12, zIndex: 9999, display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 360 }}>
      {items.map(i => (
        <div key={i.id} onClick={() => setItems(list => list.filter(x => x.id !== i.id))} style={{
          padding: '10px 14px', fontSize: 13, cursor: 'pointer',
          background: 'var(--bg-2)',
          border: `1.5px solid ${i.tone === 'error' ? 'var(--pink)' : i.tone === 'warn' ? 'var(--yellow)' : i.tone === 'success' ? 'var(--green)' : 'var(--line)'}`,
          color: 'var(--ink)', boxShadow: '2px 2px 0 var(--pink)',
        }}>{i.message}</div>
      ))}
    </div>
  )
}

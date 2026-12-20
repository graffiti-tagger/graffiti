import React from 'react'
import { sendJSON, errorMessage } from '../../lib/api.js'
import { deleteOutcome } from '../deleteOutcome.js'

// Deletes the selection's files from disk, after the user ticks that they understand.
const DeleteDialog = ({ sel, paths, onDeleted, onPartlyDeleted, onClose }) => {
  const [confirmed, setConfirmed] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [partial, setPartial] = React.useState(null)

  const scopeLabel =
    sel.kind === "artist" ? `all tracks by ${sel.artist}` :
    sel.kind === "album"  ? `all tracks in ${sel.album}` :
    `"${sel.title || sel.album}"`

  const doDelete = async () => {
    setDeleting(true)
    setError(null)
    try {
      const data = await sendJSON('/api/library/delete', 'POST', { paths })
      const outcome = deleteOutcome(data, paths)
      if (outcome.allDeleted) { onDeleted(); return }
      // Some files are gone: refresh the tree, keep the dialog open with what failed.
      setPartial(outcome)
      setDeleting(false)
      onPartlyDeleted?.()
    } catch (e) {
      setError(errorMessage(e))
      setDeleting(false)
    }
  }

  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'oklch(0 0 0 / 0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      onClick={onClose}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{ background: 'var(--bg-1)', border: '2px solid var(--pink)', boxShadow: '4px 4px 0 var(--pink)', width: 'min(90vw, 480px)', display: 'flex', flexDirection: 'column' }}
      >
        <div style={{ padding: '14px 18px', borderBottom: '1.5px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.04em', color: 'var(--pink)' }}>DELETE FROM LIBRARY</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" aria-label="Close" onClick={onClose} style={{ padding: '3px 8px', fontSize: 11 }}>✕</button>
        </div>

        <div style={{ padding: '20px 18px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
            You are about to permanently delete <strong>{scopeLabel}</strong> — {paths.length} file{paths.length !== 1 ? 's' : ''} — from disk and remove them from the library.
          </div>

          <div style={{ padding: '10px 12px', background: 'color-mix(in oklch, var(--pink) 10%, transparent)', border: '1px solid var(--pink)', fontSize: 12, color: 'var(--pink)', lineHeight: 1.5 }}>
            This cannot be undone. Files will be deleted from disk.
          </div>

          <div style={{ maxHeight: 160, overflow: 'auto', background: 'var(--bg-0)', border: '1px solid var(--line)', padding: '8px 10px' }}>
            {paths.map(p => (
              <div key={p} style={{ fontSize: 11, fontFamily: 'var(--f-mono)', color: 'var(--ink-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', padding: '2px 0' }}>
                {p}
              </div>
            ))}
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-2)', cursor: 'pointer', userSelect: 'none' }}>
            <input
              type="checkbox"
              checked={confirmed}
              onChange={e => setConfirmed(e.target.checked)}
              style={{ accentColor: 'var(--pink)' }}
            />
            Yes, I understand this will permanently delete {paths.length} file{paths.length !== 1 ? 's' : ''} from disk
          </label>

          {error && <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>{error}</div>}
          {partial && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>
              <div style={{ marginBottom: 6 }}>{partial.message}:</div>
              <div style={{ maxHeight: 160, overflow: 'auto', background: 'var(--bg-0)', border: '1px solid var(--pink)', padding: '8px 10px' }}>
                {partial.failed.map(f => (
                  <div key={f.path} style={{ fontSize: 11, fontFamily: 'var(--f-mono)', padding: '2px 0', wordBreak: 'break-all' }}>
                    {f.path}: {f.error}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div style={{ padding: '12px 18px', borderTop: '1.5px solid var(--line)', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose} disabled={deleting}>{partial ? 'Close' : 'Cancel'}</button>
          {!partial && <button
            className="btn danger"
            style={confirmed && !deleting ? { background: 'var(--pink)', color: 'oklch(0.15 0 0)' } : { opacity: 0.5 }}
            onClick={doDelete}
            disabled={!confirmed || deleting}
          >
            {deleting ? 'Deleting…' : `Delete ${paths.length} file${paths.length !== 1 ? 's' : ''}`}
          </button>}
        </div>
      </div>
    </div>
  )
}

export default DeleteDialog

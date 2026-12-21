import React from 'react'
import { sendJSON, errorMessage } from '../lib/api.js'
import { ignoreIssue, keepIgnoringByDefault, unignoreIssue } from '../data/health.js'
import { toast } from './Toast.jsx'

// Ignore one issue on some tracks (an album check: on their album), with an
// optional reason; or, for an ignored issue, un-ignore it. An ignored issue
// counts as passing until it is un-ignored or its facts change.
//
// An album check (issue.album) can be ignored on the album as a whole, so it
// stays ignored when its files change ("always"; ticked by default for
// surplus and missing tracks only); else only this instance is.
//
// Props: paths, issue ({ key, ignored, album }), name (the issue's name, for
// the screen reader label), compact (a small text button, for chips),
// unignoreLabel (the un-ignore button's text), onChanged.

const sinceText = since => since ? new Date(since * 1000).toLocaleDateString() : null

/** "Ignored on 3/2/2026: reason; reason". */
export function ignoredNote(issue) {
  const date = sinceText(issue.since)
  const reasons = (issue.reasons ?? []).join('; ')
  return [date ? `Ignored on ${date}` : 'Ignored', reasons].filter(Boolean).join(': ')
}

export default function IgnoreIssue({ paths, issue, name, compact = false, unignoreLabel = 'Un-ignore', onChanged }) {
  const [open, setOpen] = React.useState(false)
  const [reason, setReason] = React.useState('')
  const [always, setAlways] = React.useState(() => keepIgnoringByDefault(issue))
  const wholeAlbum = !!issue.album && always
  const [busy, setBusy] = React.useState(false)
  const inputRef = React.useRef(null)
  React.useEffect(() => { if (open) inputRef.current?.focus() }, [open])
  const cls = compact ? 'text-btn' : 'btn ghost sm'
  const style = compact ? { fontSize: 11, color: 'var(--ink-3)', textDecoration: 'underline' } : undefined

  const run = async (fn, done) => {
    setBusy(true)
    try {
      await fn()
      toast(done, { tone: 'success' })
      setOpen(false)
      setReason('')
      onChanged?.()
    } catch (e) {
      toast(`${name}: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 })
    } finally { setBusy(false) }
  }

  if (issue.ignored) {
    return (
      <button type="button" className={cls} style={style} disabled={busy} aria-label={`Un-ignore ${name}`}
        onClick={() => run(() => unignoreIssue(sendJSON, paths, issue.key), `${name} counts again`)}>
        {unignoreLabel}
      </button>
    )
  }
  return (
    <span style={{ position: 'relative', display: 'inline-flex' }}>
      <button type="button" className={cls} style={style} disabled={busy} aria-expanded={open} aria-label={`Ignore ${name}…`}
        onClick={() => setOpen(o => !o)}>
        Ignore…
      </button>
      {open && (
        <form role="group" aria-label={`Ignore ${name}`}
          onSubmit={e => { e.preventDefault(); run(() => ignoreIssue(sendJSON, paths, issue.key, reason, { always: wholeAlbum }), `${name} ignored`) }}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }}
          style={{
            position: 'absolute', top: '100%', right: 0, zIndex: 30, marginTop: 4, width: 260, padding: 10,
            display: 'flex', flexDirection: 'column', gap: 8, background: 'var(--bg-1)', border: '1.5px solid var(--line)',
            boxShadow: '0 4px 16px rgb(0 0 0 / 0.25)', fontSize: 12, textAlign: 'left', whiteSpace: 'normal',
          }}>
          <span style={{ color: 'var(--ink-2)' }}>
            {wholeAlbum ? 'It stops counting on this album until you un-ignore it.' : 'It stops counting here until you un-ignore it, or until it changes.'}
          </span>
          {issue.album && (
            <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', color: 'var(--ink-2)' }}>
              <input type="checkbox" checked={always} onChange={e => setAlways(e.target.checked)} />
              Keep ignoring it when files are added, moved or retagged
            </label>
          )}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, color: 'var(--ink-3)' }}>
            Reason (optional)
            <input ref={inputRef} className="field" value={reason} maxLength={500} onChange={e => setReason(e.target.value)} />
          </label>
          <span style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button type="button" className="btn sm ghost" onClick={() => setOpen(false)}>Cancel</button>
            <button type="submit" className="btn sm primary" disabled={busy}>Ignore</button>
          </span>
        </form>
      )}
    </span>
  )
}

import React from 'react'
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import TagName from './TagName.jsx'
import { SEVERITY_WORD } from './integrityRuns.js'
import { BusyOverlay } from './JobProgress.jsx'
import {
  artText, bitrateText, confirmLabel, destinationText, initialChoices, mergeResults, reasonsText,
  removalBatches, removalPlan, resultText, sampleText, sizeText, tagValueText,
} from './duplicates.js'

// ─── DuplicatesDialog ─────────────────────────────────────────────────────────
//
// The Duplicates fix: each set of copies side by side (format, bitrate,
// sample rate, length, size, integrity hits, the tags that differ, art). The
// user picks the copy to keep in each set, or leaves a set as it is. The
// others are moved to the holding folder (the default) or deleted, only
// after the user confirms the list of files.
//
// Props:
//   paths     string[]   — the album's tracks
//   onChanged () => void — after files were removed
//   onClose   () => void

const fileName = p => p.split('/').pop() ?? p

function Art({ path }) {
  const [failed, setFailed] = React.useState(false)
  const box = { width: 56, height: 56, border: '1px solid var(--line)', background: 'var(--bg-3)', display: 'block' }
  if (failed) return <span style={{ ...box, display: 'inline-block' }} aria-hidden="true" />
  return <img src={`/api/art?path=${encodeURIComponent(path)}`} alt="" onError={() => setFailed(true)} style={{ ...box, objectFit: 'cover' }} />
}

const cell = { padding: '5px 8px', borderBottom: '1px solid var(--line-soft)', verticalAlign: 'top', fontSize: 12, minWidth: 170, maxWidth: 260, overflowWrap: 'anywhere' }
const head = { ...cell, minWidth: 90, color: 'var(--ink-3)', fontWeight: 400, textAlign: 'left', position: 'sticky', left: 0, background: 'var(--bg-1)' }

function DuplicateSet({ set, index, choice, onChoose }) {
  const name = `dup-set-${index}`
  const rows = [
    ['Format', c => c.format.toUpperCase()],
    ['Bitrate', c => bitrateText(c.audio?.bitrate)],
    ['Sample rate', c => sampleText(c.audio)],
    ['Length', c => c.duration || '—'],
    ['Size', c => sizeText(c.size)],
    ['Health', c => c.healthScore == null ? '—' : `${c.healthScore}%`],
    ['Integrity', c => c.integrity.length === 0 ? <span style={{ color: 'var(--green)' }}>No hits</span> : (
      <ul style={{ margin: 0, paddingLeft: 14 }}>
        {c.integrity.map(h => <li key={h.key}>{h.label ?? h.key}{h.severity ? ` (${SEVERITY_WORD[h.severity] ?? h.severity})` : ''}: {h.detail}</li>)}
      </ul>
    )],
    ['Art', c => <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}><Art path={c.path} /><span>{artText(c.pictureTypes)}</span></span>],
    ...set.tagDiffs.map(key => [<TagName key={key} tagKey={key} />, c => tagValueText(c.tags[key])]),
  ]
  return (
    <fieldset style={{ border: '1.5px solid var(--line)', background: 'var(--bg-1)', padding: '10px 12px', margin: 0, minWidth: 0 }}>
      <legend style={{ fontSize: 12, padding: '0 6px', color: 'var(--ink-2)' }}>
        {fileName(set.copies[0].path)} · {set.copies.length} copies · {reasonsText(set.reasons)}
      </legend>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead>
            <tr>
              <th scope="col" style={head}><span className="sr-only">Copy</span></th>
              {set.copies.map(c => (
                <th key={c.path} scope="col" style={{ ...cell, textAlign: 'left', fontWeight: 600 }}>
                  <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', cursor: 'pointer', minHeight: 32 }}>
                    <input type="radio" name={name} checked={choice === c.path} onChange={() => onChoose(c.path)} style={{ accentColor: 'var(--cyan)', marginTop: 2 }} />
                    <span>
                      <span className="mono" style={{ display: 'block' }}>{c.relativePath}</span>
                      <span style={{ fontWeight: 400, color: 'var(--ink-3)' }}>
                        Keep this one{c.path === set.suggested ? ' (suggested)' : ''}{c.copySuffix ? ' · copy suffix' : ''}
                      </span>
                    </span>
                  </label>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, value], i) => (
              <tr key={i}>
                <th scope="row" style={head}>{label}</th>
                {set.copies.map(c => <td key={c.path} style={cell}>{value(c)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {set.possible && (
        <div role="note" style={{ fontSize: 12, color: 'var(--yellow)', marginTop: 6 }}>
          Possibly not copies: these are in different folders (maybe different editions) and share only the audio fingerprint. Nothing is picked; choose only if you are sure.
        </div>
      )}
      {set.tagDiffs.length === 0 && <div style={{ fontSize: 11, color: 'var(--ink-4)', marginTop: 4 }}>The tags are the same on every copy.</div>}
      <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, color: 'var(--ink-3)', marginTop: 8, minHeight: 32, cursor: 'pointer' }}>
        <input type="radio" name={name} checked={choice === null} onChange={() => onChoose(null)} style={{ accentColor: 'var(--cyan)' }} />
        Leave these as they are
      </label>
    </fieldset>
  )
}

function ConfirmRemoval({ files, action, holdingFolder, onCancel, onConfirm }) {
  const confirmRef = React.useRef(null)
  React.useEffect(() => {
    const previous = document.activeElement
    confirmRef.current?.focus()
    const onKey = e => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); previous?.focus?.() }
  }, [onCancel])
  return (
    <div className="dialog-backdrop" style={{ zIndex: 130 }} onClick={onCancel}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="dup-confirm-title" aria-describedby="dup-confirm-body" onClick={e => e.stopPropagation()}
        style={{ background: 'var(--bg-1)', border: '1.5px solid var(--line)', padding: 20, maxWidth: 640, width: '100%', maxHeight: '85dvh', overflow: 'auto' }}>
        <h2 id="dup-confirm-title" style={{ margin: '0 0 10px', fontFamily: 'var(--f-display)', fontSize: 18 }}>
          {action === 'delete' ? 'Delete these files?' : 'Move these files to the holding folder?'}
        </h2>
        <div id="dup-confirm-body" style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
          {action === 'delete'
            ? <p style={{ margin: '0 0 8px', color: 'var(--pink)' }}>They are deleted from disk. This cannot be undone.</p>
            : <p style={{ margin: '0 0 8px' }}>They keep their path under <span className="mono">{holdingFolder}</span> in the library, and leave the index. A name already taken there gets a number: nothing is replaced.</p>}
          <ul style={{ margin: '0 0 8px', paddingLeft: 18, fontSize: 12 }}>
            {files.map(f => (
              <li key={f.path} style={{ overflowWrap: 'anywhere' }}>
                <span className="mono">{f.relativePath}</span>
                {action !== 'delete' && <span style={{ color: 'var(--ink-3)' }}> → <span className="mono">{destinationText(f.relativePath, action, holdingFolder)}</span></span>}
              </li>
            ))}
          </ul>
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button ref={confirmRef} type="button" className={`btn ${action === 'delete' ? 'danger' : 'primary'}`} onClick={onConfirm}>
            {confirmLabel(action, files.length, holdingFolder)}
          </button>
        </div>
      </div>
    </div>
  )
}

const DuplicatesDialog = ({ paths, onChanged, onClose }) => {
  const [data, setData] = React.useState(null) // null = loading
  const [loadError, setLoadError] = React.useState(null)
  const [choices, setChoices] = React.useState([])
  const [action, setAction] = React.useState('move')
  const [confirming, setConfirming] = React.useState(false)
  // While removing: sets done of the total, and whether Cancel was asked
  const [progress, setProgress] = React.useState(null)
  const stop = React.useRef(false)
  const [done, setDone] = React.useState(null)

  const load = React.useCallback(() => {
    setLoadError(null)
    sendJSON('/api/library/duplicates', 'POST', { paths }).then(d => {
      setData(d)
      setChoices(initialChoices(d.sets ?? []))
    }, e => setLoadError(errorMessage(e)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  React.useEffect(() => { load() }, [load])

  const sets = data?.sets ?? []
  const holdingFolder = data?.holdingFolder ?? '.graffiti-duplicates'
  const plan = removalPlan(sets, choices)
  const copies = new Map(sets.flatMap(s => s.copies).map(c => [c.path, c]))
  const files = plan.remove.map(p => copies.get(p) ?? { path: p, relativePath: p })

  // One request per set, so the dialog shows n of N and Cancel stops between sets
  const resolve = async () => {
    const batches = removalBatches(sets, choices)
    setConfirming(false)
    stop.current = false
    setProgress({ done: 0, total: batches.length })
    const results = []
    let failed = null
    for (const [i, batch] of batches.entries()) {
      if (stop.current) break
      try {
        results.push(await sendJSON('/api/library/duplicates/resolve', 'POST', { ...batch, action, confirmed: true }))
      } catch (e) {
        failed = errorMessage(e)
        break
      }
      setProgress({ done: i + 1, total: batches.length })
    }
    const result = mergeResults(results)
    const text = [results.length ? resultText(result) : '', failed ? `Stopped: ${failed}` : '', stop.current ? 'Cancelled' : ''].filter(Boolean).join('. ')
    const bad = failed || result.errors.length
    setDone(text)
    toast(text, { tone: bad ? 'error' : 'success', timeout: bad ? 8000 : undefined })
    setProgress(null)
    if (results.length) onChanged?.()
    load()
  }

  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={progress ? undefined : onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label="Duplicate tracks" aria-busy={progress ? true : undefined}
        style={{ width: 'min(96vw, 1100px)', maxHeight: '90dvh', boxShadow: '4px 4px 0 var(--cyan)', position: 'relative' }}>
        {progress && (
          <BusyOverlay title={action === 'delete' ? 'Deleting the copies…' : 'Moving the copies to the holding folder…'}
            done={progress.done} total={progress.total} unit={progress.total === 1 ? 'set' : 'sets'}
            onCancel={() => { stop.current = true }} />
        )}
        <div className="dialog-bar" style={{ padding: '8px 16px', minHeight: 48, gap: 12, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 14, letterSpacing: '0.04em' }}>DUPLICATE TRACKS</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose} style={{ padding: '3px 10px', fontSize: 11 }}>✕ Close</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, background: 'var(--bg-0)' }}>
          {loadError ? (
            <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>
              Could not load the copies: {loadError} <button className="btn sm" onClick={load}>Retry</button>
            </div>
          ) : data === null ? (
            <div role="status" style={{ fontSize: 12, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>Reading the copies…</div>
          ) : sets.length === 0 ? (
            <div role="status" style={{ fontSize: 13, color: 'var(--green)' }}>✓ No duplicates{done ? `. ${done}` : ''}</div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                Pick the copy to keep in each set. Nothing is removed until you confirm the list of files.
              </div>
              {sets.map((set, i) => (
                <DuplicateSet key={set.copies.map(c => c.path).join('\u0000')} set={set} index={i} choice={choices[i] ?? null}
                  onChoose={p => setChoices(cs => cs.map((c, j) => j === i ? p : c))} />
              ))}
              <fieldset style={{ border: 'none', padding: 0, margin: 0, display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                <legend style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 4 }}>The other copies</legend>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 32, cursor: 'pointer' }}>
                  <input type="radio" name="dup-action" checked={action === 'move'} onChange={() => setAction('move')} style={{ accentColor: 'var(--cyan)' }} />
                  Move to <span className="mono">{holdingFolder}</span>
                </label>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 32, cursor: 'pointer' }}>
                  <input type="radio" name="dup-action" checked={action === 'delete'} onChange={() => setAction('delete')} style={{ accentColor: 'var(--pink)' }} />
                  Delete
                </label>
              </fieldset>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {plan.remove.length > 0 && (
                  <button type="button" className="btn sm primary" onClick={() => setConfirming(true)}>
                    {action === 'delete' ? 'Delete' : 'Move'} {plan.remove.length} cop{plan.remove.length === 1 ? 'y' : 'ies'}…
                  </button>
                )}
                {done && <span role="status" style={{ fontSize: 12, color: 'var(--green)' }}>{done}</span>}
              </div>
            </>
          )}
        </div>
      </div>
      {confirming && (
        <ConfirmRemoval files={files} action={action} holdingFolder={holdingFolder}
          onCancel={() => setConfirming(false)} onConfirm={resolve} />
      )}
    </div>
  )
}

export default DuplicatesDialog

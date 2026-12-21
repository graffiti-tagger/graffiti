import React from 'react'
import { sendJSON, errorMessage } from '../lib/api.js'
import { jobClient } from '../lib/jobClient.js'
import { JobBar } from './JobProgress.jsx'
import { toast } from './Toast.jsx'
import { conflicts, confirmText, convertTagFormats, fileName, fileSteps, lossFiles, previewTagFormats, resultSummary, willConvert } from './tagFormats.js'

const shown = v => (Array.isArray(v) ? v.join('; ') : String(v ?? ''))

// One file of the preview: its reasons, the steps, and the conflicts with the value each side holds
function FilePreview({ file, conflict, allowLoss }) {
  const skipped = (!!file.notMoved?.length && !allowLoss) || (!!file.skipped && !file.notMoved?.length)
  const clashes = skipped ? [] : conflicts(file)
  return (
    <li style={{ borderBottom: '1px solid var(--line-soft)', padding: '8px 0', display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-2)', overflowWrap: 'anywhere' }}>{fileName(file.path)}</span>
      {file.reasons?.length > 0 && <span style={{ fontSize: 11, color: 'var(--yellow)' }}>{file.reasons.join(' · ')}</span>}
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: file.problem ? 'var(--pink)' : skipped ? 'var(--yellow)' : 'var(--ink-3)' }}>
        {fileSteps(file, allowLoss).map(step => <li key={step} style={step.startsWith('Will be lost') ? { color: 'var(--pink)' } : step.startsWith('Changes:') ? { color: 'var(--yellow)' } : undefined}>{step}</li>)}
      </ul>
      {clashes.length > 0 && !file.problem && (
        <table aria-label={`Conflicts in ${fileName(file.path)}`} style={{ fontSize: 11, marginLeft: 18, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ color: 'var(--ink-4)', textAlign: 'left' }}>
              <th style={{ paddingRight: 12, fontWeight: 400 }}>Conflict</th>
              <th style={{ paddingRight: 12, fontWeight: 400 }}>Main tag</th>
              <th style={{ fontWeight: 400 }}>{clashes[0].from}</th>
            </tr>
          </thead>
          <tbody>
            {clashes.map(f => (
              <tr key={f.key}>
                <td className="mono" style={{ paddingRight: 12 }}>{f.key}</td>
                <td style={{ paddingRight: 12, color: conflict === 'preferred' ? 'var(--green)' : 'var(--ink-4)' }}>{shown(f.current)}</td>
                <td style={{ color: conflict === 'other' ? 'var(--green)' : 'var(--ink-4)' }}>{shown(f.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  )
}

// ─── TagFormatsDialog ─────────────────────────────────────────────────────────
//
// Converts files to the tag formats of Settings → Tags → Tag formats: a
// preview of every change per file first, then a job once confirmed.
//
// Props:
//   paths      string[] — library files; those already matching are left out
//   onClose    () => void
//   onDone     () => void — after a run, to reload what shows the files
export default function TagFormatsDialog({ paths, onClose, onDone }) {
  const [conflict, setConflict] = React.useState(null) // null until the preview gives the setting
  const [preview, setPreview] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [job, setJob] = React.useState(null)
  const [result, setResult] = React.useState(null)
  // Per run, off by default: files whose unmovable data would be lost are skipped
  const [allowLoss, setAllowLoss] = React.useState(false)

  const [loading, setLoading] = React.useState(true)
  // The conflict choice the shown preview was made with: the run sends the
  // preview's fingerprints, which hold the choice, so a new choice is
  // previewed again (the old preview stays shown meanwhile)
  const previewed = React.useRef({ paths: null, conflict: null })
  React.useEffect(() => {
    const last = previewed.current
    if (last.paths === paths && conflict !== null && last.conflict === conflict) return
    let live = true
    if (last.paths !== paths) setPreview(null)
    setError(null)
    setLoading(true)
    previewTagFormats(sendJSON, paths, conflict ?? undefined)
      .then(p => {
        if (!live) return
        const used = p.prefs?.conflict ?? 'preferred'
        previewed.current = { paths, conflict: used }
        setPreview(p)
        setConflict(used)
      })
      .catch(e => { if (live) setError(errorMessage(e)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [paths, conflict])

  const files = preview?.files ?? []
  const ready = files.filter(f => !f.problem)
  const converting = willConvert(files, allowLoss)
  const losing = lossFiles(files)
  const blocked = files.filter(f => !f.problem && f.skipped && !f.notMoved?.length).length
  const anyConflict = ready.some(f => conflicts(f).length > 0)
  const running = !!job && !result

  const run = async () => {
    if (!window.confirm(confirmText(files, allowLoss))) return
    setJob({ status: 'running', done: 0, total: ready.length })
    try {
      const r = await convertTagFormats((url, body, opts) => jobClient.run(url, body, { ...opts, onStart: setJob, onUpdate: setJob }), ready, conflict, allowLoss)
      setResult(r)
      const warn = r?.failed?.length || r?.skipped?.length || r?.rescanFailed?.length
      toast(resultSummary(r), { tone: warn ? 'warn' : 'success', timeout: warn ? 8000 : undefined })
    } catch (e) {
      setResult({ converted: [], unchanged: 0, skipped: [], failed: [], rescanFailed: [] })
      toast(`Tag formats not converted: ${errorMessage(e)}`, { tone: e.cancelled ? 'warn' : 'error', timeout: 8000 })
    } finally {
      onDone?.()
    }
  }

  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={running ? undefined : onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label="Convert tag formats"
        style={{ width: 'min(92vw, 760px)', maxHeight: '90dvh', boxShadow: '4px 4px 0 var(--cyan)', display: 'flex', flexDirection: 'column' }}>
        <div className="dialog-bar" style={{ padding: '8px 16px', minHeight: 48, gap: 12, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 14, letterSpacing: '0.04em' }}>CONVERT TAG FORMATS</span>
          {preview && <span style={{ fontSize: 11, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>{converting.length} file{converting.length !== 1 ? 's' : ''} to convert{(losing.length && !allowLoss) || blocked ? `, ${(allowLoss ? 0 : losing.length) + blocked} skipped` : ''}</span>}
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose} style={{ padding: '3px 10px', fontSize: 11 }}>✕ Close</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--bg-0)' }}>
          <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
            Values move to the main tag under their usual names; nothing else in the file changes. Each file is written to a copy in its folder,
            checked (audio unchanged, tags read back) and only then put in place of the original. A file changed since the last scan is refused.
          </div>
          {error ? (
            <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>Could not preview: {error}</div>
          ) : !preview ? (
            <div style={{ fontSize: 12, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>Reading the files…</div>
          ) : files.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--green)' }}>✓ The tags already match your preference</div>
          ) : (
            <>
              <fieldset disabled={running || !!result || loading} style={{ border: 'none', padding: 0, margin: 0, display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                <legend style={{ fontSize: 12, color: 'var(--ink-2)', fontWeight: 600, marginBottom: 4 }}>When both tags hold a field{anyConflict ? '' : ' (no conflicts here)'}</legend>
                <label><input type="radio" name="tag-format-conflict" checked={conflict === 'preferred'} onChange={() => setConflict('preferred')} /> Keep the main tag&apos;s value</label>
                <label><input type="radio" name="tag-format-conflict" checked={conflict === 'other'} onChange={() => setConflict('other')} /> Take the removed tag&apos;s value</label>
              </fieldset>
              {losing.length > 0 && (
                <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ display: 'flex', gap: 6, alignItems: 'center', color: 'var(--ink-2)' }}>
                    <input type="checkbox" checked={allowLoss} disabled={running || !!result} onChange={e => setAllowLoss(e.target.checked)} />
                    Also convert files whose unmovable data would be lost
                  </label>
                  <span style={{ color: allowLoss ? 'var(--pink)' : 'var(--ink-3)', paddingLeft: 22 }}>
                    {allowLoss
                      ? `${losing.length} file${losing.length !== 1 ? 's' : ''} will lose data no format here can hold; each file below lists it.`
                      : `${losing.length} file${losing.length !== 1 ? 's have' : ' has'} data no format here can hold (for example PRIV or GEOB frames). ${losing.length !== 1 ? 'They are' : 'It is'} skipped and left unchanged.`}
                  </span>
                </div>
              )}
              <ul aria-label="Files" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {files.map(f => <FilePreview key={f.path} file={f} conflict={conflict} allowLoss={allowLoss} />)}
              </ul>
            </>
          )}
          {job && <JobBar job={job} label="Converting tag formats" />}
          {result && <div role="status" style={{ fontSize: 12, color: result.failed?.length ? 'var(--yellow)' : 'var(--green)' }}>{resultSummary(result)}</div>}
        </div>
        <div style={{ padding: '10px 16px', borderTop: '1.5px solid var(--line)', display: 'flex', gap: 8, justifyContent: 'flex-end', background: 'var(--bg-2)' }}>
          {result
            ? <button type="button" className="btn sm primary" onClick={onClose}>Done</button>
            : <button type="button" className="btn sm primary" disabled={!converting.length || running || loading} onClick={run}>{running ? 'Converting…' : `Convert ${converting.length} file${converting.length !== 1 ? 's' : ''}…`}</button>}
        </div>
      </div>
    </div>
  )
}

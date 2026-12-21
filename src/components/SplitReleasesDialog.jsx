import React from 'react'
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import { BusyOverlay } from './JobProgress.jsx'
import { confirmText, previewSplit, runSplit, shortPath, splitMoves, splitResultText } from './splitReleases.js'

// ─── SplitReleasesDialog ──────────────────────────────────────────────────────
//
// The split fix for an album whose folders mix releases: one folder per
// release, named by the path template, planned for the whole album. Every move is shown first; nothing moves until
// the user confirms. Tags are not changed. The folder's other files (images,
// .cue, .log) stay with the release with the most files, or are also copied
// to the other folders.
//
// Props:
//   paths     string[]   — the album's tracks
//   onChanged () => void — after files were moved
//   onClose   () => void

const name = p => p.split('/').pop() ?? p

function MoveList({ moves, base, copy }) {
  if (!moves.length) return null
  return (
    <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12 }}>
      {moves.map(m => (
        <li key={`${m.from}\u0000${m.to}`} style={{ overflowWrap: 'anywhere' }}>
          <span className="mono">{name(m.from)}</span>
          <span style={{ color: 'var(--ink-3)' }}> {copy || m.copy ? 'copied to' : '→'} <span className="mono">{shortPath(m.to, base)}</span></span>
        </li>
      ))}
    </ul>
  )
}

function FolderPlan({ plan }) {
  const base = plan.folder
  return (
    <section aria-label={`Split of ${name(plan.folder)}`} style={{ border: '1.5px solid var(--line)', background: 'var(--bg-1)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ fontSize: 12, color: 'var(--ink-2)' }}>From <span className="mono">{(plan.sources ?? [plan.folder]).map(f => shortPath(f, base)).join(', ')}</span></div>
      {plan.note && <div role="note" style={{ fontSize: 12, color: 'var(--yellow)' }}>{plan.note}</div>}
      {plan.releases.map(r => (
        <div key={r.id}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>
            {r.name[0].toUpperCase() + r.name.slice(1)}: <span className="mono" style={{ fontWeight: 400 }}>{shortPath(r.folder, base)}</span>
            {r.added && <span style={{ color: 'var(--yellow)', fontWeight: 400 }}> ({r.added} added)</span>}
          </div>
          {r.moves.length === 0
            ? <div style={{ fontSize: 12, color: 'var(--ink-3)', paddingLeft: 18 }}>{r.stays.length} file{r.stays.length !== 1 ? 's' : ''} already there</div>
            : <MoveList moves={r.moves} base={base} />}
        </div>
      ))}
      {plan.conflicts.length > 0 && (
        <div role="note" style={{ fontSize: 12, color: 'var(--pink)' }}>
          These stay where they are:
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {plan.conflicts.map(c => <li key={c.path}><span className="mono">{name(c.path)}</span>: {c.reason}{c.to ? ` (${shortPath(c.to, base)})` : ''}</li>)}
          </ul>
        </div>
      )}
      {plan.noRelease.length > 0 && (
        <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{plan.noRelease.length} file{plan.noRelease.length !== 1 ? 's' : ''} with no release ID stay where they are.</div>
      )}
      {(plan.folderFiles.length > 0 || plan.folderFilesNote) && (
        <div>
          <div style={{ fontSize: 12, fontWeight: 600 }}>Other files</div>
          {plan.folderFilesNote && <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{plan.folderFilesNote}</div>}
          <MoveList moves={plan.folderFiles} base={base} />
        </div>
      )}
    </section>
  )
}

const SplitReleasesDialog = ({ paths, onChanged, onClose }) => {
  const [folderFiles, setFolderFiles] = React.useState('majority')
  const [data, setData] = React.useState(null) // null = loading
  const [loadError, setLoadError] = React.useState(null)
  const [running, setRunning] = React.useState(false)
  const [done, setDone] = React.useState(null)

  const load = React.useCallback(() => {
    setLoadError(null)
    setData(null)
    previewSplit(sendJSON, paths, folderFiles).then(setData, e => setLoadError(errorMessage(e)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderFiles])
  React.useEffect(() => { load() }, [load])

  const folders = data?.folders ?? []
  const moves = splitMoves(folders)

  const split = async () => {
    if (!window.confirm(`${confirmText(folders)} Tags are not changed, and no file is replaced.`)) return
    setRunning(true)
    try {
      const result = await runSplit(sendJSON, paths, folders, folderFiles)
      const text = splitResultText(result)
      const bad = result.errors.length > 0
      setDone(text)
      toast(text, { tone: bad ? 'error' : 'success', timeout: bad ? 8000 : undefined })
      onChanged?.()
    } catch (e) {
      toast(`Split failed: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 })
    } finally {
      setRunning(false)
      load()
    }
  }

  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={running ? undefined : onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label="Split by release" aria-busy={running || undefined}
        style={{ width: 'min(96vw, 820px)', maxHeight: '90dvh', boxShadow: '4px 4px 0 var(--cyan)', position: 'relative' }}>
        {running && <BusyOverlay title="Moving the files…" />}
        <div className="dialog-bar" style={{ padding: '8px 16px', minHeight: 48, gap: 12, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 14, letterSpacing: '0.04em' }}>SPLIT BY RELEASE</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose} style={{ padding: '3px 10px', fontSize: 11 }}>✕ Close</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, background: 'var(--bg-0)' }}>
          {loadError ? (
            <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>
              Could not work out the split: {loadError} <button className="btn sm" onClick={load}>Retry</button>
            </div>
          ) : data === null ? (
            <div role="status" style={{ fontSize: 12, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>Working out the folders…</div>
          ) : folders.length === 0 ? (
            <div role="status" style={{ fontSize: 13, color: 'var(--green)' }}>✓ No folder here mixes releases{done ? `. ${done}` : ''}</div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                Each release gets the folder your path template gives it. File names and tags stay as they are. Nothing moves until you confirm.
              </div>
              {folders.map(plan => <FolderPlan key={plan.folder} plan={plan} />)}
              <fieldset style={{ border: 'none', padding: 0, margin: 0, display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                <legend style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 4 }}>Folder images and other files</legend>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 32, cursor: 'pointer' }}>
                  <input type="radio" name="split-folder-files" checked={folderFiles === 'majority'} onChange={() => setFolderFiles('majority')} style={{ accentColor: 'var(--cyan)' }} />
                  Keep with the release with the most files
                </label>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 32, cursor: 'pointer' }}>
                  <input type="radio" name="split-folder-files" checked={folderFiles === 'copy'} onChange={() => setFolderFiles('copy')} style={{ accentColor: 'var(--cyan)' }} />
                  Also copy to every other release's folder
                </label>
              </fieldset>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="btn sm primary" disabled={!moves.length || running} onClick={split}>
                  Move {moves.length} file{moves.length !== 1 ? 's' : ''}…
                </button>
                {done && <span role="status" style={{ fontSize: 12, color: 'var(--green)' }}>{done}</span>}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default SplitReleasesDialog

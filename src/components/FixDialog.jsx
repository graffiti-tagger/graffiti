import React from 'react'
import ProcessPanel from './ProcessPanel.jsx'
import TagName, { tagHintId } from './TagName.jsx'
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import ArtDialog from '../views/library/ArtDialog.jsx'
import { artTargets } from '../views/library/coverArt.js'

// Apply tags to a library file via PUT /api/tags
async function applyLibraryTags(filePath, tags) {
  const res = await fetch(`/api/tags?path=${encodeURIComponent(filePath)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(tags),
  })
  if (!res.ok && res.status !== 204) {
    const e = await res.json().catch(() => ({}))
    throw new Error(`${filePath.split('/').pop()}: ${e.error ?? `HTTP ${res.status}`}`)
  }
}

// ─── FixDialog ────────────────────────────────────────────────────────────────
//
// Props:
//   paths     string[]      — library file paths to fix
//   scope     'track'|'album'
//   albumName string        — display name for the header
//   onClose   () => void

const FixDialog = ({ paths, scope, albumName, onClose }) => {
  const [activePaths, setActivePaths] = React.useState(new Set(paths))
  const [fixComplete, setFixComplete] = React.useState(false)
  const [completedCount, setCompletedCount] = React.useState(0)
  const [issues, setIssues] = React.useState(null) // null = loading
  const [issuesError, setIssuesError] = React.useState(null)
  const [artOpen, setArtOpen] = React.useState(false)

  const loadIssues = React.useCallback(() => {
    setIssues(null)
    setIssuesError(null)
    sendJSON('/api/library/health-issues', 'POST', { paths })
      .then(data => {
        if (!Array.isArray(data?.issues)) throw new Error('Unexpected response from /api/library/health-issues')
        setIssues(data.issues)
      })
      .catch(e => setIssuesError(errorMessage(e)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  React.useEffect(() => { loadIssues() }, [loadIssues])

  const handleFixComplete = React.useCallback(async (donePaths) => {
    setCompletedCount(donePaths.length)
    await sendJSON('/api/library/recompute-health', 'POST')
      .catch(e => toast(`Health scores were not recalculated: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 }))
    window.dispatchEvent(new CustomEvent('gt:library-refresh'))
    loadIssues()
    setFixComplete(true)
  }, [loadIssues])

  // The art step: missing art is not fixed by tags, so it is offered on its own
  const targets = artTargets(issues)
  const artStep = targets.length > 0 && (
    <div role="group" aria-label="Missing cover art" style={{ padding: '10px 12px', border: '1px solid var(--yellow)', background: 'color-mix(in oklch, var(--yellow) 6%, transparent)', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12, color: 'var(--ink-2)' }}>
        {targets.map(t => `${t.label} missing on ${t.missing}${t.total > 1 ? ` of ${t.total}` : ''} track${(t.total ?? t.missing) === 1 ? '' : 's'}`).join(' · ')}
      </div>
      <div style={{ fontSize: 11, color: 'var(--ink-4)' }}>From the Cover Art Archive, a folder image, another track or a file.</div>
      <button className="btn primary sm" onClick={() => setArtOpen(true)} style={{ alignSelf: 'flex-start' }}>Find cover art…</button>
    </div>
  )
  const artDialog = artOpen && (
    <ArtDialog albumObj={{ name: albumName ?? '', tracks: paths.map(path => ({ path })) }} targets={targets}
      onChanged={() => window.dispatchEvent(new CustomEvent('gt:library-refresh'))}
      onClose={() => { setArtOpen(false); loadIssues() }} />
  )

  const togglePath = (p) => setActivePaths(prev => {
    const next = new Set(prev)
    if (next.has(p)) next.delete(p); else next.add(p)
    return next
  })

  const headerLabel = albumName
    ? `FIX — ${albumName}`
    : scope === 'album' ? 'FIX ALBUM' : 'FIX TRACK'

  return (
    <div
      className="dialog-backdrop"
      style={{ zIndex: 110 }}
      onClick={onClose}
    >
      <div
        onClick={e => e.stopPropagation()}
        className="dialog"
        style={{
          width: 'min(92vw, 1200px)', height: 'min(90dvh, 820px)',
          boxShadow: '4px 4px 0 var(--cyan)',
        }}
      >
        {/* Header */}
        <div className="dialog-bar" style={{ padding: '8px 16px', minHeight: 48, gap: 12, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 14, letterSpacing: '0.04em' }}>{headerLabel}</span>
          <span style={{ fontSize: 11, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)', whiteSpace: 'nowrap', flexShrink: 0 }}>
            {paths.length} track{paths.length !== 1 ? 's' : ''}
          </span>
          {issues !== null && issues.length > 0 && (
            <span style={{ fontSize: 11, color: 'var(--yellow)', fontFamily: 'var(--f-mono)', whiteSpace: 'nowrap', flexShrink: 0 }}>
              · {issues.length} issue{issues.length !== 1 ? 's' : ''}
            </span>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose} style={{ padding: '3px 10px', fontSize: 11 }}>✕ Close</button>
        </div>

        {fixComplete ? (
          /* Success state */
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16 }}>
            <div style={{ fontSize: 52, color: 'var(--cyan)', lineHeight: 1 }}>✓</div>
            <div style={{ fontFamily: 'var(--f-display)', fontSize: 22, letterSpacing: '0.06em' }}>FIX COMPLETE</div>
            <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>
              {completedCount} track{completedCount !== 1 ? 's' : ''} processed · library health updated
            </div>
            {artStep}
            <button className="btn primary" onClick={onClose} style={{ marginTop: 8, padding: '8px 24px' }}>
              Close
            </button>
          </div>
        ) : (
          /* Two-column layout: left panel + process panel */
          <div className="dialog-split" style={{ background: 'var(--bg-0)' }}>
            {/* Left (top on phones): issues + track list */}
            <div className="dialog-side" style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto', background: 'var(--bg-1)' }}>

              {/* Issues section */}
              <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--line-soft)', flex: '0 0 auto' }}>
                <div style={{ fontSize: 10, fontFamily: 'var(--f-mono)', color: 'var(--ink-4)', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 7 }}>
                  Issues
                </div>
                {issuesError ? (
                  <div role="alert" style={{ fontSize: 11, color: 'var(--pink)' }}>
                    Could not load issues: {issuesError}{' '}
                    <button className="btn sm" onClick={loadIssues}>Retry</button>
                  </div>
                ) : issues === null ? (
                  <div style={{ fontSize: 11, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>Loading…</div>
                ) : issues.length === 0 ? (
                  <div style={{ fontSize: 11, color: 'var(--green)', display: 'flex', alignItems: 'center', gap: 5 }}>
                    <span>✓</span> No issues
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {issues.map(issue => {
                      const allMissing = issue.missing === issue.total
                      const color = allMissing ? 'var(--pink)' : 'var(--yellow)'
                      return (
                        <div key={issue.key} title={issue.hint} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ color, fontSize: 10, flexShrink: 0 }}>●</span>
                          <span style={{ fontSize: 12, flex: 1, color: 'var(--ink-2)', minWidth: 0, overflowWrap: 'anywhere' }}>
                            {issue.kind && issue.kind !== 'missing_tag' ? (issue.label ?? issue.key) : <TagName tagKey={issue.key} hintId={tagHintId('issue', issue.key)} />}
                          </span>
                          <span style={{ fontSize: 10, fontFamily: 'var(--f-mono)', color: 'var(--ink-4)', flexShrink: 0 }}>
                            {issue.missing}{issue.total > 1 ? `/${issue.total}` : ''}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {artStep && <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--line-soft)', flex: '0 0 auto' }}>{artStep}</div>}

              {/* Track list (with checkboxes for multi-track album) */}
              {paths.length > 1 && (
                <>
                  <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--line-soft)', fontSize: 11, color: 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' }}>
                    <span style={{ flex: 1 }}>Tracks to fix</span>
                    <button className="btn ghost" onClick={() => setActivePaths(new Set(paths))} style={{ padding: '1px 6px', fontSize: 10 }}>All</button>
                  </div>
                  <div style={{ flex: 1, overflow: 'auto' }}>
                    {paths.map(p => {
                      const filename = p.split('/').pop() ?? p
                      const active = activePaths.has(p)
                      return (
                        <div
                          key={p}
                          onClick={() => togglePath(p)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 8,
                            padding: '5px 12px',
                            borderBottom: '1px solid var(--line-soft)',
                            background: active ? 'color-mix(in oklch, var(--cyan) 8%, transparent)' : 'transparent',
                            cursor: 'pointer', userSelect: 'none',
                          }}
                        >
                          <input type="checkbox" checked={active} onChange={() => togglePath(p)} onClick={e => e.stopPropagation()} aria-label={filename}
                            style={{ accentColor: 'var(--cyan)', flex: '0 0 auto', pointerEvents: 'none' }} />
                          <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)', color: 'var(--ink-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {filename}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </div>

            {/* Right: process panel */}
            <ProcessPanel
              selected={activePaths}
              endpoint="/api/library/fix"
              replaygainEndpoint="/api/library/replaygain"
              mode="fix"
              albumScope={scope === 'album'}
              showRgWarning={scope === 'track'}
              applyTagsFn={applyLibraryTags}
              onFixComplete={handleFixComplete}
            />
          </div>
        )}
      </div>
      {artDialog}
    </div>
  )
}

export default FixDialog

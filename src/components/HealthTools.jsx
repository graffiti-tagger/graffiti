import React from 'react'
import { readSSEStream } from './ProcessPanel.jsx'
import CancelJobButton from './CancelJobButton.jsx'
import { getJob, cancelledText } from './jobs.js'
import BatchRefetchDialog from './BatchRefetchDialog.jsx'
import TagAuditDialog from './TagAuditDialog.jsx'
import PathReviewDialog from './PathReviewDialog.jsx'

// The library-wide tools on the Health page. Each opens the dialog or runs
// the job it ran from its old place (Library sidebar, Grid, Settings).

const refreshLibrary = () => window.dispatchEvent(new CustomEvent('gt:library-refresh'))

const Tool = ({ title, desc, children, status }) => (
  <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', flexDirection: 'column', gap: 8 }}>
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{title}</div>
        <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>{desc}</div>
      </div>
      <div style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}>{children}</div>
    </div>
    {status}
  </div>
)

// Library-wide ReplayGain: tracks missing it, or every track. Picks up a run
// started elsewhere (another tab, before a reload) and polls it.
function ReplayGainTool() {
  const [rg, setRg] = React.useState(null)
  const [error, setError] = React.useState(null)

  const start = async scope => {
    setError(null)
    try {
      const r = await fetch('/api/library/replaygain/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'Unable to start ReplayGain')
      if (!data.total) { setError('No tracks need ReplayGain.'); return }
      setRg({ running: true, total: data.total, done: 0, failed: 0, errors: [], jobId: data.jobId, status: 'running' })
    } catch (e) { setError(e.message) }
  }

  React.useEffect(() => {
    fetch('/api/library/replaygain/batch')
      .then(r => r.json())
      .then(s => { if (s?.running) setRg(s) })
      .catch(() => {})
  }, [])

  React.useEffect(() => {
    if (!rg?.running) return
    const id = setInterval(async () => {
      try {
        const s = await (await fetch('/api/library/replaygain/batch')).json()
        setRg(s)
        if (!s.running) refreshLibrary()
      } catch { /* retry on next tick */ }
    }, 2000)
    return () => clearInterval(id)
  }, [rg?.running])

  const status = (rg || error) && (
    <div role="status" style={{ fontSize: 12, color: error || rg?.failed ? 'var(--pink)' : 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }} title={rg?.errors?.join('\n')}>
      {error || <span>
        {rg.status === 'cancelled'
          ? `ReplayGain ${cancelledText({ done: rg.done, total: rg.total }, 'files').toLowerCase()}`
          : `ReplayGain ${rg.status === 'cancelling' ? 'cancelling' : rg.running ? 'running' : 'done'}: ${rg.done}/${rg.total}`}
        {rg.failed ? ` · ${rg.failed} failed` : ''}
      </span>}
      {rg?.running && rg.jobId && <CancelJobButton key={rg.jobId} jobId={rg.jobId} cancelling={rg.status === 'cancelling'} />}
    </div>
  )

  return (
    <Tool title="ReplayGain" desc="Scan with rsgain and write ReplayGain tags, for tracks missing them or for the whole library." status={status}>
      <button className="btn sm" disabled={rg?.running} onClick={() => start('missing')}>Missing</button>
      <button className="btn sm" disabled={rg?.running} onClick={() => {
        if (window.confirm('Re-scan ReplayGain for the entire library? This can take a long time.')) start('all')
      }}>All</button>
    </Tool>
  )
}

// Strip tags set to Ignored from every library file (moved from Settings → Tags)
function RemoveIgnoredTagsTool({ ignoredCount }) {
  const [running, setRunning] = React.useState(false)
  const [result, setResult] = React.useState(null)
  const [jobId, setJobId] = React.useState(null)

  const run = async () => {
    if (!window.confirm(`Remove the ${ignoredCount} ignored tag${ignoredCount !== 1 ? 's' : ''} from every file in the library?`)) return
    setRunning(true)
    setResult(null)
    try {
      const r = await fetch('/api/library/remove-ignored-tags', { method: 'POST' })
      if (!r.ok) {
        const d = await r.json().catch(() => ({}))
        throw new Error(d.error ?? `Request failed (${r.status})`)
      }
      let lastData = null
      const id = r.headers.get('X-Job-Id')
      if ((r.headers.get('Content-Type') ?? '').includes('text/event-stream')) {
        setJobId(id)
        for await (const event of readSSEStream(r)) lastData = event
      } else {
        // No ignored tags configured: plain JSON, nothing processed
        lastData = { total: 0 }
      }
      const job = id ? await getJob(id).catch(() => null) : null
      if (job?.status === 'cancelled') setResult({ cancelled: cancelledText(job) })
      else setResult({ ok: true, total: lastData?.total ?? '?' })
      refreshLibrary()
    } catch (e) {
      setResult({ error: e.message })
    } finally {
      setJobId(null)
      setRunning(false)
    }
  }

  const status = (result || (running && jobId)) && (
    <div role="status" style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', color: result?.error ? 'var(--pink)' : result?.cancelled ? 'var(--yellow)' : 'var(--green)' }}>
      {result && (result.error ? `Error: ${result.error}` : result.cancelled ? result.cancelled : `Done: ${result.total} files processed`)}
      {running && jobId && <CancelJobButton key={jobId} jobId={jobId} />}
    </div>
  )

  return (
    <Tool
      title="Remove ignored tags"
      desc={ignoredCount == null ? 'Delete tags set to Ignored from your files.'
        : ignoredCount === 0 ? 'No tags are set to Ignored in Settings → Tags.'
        : `Delete the ${ignoredCount} tag${ignoredCount !== 1 ? 's' : ''} set to Ignored from every file.`}
      status={status}
    >
      <button className="btn sm" disabled={running || !ignoredCount} onClick={run}>{running ? 'Removing…' : 'Remove…'}</button>
    </Tool>
  )
}

// refetchPaths, refetchAlbums: the albums with an issue a MusicBrainz lookup
// fills (healthFixes.ts); counting: their issues are still being loaded.
export default function HealthTools({ refetchPaths, refetchAlbums, counting, ignoredCount, onChanged }) {
  const [refetchOpen, setRefetchOpen] = React.useState(null)
  const [auditOpen, setAuditOpen] = React.useState(false)
  const [pathReviewOpen, setPathReviewOpen] = React.useState(false)

  return (
    <>
      <Tool
        title="Refetch unhealthy albums"
        desc={<>
          {refetchAlbums
            ? `Look up on MusicBrainz the ${refetchAlbums} album${refetchAlbums !== 1 ? 's' : ''} with tags it can fill (IDs, titles, dates, track numbers…). You see every change before it is written.`
            : counting ? 'Counting the albums MusicBrainz can fix…' : 'No album has tags MusicBrainz can fill.'}
          {' '}Albums whose only issues are art, ReplayGain, tags MusicBrainz doesn't give, or file checks are left out: their own fix is on each album.
        </>}
      >
        <button className="btn sm" disabled={counting || !refetchPaths.length} onClick={() => setRefetchOpen(refetchPaths)}>Refetch…</button>
      </Tool>
      <ReplayGainTool />
      <Tool title="Tag audit" desc="Compare the tags in your files with the library database, and repair files that differ.">
        <button className="btn sm" onClick={() => setAuditOpen(true)}>Run audit…</button>
      </Tool>
      <RemoveIgnoredTagsTool ignoredCount={ignoredCount} />
      <Tool title="Review file paths" desc="Find files that are not where your path template puts them, and move them.">
        <button className="btn sm" onClick={() => setPathReviewOpen(true)}>Review…</button>
      </Tool>

      {refetchOpen && <BatchRefetchDialog paths={refetchOpen} onClose={() => setRefetchOpen(null)} onComplete={onChanged} />}
      {auditOpen && <TagAuditDialog onClose={() => setAuditOpen(false)} onComplete={onChanged} />}
      {pathReviewOpen && <PathReviewDialog onClose={() => setPathReviewOpen(false)} onComplete={onChanged} />}
    </>
  )
}

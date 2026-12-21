import React from 'react'
import { getJSON, sendJSON, errorMessage } from '../lib/api.js'
import { jobClient, isActiveJob } from '../lib/jobClient.js'
import { useJobs } from '../hooks/useJobs.js'
import { JobBar } from './JobProgress.jsx'
import BatchRefetchDialog from './BatchRefetchDialog.jsx'
import TagAuditDialog from './TagAuditDialog.jsx'
import PathReviewDialog from './PathReviewDialog.jsx'
import TagFormatsDialog from './TagFormatsDialog.jsx'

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

// Library-wide ReplayGain: tracks missing it, or every track. A background
// job: its progress shows here and in the top bar, from the shared job stream,
// also for a run started in another tab or before a reload.
function ReplayGainTool() {
  const jobs = useJobs()
  const [error, setError] = React.useState(null)
  const [starting, setStarting] = React.useState(false)
  const job = jobs.find(j => j.kind === 'replaygain' && j.group === 'library-replaygain')
  const running = starting || isActiveJob(job)
  const wasRunning = React.useRef(false)
  React.useEffect(() => {
    if (wasRunning.current && !running) refreshLibrary()
    wasRunning.current = running
  }, [running])

  const start = async scope => {
    setError(null)
    setStarting(true)
    try {
      const data = await sendJSON('/api/library/replaygain/batch', 'POST', { scope })
      if (!data.total) setError('No tracks need ReplayGain.')
    } catch (e) { setError(errorMessage(e)) } finally { setStarting(false) }
  }

  const state = job?.result ?? { failed: 0, errors: [] }
  const status = (error || job) && (
    <div role="status" style={{ fontSize: 12, color: error || state.failed ? 'var(--pink)' : 'var(--ink-3)' }} title={state.errors?.join('\n')}>
      {error || <>
        <JobBar job={job} label="ReplayGain" />
        {state.failed ? <span>{state.failed} failed</span> : null}
      </>}
    </div>
  )

  return (
    <Tool title="ReplayGain" desc="Scan with rsgain and write ReplayGain tags, for tracks missing them or for the whole library. Runs in the background." status={status}>
      <button className="btn sm" disabled={running} onClick={() => start('missing')}>Missing</button>
      <button className="btn sm" disabled={running} onClick={() => {
        if (window.confirm('Re-scan ReplayGain for the entire library? This can take a long time.')) start('all')
      }}>All</button>
    </Tool>
  )
}

// Strip tags set to Ignored from every library file (moved from Settings → Tags).
// A background job, like library ReplayGain.
function RemoveIgnoredTagsTool({ ignoredCount }) {
  const [job, setJob] = React.useState(null)
  const [result, setResult] = React.useState(null)
  const running = !!job && isActiveJob(job)

  const run = async () => {
    if (!window.confirm(`Remove the ${ignoredCount} ignored tag${ignoredCount !== 1 ? 's' : ''} from every file in the library?`)) return
    setResult(null)
    setJob({ status: 'running', done: 0, total: 0 })
    try {
      const r = await jobClient.run('/api/library/remove-ignored-tags', undefined, { onStart: setJob, onUpdate: setJob })
      // No ignored tags configured: a plain reply, nothing processed
      setResult({ ok: true, total: r?.total ?? 0, changed: r?.changed, failed: r?.failed })
      refreshLibrary()
    } catch (e) {
      setResult(e.cancelled ? { cancelled: e.message } : { error: e.message })
      refreshLibrary()
    } finally {
      setJob(j => j && { ...j, status: j.status === 'running' ? 'done' : j.status })
    }
  }

  const status = (result || running) && (
    <div role="status" style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6, color: result?.error ? 'var(--pink)' : result?.cancelled ? 'var(--yellow)' : 'var(--green)' }}>
      {running && <JobBar job={job} label="Removing ignored tags" />}
      {result && (result.error ? `Error: ${result.error}` : result.cancelled ? result.cancelled : `Done: ${result.total} files checked${result.changed != null ? `, ${result.changed} changed` : ''}${result.failed ? `, ${result.failed} failed` : ''}`)}
    </div>
  )

  return (
    <Tool
      title="Remove ignored tags"
      desc={ignoredCount == null ? 'Delete tags set to Ignored from your files.'
        : ignoredCount === 0 ? 'No tags are set to Ignored in Settings → Tags.'
        : `Delete the ${ignoredCount} tag${ignoredCount !== 1 ? 's' : ''} set to Ignored from every file. Runs in the background.`}
      status={status}
    >
      <button className="btn sm" disabled={running || !ignoredCount} onClick={run}>{running ? 'Removing…' : 'Remove…'}</button>
    </Tool>
  )
}

// Converts every library file whose tag formats differ from the preference
// (Settings → Tags → Tag formats): the files the "Tag formats" check flags.
function TagFormatsTool({ onChanged }) {
  const [paths, setPaths] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [loading, setLoading] = React.useState(false)
  const open = async () => {
    setError(null)
    setLoading(true)
    try {
      const r = await getJSON('/api/library/tag-formats/candidates')
      if (!r?.paths?.length) setError('Every file\'s tags match your preference (as of the last scan).')
      else setPaths(r.paths)
    } catch (e) { setError(errorMessage(e)) } finally { setLoading(false) }
  }
  return (
    <Tool title="Tag formats" desc="Move tags in formats you don't want (ID3 on FLAC, APEv2 or ID3v1 on MP3, the other ID3v2 version) to the ones set in Settings → Tags → Tag formats. You see every change first."
      status={error && <div role="status" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{error}</div>}>
      <button className="btn sm" disabled={loading} onClick={open}>{loading ? 'Finding files…' : 'Convert…'}</button>
      {paths && <TagFormatsDialog paths={paths} onDone={() => { refreshLibrary(); onChanged?.() }} onClose={() => setPaths(null)} />}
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
      <TagFormatsTool onChanged={onChanged} />
      <Tool title="Review file paths" desc="Find files that are not where your path template puts them, and move them.">
        <button className="btn sm" onClick={() => setPathReviewOpen(true)}>Review…</button>
      </Tool>

      {refetchOpen && <BatchRefetchDialog paths={refetchOpen} onClose={() => setRefetchOpen(null)} onComplete={onChanged} />}
      {auditOpen && <TagAuditDialog onClose={() => setAuditOpen(false)} onComplete={onChanged} />}
      {pathReviewOpen && <PathReviewDialog onClose={() => setPathReviewOpen(false)} onComplete={onChanged} />}
    </>
  )
}

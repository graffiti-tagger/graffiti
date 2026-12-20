import React from 'react'
import { toast } from './Toast.jsx'
import TagName from './TagName.jsx'
import { fingerprintReleases } from './releaseCandidates.js'
import ReleasePicker from './ReleasePicker.jsx'
import { promoteOutcome } from './promoteOutcome.js'
import { sendJSON, errorMessage } from '../lib/api.js'
import {
  PIPELINE_STEPS, blankFileStatus, applyProcessEvent, cancelFile, failFile, fileOutcome, statusBadge, summarizeOutcomes, stepText,
  resultHealth, acceptedResult, withAcceptedArt,
} from './processStatus.js'
import { artAfterAccept } from './acceptArt.js'
import CancelJobButton from './CancelJobButton.jsx'
import { getJob, cancelledText } from './jobs.js'
import { spectrogramUrl } from '../data/health.js'

export { PIPELINE_STEPS, blankFileStatus }

// ─── SSE stream reader ────────────────────────────────────────────────────────

export async function* readSSEStream(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const blocks = buf.split('\n\n')
    buf = blocks.pop() ?? ''
    for (const block of blocks) {
      const line = block.split('\n').find(l => l.startsWith('data: '))
      if (line) {
        try { yield JSON.parse(line.slice(6)) } catch { /* skip malformed */ }
      }
    }
  }
}

// ─── Pipeline constants ───────────────────────────────────────────────────────

const TONE_COLOR = {
  idle: 'var(--ink-4)', running: 'var(--cyan)', ok: 'var(--green)', warn: 'var(--yellow)', error: 'var(--pink)',
}
const STEP_ICON  = { pending: '·', running: '↻', ok: '✓', warn: '!', error: '✕', skipped: '—' }
const STEP_COLOR = {
  pending: 'var(--ink-4)', running: 'var(--cyan)',
  ok: 'var(--green)', warn: 'var(--yellow)', error: 'var(--pink)', skipped: 'var(--ink-4)',
}

// Fallback: 0-100 from pipeline step statuses. null when nothing has started yet.
function computePipelineHealth(steps) {
  const all = PIPELINE_STEPS.map(s => steps[s.id])
  if (all.every(s => s.status === 'pending')) return null
  const score = all.reduce((sum, s) => {
    if (s.status === 'ok')   return sum + 1
    if (s.status === 'warn') return sum + 0.4
    return sum
  }, 0)
  return Math.round((score / all.length) * 100)
}

function healthColor(pct) {
  return pct >= 80 ? 'var(--green)' : pct >= 50 ? 'var(--yellow)' : 'var(--pink)'
}

export function groupByAlbum(paths) {
  const groups = new Map()
  for (const p of paths) {
    const dir = p.substring(0, p.lastIndexOf('/'))
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir).push(p)
  }
  return [...groups.entries()].map(([dir, trackPaths]) => ({
    dir,
    name: dir.split('/').pop() || dir,
    paths: trackPaths,
  }))
}

// ─── FileStatusRow ────────────────────────────────────────────────────────────

// The raw text behind a short message (tool output, HTTP error), on request.
const Details = ({ label = 'details', text }) => (
  <details style={{ fontSize: 10, margin: '1px 0 3px' }}>
    <summary style={{ cursor: 'pointer', color: 'var(--ink-4)' }}>{label}</summary>
    <pre style={{
      margin: '3px 0 0', padding: '6px 8px', background: 'var(--bg-2)', color: 'var(--ink-3)',
      fontFamily: 'var(--f-mono)', fontSize: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 180, overflow: 'auto',
    }}>{text}</pre>
  </details>
)

// A fake lossless hit: its spectrogram, on request (ffmpeg draws it, which takes a moment)
function SpectrogramToggle({ path }) {
  const [open, setOpen] = React.useState(false)
  const name = path.split('/').pop()
  return (
    <div style={{ margin: '2px 0 4px' }}>
      <button type="button" className="btn sm" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Hide spectrogram' : 'Show spectrogram'}</button>
      {open && (
        <img src={spectrogramUrl(path)} alt={`Spectrogram of ${name}: time across, frequency up. A flat ceiling where the treble stops means a lossy source.`}
          style={{ display: 'block', width: '100%', maxWidth: 640, marginTop: 6, border: '1px solid var(--line)', background: 'var(--bg-3)', minHeight: 60 }} />
      )}
    </div>
  )
}

const FileStatusRow = ({ path: filePath, status: fs }) => {
  const filename = filePath.split('/').pop()
  const outcome = fileOutcome(fs)
  const badge = statusBadge(fs)
  const activeSteps = PIPELINE_STEPS.filter(s => fs.steps[s.id].status !== 'pending')
  const stepDetails = activeSteps.map(step => ({ step, ...stepText(fs.steps[step.id]) })).filter(s => s.detail)
  // A health score means nothing for a file that failed
  const health = outcome === 'failed' ? null : resultHealth(fs.result) ?? computePipelineHealth(fs.steps)
  const hColor = health != null ? healthColor(health) : 'var(--ink-4)'
  const isActive = fs.phase !== 'idle' && fs.phase !== 'promoted'

  return (
    <div style={{ padding: '8px 16px 8px 28px', borderBottom: '1px solid var(--line-soft)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: activeSteps.length ? 5 : 0 }}>
        <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)', color: 'var(--ink-3)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {filename}
        </span>
        {health != null && (
          <span title="Tag health" style={{ fontSize: 13, fontWeight: 700, fontFamily: 'var(--f-mono)', color: hColor, flex: '0 0 auto', transition: 'color 0.4s ease', minWidth: 38, textAlign: 'right' }}>
            {health}%
          </span>
        )}
        <span data-testid="file-status" style={{ fontSize: 10, color: TONE_COLOR[badge.tone], fontWeight: 700, letterSpacing: '0.06em', flex: '0 0 auto' }}>
          {badge.label}
        </span>
      </div>
      {fs.error && (
        <div style={{ fontSize: 11, color: 'var(--pink)', margin: '2px 0 4px', wordBreak: 'break-word' }}>
          {fs.error}
          {fs.errorDetail && <Details text={fs.errorDetail} />}
        </div>
      )}
      {outcome === 'review' && fs.reason && (
        <div style={{ fontSize: 11, color: 'var(--yellow)', margin: '2px 0 4px', wordBreak: 'break-word' }}>
          Needs review: {fs.reason}
        </div>
      )}
      {fs.note && (
        <div style={{ fontSize: 10, fontFamily: 'var(--f-mono)', color: 'var(--yellow)', margin: '2px 0 4px', wordBreak: 'break-word' }}>
          {fs.note}
        </div>
      )}
      {activeSteps.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 12px', marginBottom: isActive ? 6 : 0 }}>
          {activeSteps.map(step => {
            const s = fs.steps[step.id]
            const { message } = stepText(s)
            return (
              <span key={step.id} style={{ fontSize: 10, display: 'flex', alignItems: 'baseline', gap: 3, minWidth: 0 }}>
                <span style={{ color: STEP_COLOR[s.status] ?? 'var(--ink-4)', fontWeight: 700 }}>
                  {STEP_ICON[s.status] ?? '·'}
                </span>
                <span style={{ color: 'var(--ink-4)' }}>{step.label}</span>
                {message && (
                  <span style={{ color: s.status === 'error' ? 'var(--pink)' : s.status === 'warn' ? 'var(--yellow)' : 'var(--ink-4)', wordBreak: 'break-word' }}>
                    {message}
                  </span>
                )}
              </span>
            )
          })}
        </div>
      )}
      {/lossy-sourced/i.test(fs.steps.audio?.message ?? '') && <SpectrogramToggle path={filePath} />}
      {stepDetails.map(({ step, detail }) => (
        // The file-level error already shows this detail
        detail === fs.errorDetail ? null : <Details key={step.id} label={`${step.label}: details`} text={detail} />
      ))}
      {isActive && health != null && (
        <div style={{ height: 3, background: 'var(--bg-3)', overflow: 'hidden' }}>
          <div style={{
            height: '100%',
            width: `${health}%`,
            background: hColor,
            transition: 'width 0.5s ease, background 0.5s ease',
          }} />
        </div>
      )}
    </div>
  )
}

// ─── AlbumReviewDialog ────────────────────────────────────────────────────────

// Shown under each tag's display name (Settings → Tags)
const SHARED_FIELDS = ['albumartist', 'album', 'date']

const leadingNumber = v => { const m = /^\s*(\d+)/.exec(String(v ?? '')); return m ? Number(m[1]) : Infinity }

// The release picker for one inbox album. Without a release (nothing chosen
// yet, or no match), the album and track fields can be typed in instead.
// applyTagsFn: async (path, tags) => void — defaults to POST /api/inbox/apply-tags
// persistPrefsFn: async (prefsToSet, prefsToClear) => void — optional, saves which tags the user unticked
export const AlbumReviewDialog = ({ group, fileStatuses, onAccepted, onClose, applyTagsFn, persistPrefsFn }) => {
  const firstWithResult = group.paths.find(p => fileStatuses[p]?.result?.bestMatch)
  const masterResult = firstWithResult ? fileStatuses[firstWithResult]?.result : null
  const firstExistingTags = fileStatuses[group.paths[0]]?.result?.existingTags ?? {}

  // Typed in when no release is selected
  const [sharedTags, setSharedTags] = React.useState(() => ({
    albumartist: firstExistingTags.albumartist ?? '',
    album:       firstExistingTags.album ?? '',
    date:        firstExistingTags.date ?? '',
  }))
  const [trackTags, setTrackTags] = React.useState(() => Object.fromEntries(group.paths.map(p => {
    const e = fileStatuses[p]?.result?.existingTags ?? {}
    return [p, { title: e.title ?? '', artist: e.artist ?? '', tracknumber: e.tracknumber ?? '', discnumber: e.discnumber ?? '' }]
  })))
  const [selected, setSelected] = React.useState(null)

  const results = React.useMemo(() => group.paths.map(p => ({ path: p, result: fileStatuses[p]?.result })), [group.paths, fileStatuses])
  const rankInput = React.useMemo(() => ({
    fingerprint: fingerprintReleases(results.map(({ path, result }) => ({ path, releases: result?.bestMatch?.releases }))),
    album: firstExistingTags.album ?? '',
    albumArtist: firstExistingTags.albumartist || firstExistingTags.artist || '',
    fileReleaseIds: results.map(r => r.result?.existingTags?.musicbrainz_releaseid).filter(Boolean),
    fileReleaseGroupIds: results.map(r => r.result?.existingTags?.musicbrainz_releasegroupid).filter(Boolean),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [results])
  const matches = React.useMemo(() => results.map(({ path, result }) => ({
    path, recordingId: result?.bestMatch?.id ?? null, acoustidId: result?.acoustidMatches?.[0]?.acoustidId ?? null,
  })), [results])
  const initialSearch = React.useMemo(() => ({
    artist: firstExistingTags.albumartist || firstExistingTags.artist || '', album: firstExistingTags.album ?? '',
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [])
  const [cachedSearch] = React.useState(() => {
    for (const { result } of results) if (result?.mbSearchCandidates?.length > 0) return result.mbSearchCandidates
    return null
  })

  const orderedPaths = React.useMemo(() => [...group.paths].sort((a, b) => {
    const ta = trackTags[a] ?? {}, tb = trackTags[b] ?? {}
    return (leadingNumber(ta.discnumber || 1) - leadingNumber(tb.discnumber || 1))
      || (leadingNumber(ta.tracknumber) - leadingNumber(tb.tracknumber))
  }), [group.paths, trackTags])

  const defaultApplyTags = async (p, tags) => {
    const res = await fetch('/api/inbox/apply-tags', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p, tags }),
    })
    if (!res.ok) {
      const e = await res.json().catch(() => ({}))
      throw new Error(`${p.split('/').pop()}: ${e.error ?? `HTTP ${res.status}`}`)
    }
  }
  const applyFn = applyTagsFn ?? defaultApplyTags

  // A release: write the ticked changes
  const acceptRelease = async ({ release, writes, prefsToSet, prefsToClear }) => {
    for (const { path: p, tags } of writes) await applyFn(p, tags)
    if (persistPrefsFn) await persistPrefsFn(prefsToSet, prefsToClear)
    // Accepting is the confirmation art waits for: the release's cover goes
    // into the tracks without one (unless turned off in Settings)
    const art = await artAfterAccept(group.paths, release)
    onAccepted(group.paths, art)
  }

  // No release: write the typed-in fields
  const acceptTyped = async () => {
    for (const p of group.paths) await applyFn(p, { ...sharedTags, ...trackTags[p] })
    onAccepted(group.paths)
  }

  // Fingerprint confidence only describes the selected release if fingerprints point at it.
  const pct = masterResult?.confidence != null && (!selected || selected.support > 0)
    ? Math.round(masterResult.confidence * 100) : null
  const n = group.paths.length

  const typedFields = (
    <>
      <div className="label" style={{ marginBottom: 10 }}>Album fields</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
        {SHARED_FIELDS.map(key => {
          const existing = firstExistingTags[key] ?? ''
          const showDiff = !!existing && (sharedTags[key] ?? '') !== existing
          return (
            <div key={key} style={{ display: 'grid', gridTemplateColumns: '110px minmax(0, 1fr)', alignItems: 'start', gap: 10 }}>
              <span className="label" style={{ margin: 0, paddingTop: 6 }}><TagName tagKey={key} /></span>
              <div>
                <input className="field" value={sharedTags[key] ?? ''}
                  onChange={e => setSharedTags(t => ({ ...t, [key]: e.target.value }))}
                  style={{ fontSize: 12, padding: '4px 8px', width: '100%',
                    borderColor: showDiff ? 'var(--cyan)' : undefined }} />
                {showDiff && (
                  <div style={{ fontSize: 10, color: 'var(--ink-4)', marginTop: 2, fontFamily: 'var(--f-mono)' }}>
                    file: {existing}
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <div className="label" style={{ marginBottom: 10 }}>Tracks</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {orderedPaths.map(p => {
          const filename = p.split('/').pop()
          const tt = trackTags[p] ?? {}
          const existingTitle = fileStatuses[p]?.result?.existingTags?.title ?? ''
          const mbTitle = fileStatuses[p]?.result?.bestMatch?.title ?? ''
          const showDiff = mbTitle && existingTitle && mbTitle !== existingTitle
          return (
            <div key={p} style={{ display: 'grid', gridTemplateColumns: '28px minmax(0, 1fr) 70px 44px', gap: 8, alignItems: 'start' }}>
              <span style={{ fontSize: 10, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)', textAlign: 'right', paddingTop: 5 }}>{tt.tracknumber || '?'}</span>
              <div>
                <input className="field" value={tt.title ?? ''}
                  onChange={e => setTrackTags(t => ({ ...t, [p]: { ...t[p], title: e.target.value } }))}
                  placeholder={filename}
                  style={{ fontSize: 12, padding: '3px 7px', width: '100%',
                    borderColor: showDiff ? 'var(--cyan)' : undefined }} />
                {showDiff && (
                  <div style={{ fontSize: 10, color: 'var(--ink-4)', marginTop: 2, fontFamily: 'var(--f-mono)',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    file: {existingTitle}
                  </div>
                )}
              </div>
              <input className="field" value={tt.tracknumber ?? ''}
                onChange={e => setTrackTags(t => ({ ...t, [p]: { ...t[p], tracknumber: e.target.value } }))}
                placeholder="Track #" style={{ fontSize: 12, padding: '3px 7px' }} />
              <input className="field" value={tt.discnumber ?? ''}
                onChange={e => setTrackTags(t => ({ ...t, [p]: { ...t[p], discnumber: e.target.value } }))}
                placeholder="Disc" style={{ fontSize: 12, padding: '3px 7px' }} />
            </div>
          )
        })}
      </div>
    </>
  )

  return (
    <div
      className="dialog-backdrop"
      style={{ zIndex: 200, '--backdrop': 'oklch(0 0 0 / 0.75)' }}
      onClick={onClose}
    >
      <div
        onClick={e => e.stopPropagation()}
        className="dialog"
        style={{ boxShadow: '4px 4px 0 var(--cyan)', width: 1200, maxHeight: '92dvh' }}
      >
        <div className="dialog-bar" style={{ padding: '12px 16px', borderBottom: '1.5px solid var(--line)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.04em' }}>
            {masterResult?.bestMatch ? 'REVIEW ALBUM' : 'TAG ALBUM'}
          </span>
          {pct != null && (
            <span style={{ fontSize: 11, fontWeight: 700, color: pct >= 85 ? 'var(--green)' : 'var(--yellow)', fontFamily: 'var(--f-mono)' }}>{pct}% confidence</span>
          )}
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 11, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 240 }}>{group.name}</span>
          <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>{n} tracks</span>
          <button className="btn ghost" aria-label="Close" onClick={onClose} style={{ padding: '3px 8px', fontSize: 11, flex: '0 0 auto' }}>✕</button>
        </div>
        <ReleasePicker
          paths={group.paths}
          rankInput={rankInput}
          initialSearch={initialSearch}
          initialSearchResults={cachedSearch}
          matches={matches}
          note={!masterResult?.bestMatch ? 'No AcoustID match — releases below come from searching MusicBrainz by album.' : null}
          onSelectionChange={setSelected}
          onApply={acceptRelease}
          onCancel={onClose}
          applyLabel={count => `✓ Tag ${n} track${n !== 1 ? 's' : ''} (${count} change${count !== 1 ? 's' : ''})`}
          noRelease={typedFields}
          onApplyNoRelease={acceptTyped}
          noReleaseApplyLabel={`✓ Tag ${n} track${n !== 1 ? 's' : ''}`}
        />
      </div>
    </div>
  )
}

// ─── ProcessPanel ─────────────────────────────────────────────────────────────
//
// Props:
//   selected           Set<string>  — file paths to process
//   endpoint           string       — SSE process endpoint (default: /api/inbox/process)
//   replaygainEndpoint string       — ReplayGain endpoint  (default: /api/inbox/replaygain)
//   mode               'inbox'|'fix' — 'fix' hides the Promote button
//   albumScope         boolean      — when false in fix mode, RG button is hidden with a note
//   showRgWarning      boolean      — show album RG warning (track-scope fix)
//   autoStartTrigger   number       — increment to auto-start processing
//   autoStart          boolean      — auto-start is active
//   onPromoted(paths)  function     — called after promote (inbox mode only)
//   copyPaths          Set<string>  — files to copy into the library, leaving the original in the inbox
//   onFixComplete(paths) function   — called when all tracks reach tagged/rg-done (fix mode)
//   applyTagsFn        async (path, tags) => void  — override tag-apply logic
//   persistPrefsFn     async (prefsToSet, prefsToClear) => void  — override pref persistence (defaults to library endpoint in fix mode)

const ProcessPanel = ({
  selected,
  endpoint = '/api/inbox/process',
  replaygainEndpoint = '/api/inbox/replaygain',
  mode = 'inbox',
  albumScope = true,
  showRgWarning = false,
  autoStartTrigger = 0,
  autoStart = false,
  copyPaths,
  onPromoted,
  onFixComplete,
  applyTagsFn,
  persistPrefsFn,
}) => {
  const [fileStatuses, setFileStatuses] = React.useState({})
  const [processing, setProcessing] = React.useState(false)
  // The server job behind the run, for Cancel; and how a cancelled run ended
  const [jobId, setJobId] = React.useState(null)
  const [cancelNote, setCancelNote] = React.useState(null)
  const [reviewGroup, setReviewGroup] = React.useState(null)
  const [rgRunning, setRgRunning] = React.useState(new Set())
  const [promoteRunning, setPromoteRunning] = React.useState(new Set())
  const autoRgTriggered = React.useRef(new Set())

  React.useEffect(() => {
    setFileStatuses(prev => {
      const next = {}
      for (const p of selected) next[p] = prev[p] ?? blankFileStatus()
      return next
    })
  }, [selected])

  const patchFile = (filePath, patch) =>
    setFileStatuses(prev => ({ ...prev, [filePath]: { ...prev[filePath], ...patch } }))

  const applyEvent = event =>
    setFileStatuses(prev => prev[event.path] ? { ...prev, [event.path]: applyProcessEvent(prev[event.path], event) } : prev)

  const failFiles = (paths, error) =>
    setFileStatuses(prev => {
      const next = { ...prev }
      for (const p of paths) if (next[p]) next[p] = failFile(next[p], error)
      return next
    })

  const startProcessing = React.useCallback(async (paths) => {
    if (processing || paths.length === 0) return
    setProcessing(true)
    setCancelNote(null)
    let cancelled = false
    setFileStatuses(prev => {
      const next = { ...prev }
      for (const p of paths) next[p] = { ...blankFileStatus(), phase: 'running' }
      return next
    })
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths }),
      })
      if (!res.ok || !res.body) {
        const d = await res.json().catch(() => ({}))
        const error = d.error ?? `Request failed (${res.status})`
        toast(`Processing failed: ${error}`, { tone: 'error' })
        failFiles(paths, `Not processed: ${error}`)
        return
      }
      const id = res.headers.get('X-Job-Id')
      setJobId(id)
      for await (const event of readSSEStream(res)) {
        // An error for the whole run comes with no path
        if (!event.path && event.phase === 'error') {
          toast(`Processing stopped: ${event.error ?? 'unknown error'}`, { tone: 'error' })
          continue
        }
        applyEvent(event)
      }
      if (id) {
        const job = await getJob(id).catch(() => null)
        if (job?.status === 'cancelled') {
          cancelled = true
          setCancelNote(cancelledText(job))
        }
      }
    } catch (e) {
      toast(`Processing stopped: ${errorMessage(e)}`, { tone: 'error' })
    } finally {
      // Anything the stream left unfinished did not complete
      setFileStatuses(prev => {
        const next = { ...prev }
        for (const p of paths) {
          if (next[p]?.phase === 'running') {
            next[p] = cancelled ? cancelFile(next[p]) : failFile(next[p], 'Processing stopped before this file finished')
          }
        }
        return next
      })
      setJobId(null)
      setProcessing(false)
    }
  }, [processing, endpoint])

  const lastTrigger = React.useRef(0)
  const startProcessingRef = React.useRef(startProcessing)
  React.useEffect(() => { startProcessingRef.current = startProcessing }, [startProcessing])
  React.useEffect(() => {
    if (autoStartTrigger <= lastTrigger.current) return
    lastTrigger.current = autoStartTrigger
    const t = setTimeout(() => {
      const paths = [...selected].filter(p => {
        const st = fileStatuses[p]
        return !st || st.phase === 'idle'
      })
      if (paths.length > 0) startProcessingRef.current(paths)
    }, 150)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartTrigger])

  const runReplayGain = async (group) => {
    const qualifiedPaths = group.paths.filter(p => {
      const ph = fileStatuses[p]?.phase
      return ph === 'tagged' || ph === 'done'
    })
    if (qualifiedPaths.length === 0) return
    setRgRunning(prev => new Set([...prev, group.dir]))
    try {
      const res = await fetch(replaygainEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: qualifiedPaths }),
      })
      if (!res.ok) { toast(`ReplayGain failed: ${(await res.json().catch(() => ({}))).error ?? res.status}`, { tone: 'error' }); return }
      for (const p of qualifiedPaths) patchFile(p, { phase: 'rg-done' })
    } catch (e) {
      toast(`ReplayGain failed: ${errorMessage(e)}`, { tone: 'error' })
    } finally {
      setRgRunning(prev => { const n = new Set(prev); n.delete(group.dir); return n })
    }
  }

  const promoteGroup = async (group) => {
    const rgPaths = group.paths.filter(p => fileStatuses[p]?.phase === 'rg-done')
    if (rgPaths.length === 0) return
    setPromoteRunning(prev => new Set([...prev, group.dir]))
    try {
      const res = await fetch('/api/inbox/promote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: rgPaths, copy: rgPaths.filter(p => copyPaths?.has(p)) }),
      })
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
      // Files promote could not move stay in the inbox, marked with the reason
      const { promoted, failed, message, leftBehind, notice, imagesNotice } = promoteOutcome(res.ok, data, rgPaths)
      setFileStatuses(prev => {
        const next = { ...prev }
        for (const f of failed) if (next[f.path]) next[f.path] = failFile(next[f.path], f.error)
        return next
      })
      for (const p of promoted) patchFile(p, { phase: 'promoted' })
      // In the library, but the original is still in the inbox: say so, as an FYI
      for (const w of leftBehind) patchFile(w.path, { note: w.warning })
      if (message) toast(message, { tone: 'error' })
      if (notice) toast(notice, { tone: 'warn', timeout: 12000 })
      if (imagesNotice) toast(imagesNotice, { tone: 'warn', timeout: 12000 })
      // Only leave the dialog for the library when the whole album made it
      if (promoted.length && !failed.length && onPromoted) onPromoted(promoted)
    } catch (e) {
      // Network failure: nothing is known to have moved, so leave the files as they are
      toast(`Moving to the library failed: ${errorMessage(e)}`, { tone: 'error' })
    } finally {
      setPromoteRunning(prev => { const n = new Set(prev); n.delete(group.dir); return n })
    }
  }

  const albumGroups = React.useMemo(() => groupByAlbum([...selected]), [selected])
  const summary = summarizeOutcomes([...selected].map(p => fileStatuses[p] ?? blankFileStatus()))

  // Auto-run ReplayGain when all tracks in a group are tagged and autoStart is on
  React.useEffect(() => {
    if (!autoStart) return
    for (const group of albumGroups) {
      if (autoRgTriggered.current.has(group.dir) || rgRunning.has(group.dir)) continue
      const phases = group.paths.map(p => fileStatuses[p]?.phase ?? 'idle')
      const allTaggedOrBetter = phases.length > 0 && phases.every(p => ['tagged', 'rg-done', 'promoted'].includes(p))
      const anyTagged = phases.some(p => p === 'tagged')
      if (allTaggedOrBetter && anyTagged && (mode === 'inbox' || albumScope)) {
        autoRgTriggered.current.add(group.dir)
        runReplayGain(group)
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileStatuses, albumGroups, autoStart])

  // In fix mode, notify parent when all tracks reach a terminal state
  React.useEffect(() => {
    if (mode !== 'fix' || !onFixComplete) return
    const allPaths = [...selected]
    if (allPaths.length === 0) return
    const allDone = allPaths.every(p => {
      const ph = fileStatuses[p]?.phase ?? 'idle'
      return ['tagged', 'rg-done', 'error'].includes(ph)
    })
    if (allDone) onFixComplete(allPaths.filter(p => ['tagged', 'rg-done'].includes(fileStatuses[p]?.phase ?? '')))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileStatuses])

  if (selected.size === 0) {
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: 'var(--ink-4)' }}>
        <span style={{ fontSize: 32, opacity: 0.3 }}>▶</span>
        <span style={{ fontSize: 13 }}>Select files to process</span>
      </div>
    )
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {showRgWarning && (
        <div style={{ padding: '7px 16px', background: 'color-mix(in oklch, var(--yellow) 10%, transparent)', borderBottom: '1px solid var(--line-soft)', fontSize: 11, color: 'var(--yellow)' }}>
          ⚠ Album ReplayGain won't be recalculated in single-track mode. Open Fix at album level to correct album gain.
        </div>
      )}
      <div style={{ padding: '0 16px', height: 44, display: 'flex', alignItems: 'center', gap: 10, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-1)', flex: '0 0 auto' }}>
        <span style={{ fontFamily: 'var(--f-display)', fontSize: 12, letterSpacing: '0.04em', color: 'var(--ink-3)' }}>
          {mode === 'fix' ? 'FIX' : 'PROCESS'}
        </span>
        <span style={{ fontSize: 12, color: 'var(--ink-4)', whiteSpace: 'nowrap' }}>{selected.size} file{selected.size !== 1 ? 's' : ''} · {albumGroups.length} album{albumGroups.length !== 1 ? 's' : ''}</span>
        <span data-testid="process-summary" style={{ flex: 1, minWidth: 0, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'right' }}>
          {cancelNote && !processing && (
            <span data-testid="process-cancelled" style={{ color: 'var(--yellow)', marginRight: summary.text ? 8 : 0 }}>{cancelNote}{summary.text ? ' ·' : ''}</span>
          )}
          {summary.text && (
            <span title={summary.text} style={{ color: summary.failed ? 'var(--pink)' : summary.review ? 'var(--yellow)' : summary.running ? 'var(--ink-3)' : 'var(--green)' }}>
              {summary.text}
            </span>
          )}
        </span>
        {processing && jobId && <CancelJobButton key={jobId} jobId={jobId} />}
        {!processing && [...selected].some(p => (fileStatuses[p]?.phase ?? 'idle') === 'idle') && (
          <button
            className="btn primary sm"
            onClick={() => startProcessing([...selected].filter(p => (fileStatuses[p]?.phase ?? 'idle') === 'idle'))}
          >
            ▶ {mode === 'fix' ? 'Analyse' : 'Process'}
          </button>
        )}
      </div>
      <div style={{ flex: 1, overflow: 'auto' }}>
        {albumGroups.map(group => {
          const phases = group.paths.map(p => fileStatuses[p]?.phase ?? 'idle')
          const allIdle     = phases.every(p => p === 'idle')
          const anyRunning  = phases.some(p => p === 'running')
          const outcomes    = group.paths.map(p => fileOutcome(fileStatuses[p]))
          const anyReview   = outcomes.includes('review')
          const failedCount = outcomes.filter(o => o === 'failed').length
          const allFinished = phases.every(p => ['done', 'tagged', 'rg-done', 'promoted', 'error'].includes(p))
          const canReview   = !anyRunning && phases.some(p => ['needs-review', 'done'].includes(p))
          const allTagged   = phases.every(p => ['tagged', 'rg-done', 'done'].includes(p)) && allFinished
          const allRgDone   = phases.every(p => ['rg-done', 'promoted'].includes(p))
          const isRgRunning = rgRunning.has(group.dir)
          const isPromoting = promoteRunning.has(group.dir)
          const showRg      = allTagged && !allRgDone && (mode === 'inbox' || albumScope)

          return (
            <div key={group.dir} style={{ borderBottom: '1.5px solid var(--line)' }}>
              <div style={{ padding: '7px 16px', background: 'var(--bg-2)', display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink-2)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {/^gt-inbox-/.test(group.name) ? '' : group.name}
                </span>
                <span style={{ fontSize: 10, color: 'var(--ink-4)' }}>{group.paths.length} tracks</span>
                {failedCount > 0 && <span style={{ fontSize: 10, color: 'var(--pink)', fontWeight: 700 }}>{failedCount} FAILED</span>}
                {anyReview && <span style={{ fontSize: 10, color: 'var(--yellow)', fontWeight: 700 }}>REVIEW NEEDED</span>}
              </div>
              {!allIdle && group.paths.map(p => (
                <FileStatusRow key={p} path={p} status={fileStatuses[p] ?? blankFileStatus()} />
              ))}
              {(canReview || showRg || allRgDone) && (
                <div style={{ padding: '8px 16px 10px', display: 'flex', gap: 8 }}>
                  {canReview && (
                    <button className="btn primary sm" onClick={() => setReviewGroup(group)}>
                      {anyReview ? 'Review Album…' : 'Apply Tags…'}
                    </button>
                  )}
                  {showRg && (
                    <button className="btn primary sm" onClick={() => runReplayGain(group)} disabled={isRgRunning}>
                      {isRgRunning ? 'Running…' : 'Scan ReplayGain'}
                    </button>
                  )}
                  {allRgDone && mode === 'inbox' && (
                    <button className="btn primary sm" onClick={() => promoteGroup(group)} disabled={isPromoting}>
                      {isPromoting ? 'Promoting…' : '→ Promote to Library'}
                    </button>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      {reviewGroup && (
        <AlbumReviewDialog
          group={reviewGroup}
          fileStatuses={fileStatuses}
          applyTagsFn={applyTagsFn}
          persistPrefsFn={persistPrefsFn ?? (mode === 'fix' ? async (prefsToSet, prefsToClear) => {
            try {
              await sendJSON('/api/library/musicbrainz/apply-tags', 'POST', { writes: [], prefsToSet, prefsToClear })
            } catch (e) {
              throw new Error(`Tags were written, but the ignored-field choices were not saved: ${errorMessage(e)}`, { cause: e })
            }
          } : null)}
          onAccepted={(paths, art) => {
            for (const p of paths) {
              const prev = withAcceptedArt(fileStatuses[p], art, p)
              patchFile(p, {
                phase: 'tagged',
                ...(prev ? { steps: prev.steps } : {}),
                result: acceptedResult(prev?.result),
              })
            }
            setReviewGroup(null)
          }}
          onClose={() => setReviewGroup(null)}
        />
      )}
    </div>
  )
}

export default ProcessPanel

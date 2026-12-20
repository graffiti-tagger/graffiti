import React from 'react'
import { jobClient } from '../lib/jobClient.js'
import { initialDryRun, albumStatusLabel, isResolved } from './batchRefetch.js'
import CancelJobButton from './CancelJobButton.jsx'
import { JobBar } from './JobProgress.jsx'
import LibraryReleaseDialog from './LibraryReleaseDialog.jsx'
import { cancelledText } from './jobs.js'

const STATUS_COLOR = {
  queued: 'var(--ink-4)', running: 'var(--cyan)', done: 'var(--green)',
  skipped: 'var(--yellow)', warn: 'var(--yellow)', error: 'var(--pink)', cancelled: 'var(--yellow)',
}

export default function BatchRefetchDialog({ paths, onClose, onComplete, automatic = false }) {
  const checkpointKey = React.useMemo(() => {
    let hash = 2166136261
    for (const char of [...paths].sort().join('\u0000')) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
    return `gt:batch-refetch:${automatic ? 'auto:' : ''}${(hash >>> 0).toString(16)}`
  }, [paths, automatic])
  const [checkpoint] = React.useState(() => {
    try { return JSON.parse(localStorage.getItem(checkpointKey) || 'null') } catch { return null }
  })
  const [events, setEvents] = React.useState([])
  const [statuses, setStatuses] = React.useState(() => checkpoint?.statuses ?? {})
  const [running, setRunning] = React.useState(false)
  const [started, setStarted] = React.useState(() => Boolean(checkpoint?.statuses && Object.keys(checkpoint.statuses).length))
  const [dryRun, setDryRun] = React.useState(() => initialDryRun(checkpoint))
  const [minScore, setMinScore] = React.useState(() => checkpoint?.minScore ?? 95)
  const [error, setError] = React.useState(null)
  // The server job behind the run, for Cancel; and how a cancelled run ended
  const [jobId, setJobId] = React.useState(null)
  const [job, setJob] = React.useState(null)
  const [cancelNote, setCancelNote] = React.useState(null)
  // The album whose release the user is choosing (its row's path)
  const [choosing, setChoosing] = React.useState(null)

  const callbackRef = React.useRef(onComplete)
  React.useEffect(() => { callbackRef.current = onComplete }, [onComplete])

  const run = async (runPaths, dryRunOverride = dryRun) => {
    if (running) return
    setStarted(true)
    setRunning(true)
    setError(null)
    setCancelNote(null)
    // A job: the events come over the shared job stream. Closing the
    // dialog doesn't stop it; the top bar shows it until it has finished.
    const onEvent = event => {
      setEvents(previous => [...previous, event])
      if (event.phase === 'album') {
        setStatuses(previous => ({
          ...previous,
          [event.path]: {
            ...previous[event.path], album: event.album, status: event.status, message: event.message,
            ...(event.paths ? { paths: event.paths } : {}),
            ...(event.albumartist ? { albumartist: event.albumartist } : {}),
          },
        }))
      } else if (event.phase === 'done') {
        setStatuses(previous => ({
          ...previous,
          [event.path]: {
            ...previous[event.path],
            album: event.album,
            albumartist: event.albumartist,
            paths: event.paths,
            status: 'done',
            previewed: dryRunOverride,
            healthBefore: event.healthBefore,
            healthAfter: event.healthAfter,
            diff: event.diff,
            nWritten: event.nWritten,
            nSkipped: event.nSkipped,
          },
        }))
      }
    }
    try {
      await jobClient.run('/api/library/refetch-albums',
        { paths: runPaths, dryRun: dryRunOverride, ...(automatic ? { minScore: Number(minScore) } : {}) },
        { onEvent, onStart: job => { setJobId(job.id); setJob(job) }, onUpdate: setJob })
    } catch (e) {
      if (e.cancelled) setCancelNote(cancelledText(e.job))
      else setError(e.message)
    } finally {
      setJobId(null)
      setRunning(false)
    }
  }

  React.useEffect(() => {
    const saved = { paths, statuses, dryRun, minScore, updatedAt: Date.now() }
    try { localStorage.setItem(checkpointKey, JSON.stringify(saved)) } catch { /* storage may be unavailable */ }
  }, [checkpointKey, paths, statuses, dryRun, minScore])

  React.useEffect(() => {
    if (!running && started && events.length > 0) {
      window.dispatchEvent(new CustomEvent('gt:library-refresh'))
      callbackRef.current?.()
    }
  }, [running, started, events.length])

  const statusEntries = Object.entries(statuses)
  const doneCount = statusEntries.filter(([, s]) => ['done', 'skipped', 'warn'].includes(s.status)).length

  const applyAlbum = (representativePath, albumPaths) => {
    setStatuses(previous => ({
      ...previous,
      [representativePath]: { ...previous[representativePath], status: 'queued' },
    }))
    run(albumPaths, false)
  }

  const resume = async () => {
    try {
    const completedRepresentatives = statusEntries.filter(([, s]) => isResolved(s.status)).map(([path]) => path)
    if (!completedRepresentatives.length) return run(paths)
    // The album and release of only the tracks in this run
    const response = await fetch('/api/library/track-albums', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [...new Set([...paths, ...completedRepresentatives])] }),
    })
    if (!response.ok) throw new Error('Could not load tracks for checkpoint resume')
    const tracks = new Map(((await response.json()).tracks ?? []).map(t => [t.path, t]))
    const completedTracks = completedRepresentatives.map(path => tracks.get(path)).filter(Boolean)
    const remaining = paths.filter(path => {
      const track = tracks.get(path)
      if (!track) return true
      return !completedTracks.some(done => {
        const doneRelease = done.musicbrainz_releaseid || done.release_id
        const trackRelease = track.musicbrainz_releaseid || track.release_id
        if (doneRelease && trackRelease) return doneRelease === trackRelease
        return (done.albumartist || done.artist || '') === (track.albumartist || track.artist || '') &&
          (done.album || '') === (track.album || '')
      })
    })
    if (remaining.length) run(remaining)
    else setError('Checkpoint has no unfinished albums.')
    } catch (e) { setError(e.message) }
  }

  const startNewRun = () => {
    setStatuses({})
    setEvents([])
    setError(null)
    setStarted(false)
  }

  const chosen = choosing && statuses[choosing]
  const chosenWritten = () => {
    setStatuses(previous => ({
      ...previous,
      [choosing]: { ...previous[choosing], status: 'done', previewed: false, healthAfter: null, message: 'Tags written from the release you chose' },
    }))
    window.dispatchEvent(new CustomEvent('gt:library-refresh'))
    callbackRef.current?.()
  }

  return (
    <>
    {chosen && (
      <LibraryReleaseDialog
        paths={chosen.paths}
        artist={chosen.albumartist ?? ''}
        album={chosen.album ?? ''}
        onClose={() => setChoosing(null)}
        onApplied={chosenWritten}
      />
    )}
    <div className="dialog-backdrop" style={{ zIndex: 200 }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" style={{ boxShadow: '4px 4px 0 var(--cyan)', width: 700, maxHeight: '85dvh' }}>
        <div className="dialog-bar" style={{ padding: '14px 20px', borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 13 }}>BATCH REFETCH</span>
          <span style={{ flex: 1 }} />
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--ink-3)' }}>
            <input type="checkbox" checked={dryRun} disabled={started} onChange={e => setDryRun(e.target.checked)} style={{ accentColor: 'var(--green)' }} />
            Dry run
          </label>
          <button className="btn ghost" aria-label={running ? 'Close; the refetch keeps running' : 'Close'} onClick={onClose} style={{ padding: '3px 10px', fontSize: 11 }}>✕</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: '16px 20px' }}>
          {!started && <p style={{ fontSize: 12, color: 'var(--ink-3)' }}>Ready to refetch metadata and cover art for {paths.length} tracks. Albums are processed sequentially with MusicBrainz rate limiting.</p>}
          {automatic && !started && <>
            <label style={{ fontSize: 12 }}>MusicBrainz search score greater than <input className="field" type="number" min="0" max="99" value={minScore} onChange={e => setMinScore(e.target.value)} style={{ width: 65 }} />%</label>
            <p style={{ fontSize: 11, color: 'var(--ink-3)' }}>This is MusicBrainz's search score, not the track/fingerprint match shown in manual search. Exact artist/album matches with the same track count are eligible; the first highest-scoring release is applied.</p>
          </>}
          {running && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
              {job ? <JobBar job={job} label={dryRun ? 'Previewing albums' : 'Refetching albums'} cancel={false} /> : <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>Starting…</span>}
              <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>You can close this dialog: the refetch keeps running, and the top bar shows it.</span>
            </div>
          )}
          {error && <div style={{ color: 'var(--pink)', fontSize: 12, marginBottom: 10 }}>{error}</div>}
          {cancelNote && !running && <div data-testid="refetch-cancelled" style={{ color: 'var(--yellow)', fontSize: 12, marginBottom: 10 }}>{cancelNote}{dryRun ? '' : '. Albums written before the cancel keep their new tags.'}</div>}
          {statusEntries.map(([path, item]) => {
            return (
              <div key={path} style={{ padding: '8px 10px', borderBottom: '1px solid var(--line-soft)', display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'baseline' }}>
                <span style={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere', fontSize: 12 }}>{item.albumartist ? `${item.albumartist} — ` : ''}{item.album || path}</span>
                <span style={{ color: STATUS_COLOR[item.status] || 'var(--ink-4)', fontSize: 10, textTransform: 'uppercase' }}>{albumStatusLabel(item)}</span>
                {item.healthAfter != null && <span style={{ color: item.diff > 0 ? 'var(--green)' : 'var(--ink-3)', fontSize: 10 }}>{item.healthBefore}% → {item.healthAfter}% · {item.nWritten} updated · {item.nSkipped} skipped</span>}
                {dryRun && item.previewed && item.paths?.length > 0 && <button className="btn primary" disabled={running} onClick={() => applyAlbum(path, item.paths)} style={{ padding: '3px 8px', fontSize: 10 }}>Apply album</button>}
                {!running && item.paths?.length > 0 && ['done', 'skipped', 'warn', 'error'].includes(item.status) && (
                  <button className="btn" onClick={() => setChoosing(path)} style={{ padding: '3px 8px', fontSize: 10 }}
                    title="Pick the MusicBrainz release yourself and choose which tags to write">Choose release…</button>
                )}
                {item.message && <span style={{ color: item.status === 'error' ? 'var(--pink)' : item.status === 'warn' ? 'var(--yellow)' : 'var(--ink-4)', fontSize: 10 }}>{item.message}</span>}
              </div>
            )
          })}
          {events.filter(e => e.step).slice(-8).map((event, i) => (
            <div key={i} style={{ fontSize: 10, color: event.status === 'error' ? 'var(--pink)' : event.status === 'warn' ? 'var(--yellow)' : 'var(--ink-4)', padding: '2px 10px' }}>
              {event.step}: {event.status}{event.message ? ` — ${event.message}` : ''}
            </div>
          ))}
        </div>
        <div className="dialog-bar wrap" style={{ padding: '12px 20px', borderTop: '1.5px solid var(--line)', gap: 8, background: 'var(--bg-2)' }}>
          {!started && <button className="btn primary" disabled={!paths.length || (automatic && (minScore === '' || !Number.isFinite(Number(minScore)) || Number(minScore) < 0 || Number(minScore) >= 100))} onClick={() => run(paths)}>{automatic ? 'Start automatic refetch' : 'Start refetch'}</button>}
          {!running && started && !dryRun && <button className="btn" onClick={resume}>Resume unfinished</button>}
          {!running && started && automatic && <button className="btn" onClick={startNewRun}>Start new run</button>}
          {!running && started && dryRun && doneCount > 0 && <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>Apply each previewed album separately.</span>}
          {running && jobId && <CancelJobButton key={jobId} jobId={jobId} className="btn" />}
          {running && <button className="btn" onClick={onClose}>Close (keeps running)</button>}
          {!running && started && <button className="btn" onClick={onClose}>Close</button>}
          <span style={{ flex: 1 }} />
          {!running && started && <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{doneCount} albums completed · checkpoint saved</span>}
          {!running && started && <button className="btn primary" onClick={onClose}>Done</button>}
        </div>
      </div>
    </div>
    </>
  )
}

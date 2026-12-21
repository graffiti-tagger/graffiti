import React from 'react'
import ReleasePicker from './ReleasePicker.jsx'
import { artAfterAccept } from './acceptArt.js'
import { fingerprintReleases } from './releaseCandidates.js'
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import { jobClient, isActiveJob } from '../lib/jobClient.js'
import { cancelJob } from './jobs.js'
import { JobBar } from './JobProgress.jsx'
import { lookupStageText } from './lookupProgress.js'

// "Refetch from MusicBrainz" for library files: fingerprints the files, looks
// up their recordings and the album's own release (a server job, whose
// progress is shown track by track), then the shared release picker. Used by the library editor and by batch refetch for one album.
// onlyKeys: only these tags can be written (finding the release ID for cover art).
// addArt: false leaves cover art to the caller (the art step reloads its candidates).
export default function LibraryReleaseDialog({ paths, artist, album, onClose, onApplied, onlyKeys, title = 'MUSICBRAINZ — SELECT RELEASE', note, addArt = true }) {
  const [lookup, setLookup] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [job, setJob] = React.useState(null)
  const [stage, setStage] = React.useState(null)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  // Callers may pass a new array on each render ([track.path]): only a change
  // of the paths themselves starts the lookup again
  const pathsKey = JSON.stringify(paths)

  React.useEffect(() => {
    let live = true
    let started = null
    const cancel = j => cancelJob(j.id).catch(() => {})
    setJob(null); setStage(null)
    jobClient.run('/api/library/musicbrainz/lookup', { paths: JSON.parse(pathsKey) }, {
      onStart: j => {
        started = j
        // Closed before the server answered: stop it
        if (live) setJob(j); else cancel(j)
      },
      onUpdate: j => { started = j; if (live) setJob(j) },
      onEvent: e => { if (live) setStage(e) },
    })
      .then(data => { if (live) setLookup(data) })
      .catch(e => {
        if (!live) return
        // Cancelled with the job bar's Cancel: nothing to pick from
        if (e?.cancelled) onCloseRef.current()
        else setError(errorMessage(e))
      })
    return () => {
      live = false
      // Closed while the lookup runs: stop it
      if (started && (isActiveJob(started) || !started.status)) cancel(started)
    }
  }, [pathsKey])

  const rankInput = React.useMemo(() => lookup && ({
    fingerprint: fingerprintReleases(lookup.perPath ?? []),
    details: lookup.albumReleases ?? [],
    album: album ?? '',
    albumArtist: artist ?? '',
    fileReleaseIds: lookup.fileReleaseIds ?? [],
    fileReleaseGroupIds: lookup.fileReleaseGroupIds ?? [],
  }), [lookup, album, artist])
  const matches = React.useMemo(() => (lookup?.perPath ?? []).map(p => ({ path: p.path, recordingId: p.recordingId, acoustidId: p.acoustidId })), [lookup])
  const initialSearch = React.useMemo(() => ({ artist: artist ?? '', album: album ?? '' }), [artist, album])

  const apply = async ({ release, writes, prefsToSet, prefsToClear }) => {
    await sendJSON('/api/library/musicbrainz/apply-tags', 'POST', { writes, prefsToSet, prefsToClear })
    if (addArt) await artAfterAccept(paths, release)
    // Backfill AcoustID in the background: submit fingerprints with recording IDs.
    // The server queues the submissions and writes acoustid_id tags once AcoustID imports them.
    const recordingIds = {}
    for (const w of writes) {
      if (w.tags.musicbrainz_recordingid && !w.tags.acoustid_id) recordingIds[w.path] = w.tags.musicbrainz_recordingid
    }
    const submitPaths = Object.keys(recordingIds)
    if (submitPaths.length > 0) {
      sendJSON('/api/library/acoustid-submit', 'POST', { paths: submitPaths, recordingIds })
        .catch(e => toast(`Tags saved, but the AcoustID submit failed: ${errorMessage(e)}`, { tone: 'warn', timeout: 8000 }))
    }
    onApplied?.(writes)
    onClose()
  }

  const matched = (lookup?.perPath ?? []).filter(p => p.recordingId).length
  const fingerprintNote = lookup && [note, `Fingerprint matched ${matched} of ${paths.length} track${paths.length !== 1 ? 's' : ''}.`].filter(Boolean).join(' ')

  return (
    <div className="dialog-backdrop" style={{ zIndex: 210 }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label="Select a MusicBrainz release"
        style={{ border: '2px solid var(--line)', width: 780, maxHeight: '90dvh' }}>
        <div className="dialog-bar" style={{ padding: '14px 16px', borderBottom: '1px solid var(--line)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.04em', color: 'var(--cyan)' }}>{title}</span>
          <span style={{ flex: 1, fontSize: 11, color: 'var(--ink-4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {[artist, album].filter(Boolean).join(' — ')}
          </span>
          <button className="btn ghost" aria-label="Close" onClick={onClose} style={{ padding: '2px 8px', fontSize: 13 }}>✕</button>
        </div>
        {error && (
          <>
            <div role="alert" style={{ padding: '20px 16px', fontSize: 13, color: 'var(--pink)' }}>MusicBrainz lookup failed: {error}</div>
            <div className="dialog-bar" style={{ padding: '12px 16px', borderTop: '1.5px solid var(--line)', justifyContent: 'flex-end' }}>
              <button className="btn" onClick={onClose}>Close</button>
            </div>
          </>
        )}
        {!error && !lookup && (
          <div style={{ padding: '20px 16px' }}>
            {job
              ? <JobBar job={job} label={lookupStageText(stage, paths.length)} />
              : <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>{lookupStageText(null, paths.length)}</div>}
          </div>
        )}
        {lookup && (
          <ReleasePicker
            paths={paths}
            rankInput={rankInput}
            initialSearch={initialSearch}
            matches={matches}
            note={fingerprintNote}
            onApply={apply}
            onCancel={onClose}
            onlyKeys={onlyKeys}
          />
        )}
      </div>
    </div>
  )
}

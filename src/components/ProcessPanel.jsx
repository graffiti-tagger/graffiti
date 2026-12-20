import React from 'react'
import { pressable } from '../lib/a11y.js'
import { toast } from './Toast.jsx'
import TagName from './TagName.jsx'
import { fingerprintReleases, rankReleaseCandidates } from './releaseCandidates.js'
import { promoteOutcome } from './promoteOutcome.js'
import { sendJSON, errorMessage } from '../lib/api.js'
import {
  PIPELINE_STEPS, blankFileStatus, applyProcessEvent, cancelFile, failFile, fileOutcome, statusBadge, summarizeOutcomes, stepText,
} from './processStatus.js'
import CancelJobButton from './CancelJobButton.jsx'
import { getJob, cancelledText } from './jobs.js'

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

// Returns 0-100 health based on mandatory tag presence (mirrors backend computeHealth).
// REQUIRED_TAGS in the pipeline: title, artist, album, albumartist, tracknumber, date (6) + cover art = 7.
const MANDATORY_COUNT = 7
function computeTagHealth(result) {
  if (!result?.tagIssues) return null
  const missingText = result.tagIssues.length
  const artOk       = result.artPresent ? 1 : 0
  return Math.round(((6 - missingText) + artOk) / MANDATORY_COUNT * 100)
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

const FileStatusRow = ({ path: filePath, status: fs }) => {
  const filename = filePath.split('/').pop()
  const outcome = fileOutcome(fs)
  const badge = statusBadge(fs)
  const activeSteps = PIPELINE_STEPS.filter(s => fs.steps[s.id].status !== 'pending')
  const stepDetails = activeSteps.map(step => ({ step, ...stepText(fs.steps[step.id]) })).filter(s => s.detail)
  // A health score means nothing for a file that failed
  const health = outcome === 'failed' ? null : computeTagHealth(fs.result) ?? computePipelineHealth(fs.steps)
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

const COUNTRY_NAMES = { GB: 'UK', US: 'US', DE: 'DE', FR: 'FR', JP: 'JP', AU: 'AU', CA: 'CA', XW: 'Worldwide', XE: 'Europe', XU: 'Universal' }
// Shown under each tag's display name (Settings → Tags)
const SHARED_FIELDS = ['albumartist', 'album', 'date']
// Artist is per track: a release often credits tracks differently from the album.
const TRACK_FIELDS = ['title', 'artist', 'tracknumber', 'discnumber']

const leadingNumber = v => { const m = /^\s*(\d+)/.exec(String(v ?? '')); return m ? Number(m[1]) : Infinity }

// applyTagsFn: async (path, tags) => void — defaults to POST /api/inbox/apply-tags
// persistPrefsFn: async (prefsToSet, prefsToClear) => void — optional, for persisting keep/accept decisions to DB
export const AlbumReviewDialog = ({ group, fileStatuses, onAccepted, onClose, applyTagsFn, persistPrefsFn }) => {
  const firstWithResult = group.paths.find(p => fileStatuses[p]?.result?.bestMatch)
  const masterResult = firstWithResult ? fileStatuses[firstWithResult]?.result : null
  const firstExistingTags = fileStatuses[group.paths[0]]?.result?.existingTags ?? {}

  const [sharedTags, setSharedTags] = React.useState(() => ({
    albumartist: firstExistingTags.albumartist ?? '',
    album:       firstExistingTags.album ?? '',
    date:        firstExistingTags.date ?? '',
  }))
  const [trackTags, setTrackTags] = React.useState(() => Object.fromEntries(group.paths.map(p => {
    const e = fileStatuses[p]?.result?.existingTags ?? {}
    return [p, { title: e.title ?? '', artist: e.artist ?? '', tracknumber: e.tracknumber ?? '', discnumber: e.discnumber ?? '' }]
  })))
  const [unmatchedPaths, setUnmatchedPaths] = React.useState(new Set())
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [ignoredKeys, setIgnoredKeys] = React.useState(new Set())
  const [hasProposedRelease, setHasProposedRelease] = React.useState(false)
  const [selectedId, setSelectedId] = React.useState(null)
  const [userPicked, setUserPicked] = React.useState(false)

  const toggleIgnore = (k) => setIgnoredKeys(prev => {
    const s = new Set(prev); s.has(k) ? s.delete(k) : s.add(k); return s
  })

  const [searchArtist, setSearchArtist] = React.useState(firstExistingTags.albumartist || firstExistingTags.artist || '')
  const [searchAlbum, setSearchAlbum] = React.useState(firstExistingTags.album ?? '')
  const [searchResults, setSearchResults] = React.useState(() => {
    for (const p of group.paths) {
      const c = fileStatuses[p]?.result?.mbSearchCandidates
      if (c?.length > 0) return c
    }
    return null
  })
  const [searchLoading, setSearchLoading] = React.useState(false)
  const [searchError, setSearchError] = React.useState(null)
  const [tracklistLoading, setTracklistLoading] = React.useState(false)

  const runSearch = React.useCallback(async (artist, album) => {
    if (!artist && !album) return
    setSearchLoading(true)
    setSearchError(null)
    try {
      const data = await sendJSON('/api/library/musicbrainz/search', 'POST', { artist, album })
      setSearchResults(Array.isArray(data?.releases) ? data.releases : [])
    } catch (e) {
      // Keep any earlier results; say the search failed rather than "no releases"
      setSearchError(errorMessage(e))
    } finally { setSearchLoading(false) }
  }, [])

  // No cached album search (e.g. it failed during processing): search once on open.
  React.useEffect(() => {
    if (searchResults === null && (searchArtist || searchAlbum)) runSearch(searchArtist, searchAlbum)
    else if (searchResults === null) setSearchResults([])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Fingerprint releases across ALL files in the album, merged with the album
  // search and ranked by fit (title, track count, artist, fingerprint support).
  const candidates = React.useMemo(() => rankReleaseCandidates({
    fingerprint: fingerprintReleases(group.paths.map(p => ({ path: p, result: fileStatuses[p]?.result }))),
    search: searchResults ?? [],
    album: firstExistingTags.album ?? '',
    albumArtist: firstExistingTags.albumartist || firstExistingTags.artist || '',
    fileCount: group.paths.length,
    fileReleaseIds: group.paths.map(p => fileStatuses[p]?.result?.existingTags?.musicbrainz_releaseid).filter(Boolean),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [group.paths, fileStatuses, searchResults])

  // Apply a release: fetch its tracklist and let the backend match each file to
  // its track by recording, disc/track number or title (never by list order).
  const selectRelease = React.useCallback(async (rel) => {
    setSelectedId(rel.id)
    setTracklistLoading(true)
    setIgnoredKeys(new Set())
    try {
      const files = group.paths.map(p => {
        const r = fileStatuses[p]?.result
        const e = r?.existingTags ?? {}
        return { path: p, tracknumber: e.tracknumber, discnumber: e.discnumber, title: e.title, recordingId: r?.bestMatch?.id }
      })
      const data = await sendJSON('/api/library/musicbrainz/release-tracklist', 'POST', { releaseId: rel.id, files })
      if (!data || typeof data !== 'object') throw new Error('Unexpected response from release-tracklist')
      setError(null)
      setSharedTags({
        albumartist:                data.artist || firstExistingTags.albumartist || '',
        album:                      data.title  || firstExistingTags.album || '',
        date:                       data.date?.slice(0, 4) || firstExistingTags.date || '',
        musicbrainz_releaseid:      data.id || rel.id,
        musicbrainz_artistid:       data.artistId ?? '',
        musicbrainz_releasegroupid: data.releaseGroupId ?? '',
      })
      const perTrack = {}
      const unmatched = new Set()
      for (const p of group.paths) {
        const r = fileStatuses[p]?.result
        const existing = r?.existingTags ?? {}
        const index = data.assignments?.[p]
        const track = index == null ? null : data.tracks[index]
        if (!track) {
          // Unmatched: keep the file's own track-level tags rather than guess.
          unmatched.add(p)
          perTrack[p] = {
            title: existing.title ?? '', artist: existing.artist ?? '',
            tracknumber: existing.tracknumber ?? '', discnumber: existing.discnumber ?? '',
          }
          continue
        }
        perTrack[p] = {
          title:                      track.title || existing.title || '',
          artist:                     track.artist || existing.artist || '',
          tracknumber:                track.number || existing.tracknumber || '',
          discnumber:                 track.discCount > 1 ? String(track.discNumber) : (existing.discnumber || ''),
          musicbrainz_recordingid:    track.recordingId ?? '',
          musicbrainz_releasetrackid: track.trackId ?? '',
          acoustid_id:                r?.acoustidMatches?.[0]?.acoustidId ?? '',
        }
      }
      setTrackTags(perTrack)
      setUnmatchedPaths(unmatched)
      setHasProposedRelease(true)
    } catch (e) {
      setError(`Could not load the release tracklist: ${errorMessage(e)}`)
    } finally { setTracklistLoading(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.paths, fileStatuses])

  // Propose the best-ranked release until the user picks one themselves. Waits
  // for the album search, so a fingerprint match can't jump ahead of it.
  const topId = candidates[0]?.id
  React.useEffect(() => {
    if (userPicked || searchResults === null || !topId || topId === selectedId) return
    selectRelease(candidates[0])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topId, searchResults, userPicked])

  const pickRelease = (rel) => { setUserPicked(true); selectRelease(rel) }

  // Show tracks in disc/track order of what will be written.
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

  const accept = async () => {
    setSaving(true); setError(null)
    const applyFn = applyTagsFn ?? defaultApplyTags
    try {
      for (const p of group.paths) {
        const shared = Object.fromEntries(
          Object.entries(sharedTags).filter(([k]) => !ignoredKeys.has(k))
        )
        const perTrack = Object.fromEntries(
          Object.entries(trackTags[p] ?? {}).filter(([k]) => !ignoredKeys.has(`${p}:${k}`))
        )
        const tags = { ...shared, ...perTrack }
        await applyFn(p, tags)
      }
      if (persistPrefsFn) {
        const prefsToSet = [], prefsToClear = []
        for (const p of group.paths) {
          for (const { key } of SHARED_FIELDS) {
            ;(ignoredKeys.has(key) ? prefsToSet : prefsToClear).push({ path: p, tagKey: key })
          }
          for (const { key } of TRACK_FIELDS) {
            const k = `${p}:${key}`
            ;(ignoredKeys.has(k) ? prefsToSet : prefsToClear).push({ path: p, tagKey: key })
          }
        }
        await persistPrefsFn(prefsToSet, prefsToClear)
      }
      onAccepted(group.paths)
    } catch (e) { setError(e.message) } finally { setSaving(false) }
  }

  // Fingerprint confidence only describes the selected release if fingerprints point at it.
  const selectedCandidate = candidates.find(c => c.id === selectedId)
  const pct = masterResult?.confidence != null && (!selectedCandidate || selectedCandidate.support > 0)
    ? Math.round(masterResult.confidence * 100) : null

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
          <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>{group.paths.length} tracks</span>
          <button className="btn ghost" aria-label="Close" onClick={onClose} style={{ padding: '3px 8px', fontSize: 11, flex: '0 0 auto' }}>✕</button>
        </div>
        <div style={{ overflow: 'auto', flex: 1 }}>
          <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)' }}>
            <div className="label" style={{ marginBottom: 6 }}>
              Release{candidates.length > 0 ? ` (${candidates.length} found)` : ''}
            </div>
            {!masterResult?.bestMatch && (
              <div style={{ fontSize: 11, color: 'var(--yellow)', marginBottom: 6 }}>
                No AcoustID match — releases below come from searching MusicBrainz by album.
              </div>
            )}
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
              <input className="field" value={searchArtist} onChange={e => setSearchArtist(e.target.value)}
                placeholder="Artist" style={{ fontSize: 11, padding: '3px 7px', flex: 1 }}
                onKeyDown={e => e.key === 'Enter' && runSearch(searchArtist, searchAlbum)} />
              <input className="field" value={searchAlbum} onChange={e => setSearchAlbum(e.target.value)}
                placeholder="Album" style={{ fontSize: 11, padding: '3px 7px', flex: 2 }}
                onKeyDown={e => e.key === 'Enter' && runSearch(searchArtist, searchAlbum)} />
              <button className="btn primary sm" onClick={() => runSearch(searchArtist, searchAlbum)} disabled={searchLoading || (!searchArtist && !searchAlbum)}>
                {searchLoading ? '…' : 'Search'}
              </button>
            </div>
            {searchError && !searchLoading && (
              <div role="alert" style={{ fontSize: 11, color: 'var(--pink)', marginBottom: 6 }}>MusicBrainz search failed: {searchError}</div>
            )}
            {candidates.length === 0 && !searchLoading && !searchError && searchResults !== null && (
              <div style={{ fontSize: 11, color: 'var(--ink-4)' }}>No releases found. Try a different search.</div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflowY: 'auto' }}>
              {candidates.map(rel => {
                const countryLabel = rel.country ? (COUNTRY_NAMES[rel.country] ?? rel.country) : null
                const selected = rel.id === selectedId
                return (
                  <div key={rel.id} {...pressable(() => pickRelease(rel), { disabled: tracklistLoading })} aria-pressed={selected} style={{
                    padding: '7px 10px', cursor: tracklistLoading ? 'wait' : 'pointer', fontSize: 12,
                    background: selected ? 'color-mix(in oklch, var(--cyan) 12%, transparent)' : 'var(--bg-2)',
                    border: `1.5px solid ${selected ? 'var(--cyan)' : 'var(--line)'}`,
                    display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center',
                    opacity: tracklistLoading && !selected ? 0.5 : 1,
                  }}>
                    <span style={{ fontWeight: 600, color: 'var(--ink-2)', flex: '1 1 160px' }}>
                      {rel.artist && <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{rel.artist} — </span>}
                      {rel.title}
                    </span>
                    <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', flex: '0 0 auto', fontSize: 11, color: 'var(--ink-4)' }}>
                      {rel.isCurrent && <span style={{ color: 'var(--green)' }} title="The files are already tagged with this release">current</span>}
                      {rel.date && <span style={{ fontFamily: 'var(--f-mono)' }}>{rel.date.slice(0, 4)}</span>}
                      {countryLabel && <span>{countryLabel}</span>}
                      {rel.format && <span style={{ color: 'var(--ink-3)' }}>{rel.format}</span>}
                      {rel.totalTracks > 0 && (
                        <span style={{ color: rel.trackCountMatch ? 'var(--green)' : 'var(--yellow)' }}
                          title={rel.trackCountMatch ? 'Same number of tracks as the files' : `${group.paths.length} files`}>
                          {rel.totalTracks} tracks
                        </span>
                      )}
                      {rel.support > 0 && (
                        <span title="Files whose audio fingerprint matched a recording on this release">
                          fingerprint {rel.support}/{group.paths.length}
                        </span>
                      )}
                      {rel.searchScore != null && <span style={{ color: rel.searchScore >= 80 ? 'var(--green)' : 'var(--yellow)' }}>{rel.searchScore}%</span>}
                      {rel.status && rel.status !== 'Official' && <span style={{ color: 'var(--yellow)' }}>{rel.status}</span>}
                      {rel.disambiguation && <span style={{ color: 'var(--cyan)', fontStyle: 'italic' }}>{rel.disambiguation}</span>}
                      <a href={`https://musicbrainz.org/release/${rel.id}`} target="_blank" rel="noreferrer"
                        onClick={e => e.stopPropagation()}
                        style={{ color: 'var(--ink-4)', textDecoration: 'none', fontSize: 10, opacity: 0.7 }}
                        title="Open on MusicBrainz">MB↗</a>
                    </span>
                  </div>
                )
              })}
            </div>
            {hasProposedRelease && unmatchedPaths.size > 0 && (
              <div style={{ fontSize: 11, color: 'var(--yellow)', marginTop: 8 }}>
                {unmatchedPaths.size} file{unmatchedPaths.size !== 1 ? 's' : ''} couldn't be matched to a track on this release
                by disc/track number or title; their track fields keep the file's values.
              </div>
            )}
          </div>
          <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)' }}>
            {hasProposedRelease ? (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr 1fr 44px', gap: '2px 8px', marginBottom: 6 }}>
                  <span className="label" style={{ margin: 0 }}>Album fields</span>
                  <span style={{ fontSize: 10, color: 'var(--ink-4)' }}>Current</span>
                  <span style={{ fontSize: 10, color: 'var(--ink-4)' }}>MusicBrainz</span>
                  <span style={{ fontSize: 10, color: 'var(--ink-4)', textAlign: 'center' }}>Keep</span>
                </div>
                {SHARED_FIELDS.map(key => {
                  const current  = firstExistingTags[key] ?? ''
                  const proposed = sharedTags[key] ?? ''
                  const differs  = proposed !== '' && proposed !== current
                  const kept     = ignoredKeys.has(key)
                  return (
                    <div key={key} style={{
                      display: 'grid', gridTemplateColumns: '110px 1fr 1fr 44px', gap: '2px 8px', alignItems: 'center',
                      padding: '5px 0',
                      background: differs && !kept ? 'color-mix(in oklch, var(--cyan) 8%, transparent)' : undefined,
                    }}>
                      <span style={{ fontSize: 11, color: 'var(--ink-4)' }}><TagName tagKey={key} /></span>
                      <span style={{ fontSize: 12, fontFamily: 'var(--f-mono)', color: 'var(--ink-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {current || <span style={{ opacity: 0.35 }}>—</span>}
                      </span>
                      <span style={{ fontSize: 12, fontFamily: 'var(--f-mono)',
                        color: kept ? 'var(--ink-4)' : (differs ? 'var(--cyan)' : 'var(--ink-2)'),
                        opacity: kept ? 0.4 : 1,
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {proposed || <span style={{ opacity: 0.35 }}>—</span>}
                      </span>
                      <div style={{ display: 'flex', justifyContent: 'center' }}>
                        <input type="checkbox" checked={kept} disabled={!differs}
                          style={{ cursor: differs ? 'pointer' : 'default' }}
                          onChange={() => toggleIgnore(key)} />
                      </div>
                    </div>
                  )
                })}
              </>
            ) : (
              <>
                <div className="label" style={{ marginBottom: 10 }}>Album fields</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {SHARED_FIELDS.map(key => {
                    const existing = firstExistingTags[key] ?? ''
                    const showDiff = !!existing && (sharedTags[key] ?? '') !== existing
                    return (
                      <div key={key} style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'start', gap: 10 }}>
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
              </>
            )}
          </div>
          <div style={{ padding: '12px 16px' }}>
            {hasProposedRelease ? (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '80px 1fr 1fr 44px', gap: '2px 8px', marginBottom: 4, paddingLeft: 16 }}>
                  <span className="label" style={{ margin: 0, paddingLeft: 0, gridColumn: '1 / -1' }}>Tracks</span>
                </div>
                {orderedPaths.map(p => {
                  const filename = p.split('/').pop()
                  const existing = fileStatuses[p]?.result?.existingTags ?? {}
                  const tt = trackTags[p] ?? {}
                  const diffs = TRACK_FIELDS.map(key => {
                    const current  = existing[key] ?? ''
                    const proposed = tt[key] ?? ''
                    return { key, current, proposed,
                      differs: proposed !== '' && proposed !== current,
                      kept: ignoredKeys.has(`${p}:${key}`),
                    }
                  }).filter(d => d.proposed !== '')
                  const hasDiff = diffs.some(d => d.differs && !d.kept)
                  return (
                    <div key={p} style={{ marginBottom: 6 }}>
                      <div style={{ padding: '3px 0', display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span style={{ fontSize: 10, fontFamily: 'var(--f-mono)', color: 'var(--ink-4)', minWidth: 20, textAlign: 'right' }}>
                          {tt.tracknumber || '?'}.
                        </span>
                        <span style={{ fontSize: 11, color: hasDiff ? 'var(--ink-2)' : 'var(--ink-4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {filename}
                        </span>
                        {unmatchedPaths.has(p) ? (
                          <span style={{ fontSize: 10, color: 'var(--yellow)' }}>· not matched to a track — keeping file values</span>
                        ) : !diffs.some(d => d.differs) && (
                          <span style={{ fontSize: 10, color: 'var(--ink-4)', opacity: 0.6 }}>· no changes</span>
                        )}
                      </div>
                      {diffs.map(d => (
                        <div key={d.key} style={{
                          display: 'grid', gridTemplateColumns: '80px 1fr 1fr 44px', gap: '2px 8px', alignItems: 'center',
                          paddingLeft: 28, padding: '3px 0 3px 28px',
                          background: d.differs && !d.kept ? 'color-mix(in oklch, var(--cyan) 8%, transparent)' : undefined,
                        }}>
                          <span style={{ fontSize: 10, color: 'var(--ink-4)' }}><TagName tagKey={d.key} /></span>
                          <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)', color: 'var(--ink-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {d.current || <span style={{ opacity: 0.35 }}>—</span>}
                          </span>
                          <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)',
                            color: d.kept ? 'var(--ink-4)' : (d.differs ? 'var(--cyan)' : 'var(--ink-2)'),
                            opacity: d.kept ? 0.4 : 1,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {d.proposed || <span style={{ opacity: 0.35 }}>—</span>}
                          </span>
                          <div style={{ display: 'flex', justifyContent: 'center' }}>
                            <input type="checkbox" checked={d.kept} disabled={!d.differs}
                              style={{ cursor: d.differs ? 'pointer' : 'default' }}
                              onChange={() => toggleIgnore(`${p}:${d.key}`)} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </>
            ) : (
              <>
                <div className="label" style={{ marginBottom: 10 }}>Tracks</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {orderedPaths.map(p => {
                    const filename = p.split('/').pop()
                    const tt = trackTags[p] ?? {}
                    const existingTitle = fileStatuses[p]?.result?.existingTags?.title ?? ''
                    const mbTitle = fileStatuses[p]?.result?.bestMatch?.title ?? ''
                    const showDiff = mbTitle && existingTitle && mbTitle !== existingTitle
                    return (
                      <div key={p} style={{ display: 'grid', gridTemplateColumns: '28px 1fr 70px 44px', gap: 8, alignItems: 'start' }}>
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
            )}
          </div>
        </div>
        <div className="dialog-bar wrap" style={{ padding: '12px 16px', borderTop: '1.5px solid var(--line)', gap: 8 }}>
          {error && <span style={{ fontSize: 11, color: 'var(--pink)', flex: 1, marginRight: 8 }}>{error}</span>}
          {!error && <span style={{ flex: 1 }} />}
          <button className="btn ghost sm" onClick={onClose}>Cancel</button>
          <button className="btn primary sm" onClick={accept} disabled={saving}>
            {saving ? '…' : `✓ Tag ${group.paths.length} track${group.paths.length !== 1 ? 's' : ''}`}
          </button>
        </div>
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
      const { promoted, failed, message, leftBehind, notice } = promoteOutcome(res.ok, data, rgPaths)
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
          onAccepted={paths => {
            for (const p of paths) {
              const prev = fileStatuses[p]
              patchFile(p, {
                phase: 'tagged',
                result: prev?.result ? { ...prev.result, tagIssues: [] } : prev?.result,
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

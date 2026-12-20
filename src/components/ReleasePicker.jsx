import React from 'react'
import TagName from './TagName.jsx'
import { rankReleaseCandidates, proposedRelease } from './releaseCandidates.js'
import { buildTagDiff, diffRowIds, initialOptOuts, limitToKeys, prefsFor, rowId, toggleRows, writesFor } from './tagDiff.js'
import { sendJSON, errorMessage } from '../lib/api.js'

// The one MusicBrainz release picker: album search, ranked candidates, the tag
// changes the selected release would make (only tags that change, each with a
// checkbox to leave it alone) and Apply. Used inside the library refetch
// dialog, inbox review and batch refetch; each keeps its own dialog frame.
//
// Props:
//   paths               the album's files
//   rankInput           { fingerprint, details, album, albumArtist, fileReleaseIds, fileReleaseGroupIds } for rankReleaseCandidates
//   initialSearch       { artist, album } for the search box
//   initialSearchResults  search results already fetched (inbox processing), or null to search on open
//   matches             [{ path, recordingId, acoustidId }] from fingerprints, for matching files to tracks
//   note                shown above the list (e.g. how many fingerprints matched)
//   onApply             async ({ release, writes, prefsToSet, prefsToClear }) => void
//   onCancel
//   applyLabel          (tagCount) => button text
//   onSelectionChange   (candidate | null) => void (optional)
//   noRelease           shown instead of the changes while no release is selected (optional)
//   onApplyNoRelease    async () => void; lets Apply work without a release (optional)
//   noReleaseApplyLabel button text then
//   onlyKeys            only these tags can be written (optional; finding the release ID for cover art)

const COUNTRY_NAMES = { GB: 'UK', XW: 'Worldwide', XE: 'Europe', XU: 'Universal' }

const mono = { fontFamily: 'var(--f-mono)' }

export default function ReleasePicker({
  paths, rankInput, initialSearch, initialSearchResults = null, matches = [], note,
  onSelectionChange, onApply, onCancel, applyLabel = n => `Write ${n} tag${n === 1 ? '' : 's'}`,
  noRelease, onApplyNoRelease, noReleaseApplyLabel = 'Apply', onlyKeys,
}) {
  const [searchArtist, setSearchArtist] = React.useState(initialSearch?.artist ?? '')
  const [searchAlbum, setSearchAlbum] = React.useState(initialSearch?.album ?? '')
  const [searchResults, setSearchResults] = React.useState(initialSearchResults)
  const [searchLoading, setSearchLoading] = React.useState(false)
  const [searchError, setSearchError] = React.useState(null)

  const [selectedId, setSelectedId] = React.useState(null)
  const [preview, setPreview] = React.useState(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)
  const [previewError, setPreviewError] = React.useState(null)
  // Full releases loaded for the diff: they replace partial track counts
  const [loaded, setLoaded] = React.useState([])
  const [optOut, setOptOut] = React.useState(new Set())
  const [applying, setApplying] = React.useState(false)
  const [applyError, setApplyError] = React.useState(null)
  const proposed = React.useRef(false)
  const request = React.useRef(0)

  const runSearch = React.useCallback(async (artist, album) => {
    if (!artist && !album) return
    setSearchLoading(true)
    setSearchError(null)
    try {
      const data = await sendJSON('/api/library/musicbrainz/search', 'POST', { artist, album })
      setSearchResults(Array.isArray(data?.releases) ? data.releases : [])
    } catch (e) {
      // Keep earlier results; say the search failed rather than "no releases"
      setSearchError(errorMessage(e))
      setSearchResults(r => r ?? [])
    } finally { setSearchLoading(false) }
  }, [])

  React.useEffect(() => {
    if (searchResults !== null) return
    if (searchArtist || searchAlbum) runSearch(searchArtist, searchAlbum)
    else setSearchResults([])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const candidates = React.useMemo(() => rankReleaseCandidates({
    ...rankInput,
    search: searchResults ?? [],
    details: [...(rankInput.details ?? []), ...loaded],
    fileCount: paths.length,
  }), [rankInput, searchResults, loaded, paths.length])

  const select = React.useCallback(async (id) => {
    const token = ++request.current
    setSelectedId(id)
    setPreview(null)
    setPreviewError(null)
    setApplyError(null)
    if (!id) return
    setPreviewLoading(true)
    try {
      const data = await sendJSON('/api/library/musicbrainz/preview', 'POST', {
        releaseId: id, paths,
        matches: matches.filter(m => m.recordingId || m.acoustidId),
      })
      if (token !== request.current) return
      if (!data?.files) throw new Error('Unexpected response from the release preview')
      setPreview(data)
      setOptOut(initialOptOuts(data.files))
      if (data.release) setLoaded(l => [...l.filter(r => r.id !== data.release.id), data.release])
    } catch (e) {
      if (token === request.current) setPreviewError(errorMessage(e))
    } finally {
      if (token === request.current) setPreviewLoading(false)
    }
  }, [paths, matches])

  // Select the best release once the search is in, unless releases tie at the
  // top (the user picks then) or the user already picked one.
  React.useEffect(() => {
    if (proposed.current || searchResults === null || searchLoading) return
    proposed.current = true
    const best = proposedRelease(candidates)
    if (best) select(best.id)
  }, [candidates, searchResults, searchLoading, select])

  React.useEffect(() => {
    onSelectionChange?.(candidates.find(c => c.id === selectedId) ?? null)
  }, [candidates, selectedId, onSelectionChange])

  const pick = id => { proposed.current = true; if (id !== selectedId) select(id) }

  const diff = React.useMemo(() => preview ? buildTagDiff(onlyKeys ? limitToKeys(preview.files, onlyKeys) : preview.files) : null, [preview, onlyKeys])
  const writes = React.useMemo(() => diff ? writesFor(diff, optOut) : [], [diff, optOut])
  const tagCount = writes.reduce((n, w) => n + Object.keys(w.tags).length, 0)
  const unmatched = preview?.files.filter(f => !f.matched) ?? []
  const tied = candidates.filter(c => c.tiedTop)

  const apply = async () => {
    setApplying(true)
    setApplyError(null)
    try {
      if (preview) await onApply({ release: preview.release, writes, ...prefsFor(diff, optOut) })
      else await onApplyNoRelease?.()
    } catch (e) {
      setApplyError(errorMessage(e))
    } finally { setApplying(false) }
  }

  // Finding the release IDs only: no button that writes 0 tags
  const nothingToWrite = !!onlyKeys && !!preview && tagCount === 0
  const canApply = !applying && !previewLoading && !nothingToWrite && (preview ? true : !selectedId && !!onApplyNoRelease)

  return (
    <>
      <div style={{ overflow: 'auto', flex: 1, minHeight: 0 }}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 8 }}>
            <input className="field" value={searchArtist} onChange={e => setSearchArtist(e.target.value)}
              placeholder="Artist" aria-label="Search artist" style={{ fontSize: 12, padding: '4px 8px', flex: '1 1 140px', minWidth: 0 }}
              onKeyDown={e => e.key === 'Enter' && runSearch(searchArtist, searchAlbum)} />
            <input className="field" value={searchAlbum} onChange={e => setSearchAlbum(e.target.value)}
              placeholder="Album" aria-label="Search album" style={{ fontSize: 12, padding: '4px 8px', flex: '2 1 180px', minWidth: 0 }}
              onKeyDown={e => e.key === 'Enter' && runSearch(searchArtist, searchAlbum)} />
            <button className="btn sm" onClick={() => runSearch(searchArtist, searchAlbum)} disabled={searchLoading || (!searchArtist && !searchAlbum)}>
              {searchLoading ? 'Searching…' : 'Search'}
            </button>
          </div>
          {note && <div style={{ fontSize: 11, color: 'var(--ink-4)', marginBottom: 6 }}>{note}</div>}
          {searchError && !searchLoading && (
            <div role="alert" style={{ fontSize: 11, color: 'var(--pink)', marginBottom: 6 }}>MusicBrainz search failed: {searchError}</div>
          )}
          <div className="label" style={{ marginBottom: 6 }}>
            Release{candidates.length > 0 ? ` (${candidates.length} found)` : ''}
          </div>
          {tied.length > 1 && !selectedId && (
            <div data-testid="release-tie" style={{ fontSize: 11, color: 'var(--yellow)', marginBottom: 6 }}>
              {tied.length} releases fit the files equally well. Pick one.
            </div>
          )}
          {candidates.length === 0 && !searchLoading && searchResults !== null && (
            <div style={{ fontSize: 11, color: 'var(--ink-4)' }}>No releases found. Try a different search.</div>
          )}
          <div role="radiogroup" aria-label="MusicBrainz release" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflowY: 'auto' }}>
            {candidates.map(c => <CandidateRow key={c.id} c={c} fileCount={paths.length} selected={c.id === selectedId} onPick={pick} />)}
          </div>
        </div>

        <div style={{ padding: '12px 16px' }}>
          {!selectedId && noRelease}
          {!selectedId && !noRelease && candidates.length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Select a release to see the tags it would change.</div>
          )}
          {previewLoading && <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Loading the release…</div>}
          {previewError && <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>Could not load the release: {previewError}</div>}
          {preview && diff && (
            <TagChanges
              preview={preview} diff={diff} optOut={optOut} setOptOut={setOptOut} unmatched={unmatched}
            />
          )}
        </div>
      </div>
      <div className="dialog-bar wrap" style={{ padding: '12px 16px', borderTop: '1.5px solid var(--line)', gap: 8, background: 'var(--bg-2)' }}>
        {applyError ? <span role="alert" style={{ fontSize: 11, color: 'var(--pink)', flex: 1 }}>{applyError}</span> : <span style={{ flex: 1 }} />}
        <button className="btn ghost sm" onClick={onCancel} disabled={applying}>Cancel</button>
        <button className="btn primary sm" onClick={apply} disabled={!canApply}>
          {applying ? 'Writing…' : previewLoading ? 'Loading…' : nothingToWrite ? 'Nothing to write' : preview || selectedId ? applyLabel(tagCount) : noReleaseApplyLabel}
        </button>
      </div>
    </>
  )
}

function CandidateRow({ c, fileCount, selected, onPick }) {
  const country = c.country ? (COUNTRY_NAMES[c.country] ?? c.country) : null
  const trackTitle = c.partial
    ? 'Counted from one disc by the recording lookup; the release may have more. Select it to load the full tracklist.'
    : c.trackCountMatch ? 'Same number of tracks as the files' : `${fileCount} files`
  // The label (radio and text) is the whole tap area that selects the row.
  // The MusicBrainz link sits beside it, never inside it, so a tap meant to
  // select can't open the browser (an installed web app shows an app chooser).
  return (
    <div data-testid="release-candidate" className="release-row" style={{
      background: selected ? 'color-mix(in oklch, var(--cyan) 12%, transparent)' : 'var(--bg-2)',
      border: `1.5px solid ${selected ? 'var(--cyan)' : 'var(--line)'}`,
    }}>
      <label className="release-row-pick" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center' }}>
        <input type="radio" name="mb-release" checked={selected} onChange={() => onPick(c.id)} style={{ accentColor: 'var(--cyan)', margin: 0 }} />
        <span style={{ fontWeight: 600, color: 'var(--ink-2)', flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
          {c.artist && <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{c.artist} — </span>}
          {c.title}
          {c.disambiguation && <span style={{ color: 'var(--cyan)', fontStyle: 'italic', fontWeight: 400 }}> ({c.disambiguation})</span>}
        </span>
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 11, color: 'var(--ink-4)' }}>
          {c.isCurrent && <span style={{ color: 'var(--green)' }} title="The files are tagged with this release">current</span>}
          {!c.isCurrent && c.sameGroup && <span style={{ color: 'var(--green)' }} title="In the release group the files are tagged with">same group</span>}
          {c.date && <span style={mono}>{c.date.slice(0, 4)}</span>}
          {country && <span>{country}</span>}
          {c.format && <span style={{ color: 'var(--ink-3)' }}>{c.format}</span>}
          {c.totalTracks > 0 && (
            <span data-testid="track-count" style={{ ...mono, color: c.trackCountMatch ? 'var(--green)' : 'var(--yellow)' }} title={trackTitle}>
              {c.totalTracks}{c.partial ? '+' : ''} tracks{c.discCount > 1 ? ` · ${c.discCount} discs` : ''}
            </span>
          )}
          {c.support > 0 && <span title="Files whose audio fingerprint matched a recording on this release">fingerprint {c.support}/{fileCount}</span>}
          {c.searchScore != null && <span title="MusicBrainz search score">{c.searchScore}%</span>}
          {c.status && c.status !== 'Official' && <span style={{ color: 'var(--yellow)' }}>{c.status}</span>}
        </span>
      </label>
      <a className="release-row-link" href={`https://musicbrainz.org/release/${c.id}`} target="_blank" rel="noreferrer"
        aria-label="Open on MusicBrainz" title="Open on MusicBrainz">
        <ExternalLinkIcon />
      </a>
    </div>
  )
}

function ExternalLinkIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square">
      <path d="M9 2h5v5M14 2 7.5 8.5M12 9.5V14H2V4h4.5" />
    </svg>
  )
}

function TagChanges({ preview, diff, optOut, setOptOut, unmatched }) {
  const r = preview.release
  const all = diffRowIds(diff)
  const onRow = (ids, write) => setOptOut(o => toggleRows(o, ids, !write))
  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline', marginBottom: 8 }}>
        <span className="label" style={{ margin: 0 }}>Changes</span>
        <span style={{ fontSize: 12, color: 'var(--ink-2)', flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>
          {r.artist} — {r.title}
          <span style={{ color: 'var(--ink-4)' }}>
            {r.date ? ` · ${r.date}` : ''}{r.labelName ? ` · ${r.labelName}` : ''}{r.totalTracks ? ` · ${r.totalTracks} tracks` : ''}{r.discCount > 1 ? ` on ${r.discCount} discs` : ''}
          </span>
        </span>
        {diff.count > 0 && (
          <span style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
            <button className="btn ghost sm" onClick={() => setOptOut(toggleRows(optOut, all, false))}>Tick all</button>
            <button className="btn ghost sm" onClick={() => setOptOut(toggleRows(optOut, all, true))}>Untick all</button>
          </span>
        )}
      </div>
      {unmatched.length > 0 && (
        <div style={{ fontSize: 11, color: 'var(--yellow)', marginBottom: 8 }}>
          {unmatched.length} file{unmatched.length !== 1 ? 's' : ''} couldn't be matched to a track on this release
          by recording, disc/track number or title; only album tags are proposed for {unmatched.length !== 1 ? 'them' : 'it'}.
        </div>
      )}
      {diff.count === 0 && <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>No tags would change.</div>}
      {diff.count > 0 && (
        <div style={{ fontSize: 11, color: 'var(--ink-4)', marginBottom: 8 }}>Only tags that change are listed. Untick a tag to leave it as it is.</div>
      )}
      {diff.album.length > 0 && (
        <Section title={`All ${diff.album[0].paths.length} files`}>
          {diff.album.map(row => {
            const ids = row.paths.map(p => rowId(p, row.key))
            return <ChangeRow key={row.key} row={row} write={ids.every(id => !optOut.has(id))} onChange={w => onRow(ids, w)} />
          })}
        </Section>
      )}
      {diff.tracks.map(t => (
        <Section key={t.path} title={t.filename}>
          {t.rows.map(row => {
            const id = rowId(t.path, row.key)
            return <ChangeRow key={row.key} row={row} context={t.filename} write={!optOut.has(id)} onChange={w => onRow([id], w)} />
          })}
        </Section>
      ))}
    </div>
  )
}

function Section({ title, children }) {
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: 'var(--ink-3)', fontWeight: 600, padding: '4px 0', borderBottom: '1px solid var(--line-soft)', overflowWrap: 'anywhere' }}>{title}</div>
      {children}
    </div>
  )
}

function ChangeRow({ row, write, onChange, context }) {
  return (
    <label data-testid="tag-change" style={{
      display: 'grid', gridTemplateColumns: '20px minmax(90px, 150px) minmax(0, 1fr)', gap: '2px 8px', alignItems: 'start',
      padding: '4px 0', borderBottom: '1px solid var(--line-soft)', cursor: 'pointer',
    }}>
      <input type="checkbox" checked={write} onChange={e => onChange(e.target.checked)}
        aria-label={`Write ${row.key}${context ? ` for ${context}` : ''}`} style={{ accentColor: 'var(--cyan)', margin: '2px 0 0' }} />
      <span style={{ fontSize: 11, color: 'var(--ink-4)', overflowWrap: 'anywhere' }}><TagName tagKey={row.key} focusable={false} /></span>
      <span style={{ fontSize: 12, ...mono, overflowWrap: 'anywhere', opacity: write ? 1 : 0.45 }}>
        <span style={{ color: 'var(--ink-3)' }}>{row.current || <span style={{ opacity: 0.5 }}>(empty)</span>}</span>
        <span style={{ color: 'var(--ink-4)' }}> → </span>
        <span style={{ color: write ? 'var(--cyan)' : 'var(--ink-3)', textDecoration: write ? 'none' : 'line-through' }}>{row.proposed}</span>
      </span>
    </label>
  )
}

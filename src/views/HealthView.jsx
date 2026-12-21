import React from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { TopNav, StatusBar } from '../components/shell.jsx'
import FixDialog from '../components/FixDialog.jsx'
import BatchRefetchDialog from '../components/BatchRefetchDialog.jsx'
import ArtDialog from './library/ArtDialog.jsx'
import { artTargets } from './library/coverArt.js'
import { toast } from '../components/Toast.jsx'
import { directFix, fixButtonLabel, musicBrainzCanFix } from '../components/healthFixes.js'
import HealthTools from '../components/HealthTools.jsx'
import IntegrityRuns from '../components/IntegrityRuns.jsx'
import { SEVERITY_WORD } from '../components/integrityRuns.js'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import { useEventMarker } from '../hooks/useEventMarker.js'
import { TAG_BY_KEY, useTagSchemaVersion } from '../data/tags.js'
import { getJSON, sendJSON, errorMessage } from '../lib/api.js'
import { runReplayGainJob, replayGainTag, replayGainProblem, replayGainOutcome } from '../components/replayGainJob.js'
import { jobClient } from '../lib/jobClient.js'
import { useJobs } from '../hooks/useJobs.js'
import { JobsPanel } from '../components/JobProgress.jsx'
import {
  fetchHealthSummary, fetchAlbumIssues, fetchTrackHits, spectrogramUrl, issueLabel, issueTotals, albumsWithIssue, mapLimit,
  albumsWorstFirst, albumsByIssue, loadGroupBy, saveGroupBy, healthLinkState,
  albumsWithIssues, countedIssues, loadShowIgnored, saveShowIgnored,
} from '../data/health.js'
import IgnoreIssue, { ignoredNote } from '../components/IgnoreIssue.jsx'
import { ignoredTagCount } from './healthPolicy.js'
import { useReveal } from '../lib/reveal.js'
import CauseGroups from '../components/DecodeAdvice.jsx'
import TagFormatsDialog from '../components/TagFormatsDialog.jsx'
import { adviceGroups } from '../components/decodeRepair.js'

// One place for library health: the headline, the albums with issues (and
// one album's detail), the library-wide tools, and a link to the event log.
// Issues are shown by kind (issueLabel), whatever checks the server runs.

const label = issue => issueLabel(issue, TAG_BY_KEY)

const AlbumArt = ({ path, size }) => {
  const [failed, setFailed] = React.useState(false)
  const box = { width: size, height: size, flex: 'none', background: 'var(--bg-3)', border: '1px solid var(--line)' }
  if (!path || failed) return <div aria-hidden="true" style={box} />
  return <img src={`/api/art?path=${encodeURIComponent(path)}`} alt="" onError={() => setFailed(true)} style={{ ...box, objectFit: 'cover' }} />
}

// Info hits are shown but not scored, and ignored issues don't count: muted,
// so they don't read as failures
const issueColor = issue => issue.ignored ? 'var(--ink-4)' : issue.severity === 'info' ? 'var(--ink-3)' : 'var(--yellow)'

const IssueChip = ({ issue, album, onChanged }) => (
  <span title={issue.ignored ? ignoredNote(issue) : issue.hint} style={{
    display: 'inline-flex', alignItems: 'baseline', gap: 5, padding: '1px 8px', fontSize: 12, whiteSpace: 'nowrap',
    border: `1px ${issue.ignored ? 'dashed' : 'solid'} ${issueColor(issue)}`, color: issueColor(issue),
  }}>
    {label(issue)} <span className="mono" style={{ fontSize: 11 }}>{issue.missing}/{issue.total}</span>
    {issue.ignored && <span style={{ fontSize: 11 }}>ignored</span>}
    {album && <IgnoreIssue compact paths={album.paths} issue={issue} name={`${label(issue)} on ${albumTitle(album)}`} onChanged={onChanged} />}
  </span>
)

const Chips = ({ issues, album, onChanged }) => issues === undefined
  ? <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>Loading…</span>
  : issues === null
    ? <span style={{ fontSize: 11, color: 'var(--pink)' }}>Could not load issues</span>
    : <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{issues.map(i => <IssueChip key={`${i.key}${i.ignored ? ':ignored' : ''}`} issue={i} album={album} onChanged={onChanged} />)}</div>

const refreshHealth = () => window.dispatchEvent(new CustomEvent('gt:library-refresh'))

const albumTitle = a => a.album || 'Unknown Album'
const libraryLink = a => `/tree?${new URLSearchParams({ artist: a.albumartist ?? '', album: a.album ?? '' })}`
const albumByline = a => [a.albumartist || 'Unknown Artist', a.year].filter(Boolean).join(' · ')

// The share of tracks that pass every mandatory check
function Headline({ summary, mandatory, isMobile }) {
  const navigate = useNavigate()
  const pct = summary.percent
  const color = pct === 100 ? 'var(--green)' : 'var(--yellow)'
  return (
    <div>
      <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontSize: isMobile ? 26 : 32, lineHeight: 1 }}>HEALTH</h1>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 14, marginTop: 10, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: 'var(--f-display)', fontSize: isMobile ? 56 : 76, lineHeight: 0.9, color }}>
          {pct === null ? '–' : `${pct}%`}
        </span>
        <span style={{ fontSize: isMobile ? 14 : 16, color: 'var(--ink-2)', paddingBottom: 4 }}>
          of tracks pass every mandatory check<br />
          <span style={{ color: 'var(--ink-3)' }}>
            {summary.complete} of {summary.tracks} tracks · {summary.albumsWithIssues} album{summary.albumsWithIssues !== 1 ? 's' : ''} need attention
          </span>
        </span>
      </div>
      <p style={{ fontSize: 13, color: 'var(--ink-3)', margin: '14px 0 0', maxWidth: 640 }}>
        {mandatory === null ? null : mandatory.length
          ? <>Mandatory: {mandatory.map(key => label({ key })).join(', ')}. </>
          : <>Nothing is set to Mandatory, so every track passes. </>}
        <button type="button" className="text-btn" onClick={() => navigate('/settings', { state: { section: 'tags' } })}
          style={{ color: 'var(--cyan)', textDecoration: 'underline', fontSize: 13 }}>
          Change in Settings → Tags
        </button>
      </p>
    </div>
  )
}

// Issues across the albums; picking one filters the album list
function IssuesByKind({ totals, pick, onPick, loading }) {
  const max = Math.max(1, ...totals.map(t => t.tracks))
  return (
    <div className="panel">
      <div className="panel-hd">
        <span className="title">Issues</span>
        <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>{loading ? 'Counting…' : 'Pick one to filter the albums'}</span>
      </div>
      {totals.length === 0 && !loading && (
        <div style={{ padding: '14px', fontSize: 12, color: 'var(--green)' }}>No issues.</div>
      )}
      {totals.map(t => (
        <button key={t.key} type="button" aria-pressed={pick === t.key} onClick={() => onPick(pick === t.key ? null : t.key)}
          style={{
            width: '100%', display: 'grid', gridTemplateColumns: 'minmax(90px, 1fr) 1fr auto', alignItems: 'center', gap: 12,
            padding: '8px 14px', minHeight: 36, border: 0, borderBottom: '1px solid var(--line-soft)', textAlign: 'left', cursor: 'pointer',
            background: pick === t.key ? 'color-mix(in oklch, var(--yellow) 14%, transparent)' : 'transparent', color: 'var(--ink)', font: 'inherit',
          }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{label(t)}</span>
          <span aria-hidden="true" style={{ height: 8, background: 'var(--bg-3)' }}>
            <span style={{ display: 'block', height: '100%', width: `${(t.tracks / max) * 100}%`, background: 'var(--yellow)' }} />
          </span>
          <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)', whiteSpace: 'nowrap' }}>
            {t.tracks} track{t.tracks !== 1 ? 's' : ''} · {t.albums} album{t.albums !== 1 ? 's' : ''}
          </span>
        </button>
      ))}
    </div>
  )
}

const fileName = p => p.split(/[\\/]/).pop()

// Integrity hits by file: what is wrong with each, and its spectrogram for fake lossless
function FileHits({ paths, labelOf }) {
  const [hits, setHits] = React.useState(undefined)
  const [shown, setShown] = React.useState(null)
  const [convertPaths, setConvertPaths] = React.useState(null) // decode errors from non-standard tags: the tag format fix
  const [reload, setReload] = React.useState(0)
  const shownRef = useReveal(shown)
  React.useEffect(() => {
    let live = true
    fetchTrackHits(sendJSON, paths).then(h => { if (live) setHits(h) }, () => { if (live) setHits(null) })
    return () => { live = false }
  }, [paths, reload])
  if (!hits || hits.length === 0) return null
  // Decode errors by cause (repairs are in the Fix dialog; the tag format fix
  // is here too, as the advice names it); the other hits one by one
  const other = adviceGroups(hits).other
  return (
    <section>
      <h3 className="label" style={{ margin: '0 0 8px' }}>Files</h3>
      <CauseGroups hits={hits} onConvert={setConvertPaths} />
      {convertPaths && (
        <TagFormatsDialog paths={convertPaths} onDone={refreshHealth}
          onClose={() => { setConvertPaths(null); setReload(n => n + 1) }} />
      )}
      {other.length > 0 && <ul style={{ listStyle: 'none', margin: 0, padding: 0, border: '1.5px solid var(--line)' }}>
        {other.map(h => (
          <li key={`${h.path}\u0000${h.key}`} style={{ padding: '10px 12px', borderBottom: '1px solid var(--line-soft)', fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <span className="mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{fileName(h.path)}</span>
              <span style={{ fontWeight: 600 }}>{labelOf(h)}</span>
              {h.severity && <span style={{ fontSize: 11, color: h.severity === 'error' ? 'var(--pink)' : h.severity === 'warning' ? 'var(--yellow)' : 'var(--ink-3)' }}>{SEVERITY_WORD[h.severity]}</span>}
            </div>
            <div style={{ color: 'var(--ink-2)', fontSize: 12 }}>{h.detail}</div>
            {h.key === 'fake_lossless' && (
              <div>
                <button type="button" className="btn sm" aria-expanded={shown === h.path} onClick={() => setShown(shown === h.path ? null : h.path)}>
                  {shown === h.path ? 'Hide spectrogram' : 'Show spectrogram'}
                </button>
                {shown === h.path && (
                  <img ref={shownRef} src={spectrogramUrl(h.path)} alt={`Spectrogram of ${fileName(h.path)}: time across, frequency up. A flat ceiling where the treble stops means a lossy source.`}
                    style={{ display: 'block', width: '100%', marginTop: 8, border: '1px solid var(--line)', background: 'var(--bg-3)', minHeight: 60 }} />
                )}
              </div>
            )}
          </li>
        ))}
      </ul>}
    </section>
  )
}

// What the album's Fix button does, from the fixes its issues need
function fixText(issues) {
  const fix = directFix(issues)
  if (fix === 'replaygain') return 'Scans the album with rsgain and writes its ReplayGain tags. Nothing is looked up.'
  if (fix === 'art') return 'Opens the art step: another track\'s art, a folder image, the Cover Art Archive or a file.'
  const mb = musicBrainzCanFix(issues)
  return `Fix groups the issues by what fixes them; each fix runs only when you choose it.${mb ? ' Refetch looks the whole album up on MusicBrainz again and shows every change before it is written.' : ''}`
}

// One album: its issues, and the ways to fix them
function AlbumDetail({ album, issues, isMobile, covered, running, onClose, onFix, onRefetch }) {
  const closeRef = React.useRef(null)
  // Escape closes, unless a dialog opened from here (Fix, Refetch) is on top
  const escape = React.useRef(null)
  escape.current = () => { if (!covered) onClose() }
  React.useEffect(() => {
    const previous = document.activeElement
    closeRef.current?.focus()
    const onKey = e => { if (e.key === 'Escape') escape.current() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); previous?.focus?.() }
  }, [])
  return (
    <div className="dialog-backdrop" style={{ zIndex: 100, justifyContent: 'flex-end', alignItems: 'stretch', padding: 0 }} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="health-album-title" onClick={e => e.stopPropagation()} style={{
        position: 'relative', width: isMobile ? '100%' : 'min(720px, 55vw)', height: '100%', display: 'flex', flexDirection: 'column',
        background: 'var(--bg-1)', borderLeft: '1.5px solid var(--line)', overflow: 'auto',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: isMobile ? 14 : 24, borderBottom: '1.5px solid var(--line)' }}>
          <AlbumArt path={album.paths[0]} size={isMobile ? 64 : 110} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 id="health-album-title" style={{ margin: 0, fontFamily: 'var(--f-display)', fontSize: isMobile ? 18 : 24, overflowWrap: 'anywhere' }}>{albumTitle(album)}</h2>
            <div style={{ fontSize: 13, color: 'var(--ink-3)', marginTop: 4 }}>{albumByline(album)} · {album.tracks} track{album.tracks !== 1 ? 's' : ''}</div>
          </div>
          <button ref={closeRef} type="button" className="btn ghost" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <div style={{ padding: isMobile ? 14 : 24, display: 'flex', flexDirection: 'column', gap: 22 }}>
          <section>
            <h3 className="label" style={{ margin: '0 0 8px' }}>Issues</h3>
            {issues === undefined && <div style={{ fontSize: 12, color: 'var(--ink-4)' }}>Loading…</div>}
            {issues === null && <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>Could not load this album's issues.</div>}
            {issues && issues.length === 0 && <div style={{ fontSize: 12, color: 'var(--green)' }}>No issues left.</div>}
            {issues && issues.length > 0 && (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, border: '1.5px solid var(--line)' }}>
                {issues.map(i => (
                  <li key={`${i.key}${i.ignored ? ':ignored' : ''}`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 12px', padding: '10px 12px', borderBottom: '1px solid var(--line-soft)', fontSize: 13, color: i.ignored ? 'var(--ink-3)' : undefined }}>
                    <span style={{ fontWeight: 600, flex: 1 }}>
                      {label(i)}
                      {i.severity === 'info' && <span style={{ fontWeight: 400, color: 'var(--ink-3)' }}> · info, not scored</span>}
                      {i.ignored && <span style={{ fontWeight: 400 }}> · ignored</span>}
                    </span>
                    <span style={{ color: issueColor(i) }}>{i.missing} of {i.total} track{i.total !== 1 ? 's' : ''}</span>
                    <IgnoreIssue paths={album.paths} issue={i} name={`${label(i)} on ${albumTitle(album)}`} onChanged={refreshHealth} />
                    {i.ignored
                      ? <span style={{ flexBasis: '100%', fontSize: 12 }}>{ignoredNote(i)}</span>
                      : i.hint && <span style={{ flexBasis: '100%', fontSize: 12, color: 'var(--ink-3)' }}>{i.hint}</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <FileHits paths={album.paths} labelOf={label} />
          <section>
            <h3 className="label" style={{ margin: '0 0 8px' }}>Fix</h3>
            <p style={{ fontSize: 13, color: 'var(--ink-2)', margin: '0 0 12px', lineHeight: 1.5 }}>
              {fixText(issues)}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn primary" disabled={!album.paths.length || running || (issues && countedIssues(issues).length === 0)} onClick={onFix}>{fixButtonLabel(issues, running)}</button>
              {musicBrainzCanFix(issues) && <button type="button" className="btn" disabled={!album.paths.length} onClick={onRefetch}>Refetch…</button>}
              <Link to={libraryLink(album)} className="btn ghost">Open in Library</Link>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}

function AlbumList({ albums, issuesByAlbum, isMobile, running, onOpen, onFix }) {
  const fixButton = a => (
    <button type="button" className="btn sm" disabled={!a.paths.length || running.has(a.key)} onClick={() => onFix(a)} aria-label={`${fixButtonLabel(issuesByAlbum.get(a.key)).replace('…', '')}: ${albumTitle(a)}`}>
      {fixButtonLabel(issuesByAlbum.get(a.key), running.has(a.key))}
    </button>
  )
  if (isMobile) {
    return (
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {albums.map(a => (
          <li key={a.key} style={{ padding: '12px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <AlbumArt path={a.paths[0]} size={52} />
              <button type="button" className="text-btn" onClick={() => onOpen(a)} style={{ display: 'block', flex: 1, minWidth: 0, textAlign: 'left', color: 'var(--ink)' }}>
                <div style={{ fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{albumTitle(a)}</div>
                <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{albumByline(a)} · {a.tracks} track{a.tracks !== 1 ? 's' : ''}</div>
              </button>
              {fixButton(a)}
            </div>
            <Chips issues={issuesByAlbum.get(a.key)} album={a} onChanged={refreshHealth} />
          </li>
        ))}
      </ul>
    )
  }
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, tableLayout: 'fixed' }}>
      {/* Fixed widths, so the tables of the issue sections line up */}
      <colgroup><col style={{ width: '38%' }} /><col /><col style={{ width: 70 }} /><col style={{ width: 120 }} /></colgroup>
      <thead>
        <tr style={{ textAlign: 'left', color: 'var(--ink-3)', fontSize: 11 }}>
          <th scope="col" style={{ padding: '8px 12px', fontWeight: 600 }}>Album</th>
          <th scope="col" style={{ padding: '8px 12px', fontWeight: 600 }}>Issues</th>
          <th scope="col" style={{ padding: '8px 12px', fontWeight: 600 }}>Tracks</th>
          <th scope="col" style={{ padding: '8px 12px' }}><span className="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {albums.map(a => (
          <tr key={a.key} style={{ borderTop: '1px solid var(--line-soft)' }}>
            <td style={{ padding: '8px 12px' }}>
              <button type="button" className="text-btn" onClick={() => onOpen(a)} style={{ display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left', color: 'var(--ink)' }}>
                <AlbumArt path={a.paths[0]} size={48} />
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: 14, fontWeight: 600 }}>{albumTitle(a)}</span>
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--ink-3)' }}>{albumByline(a)}</span>
                </span>
              </button>
            </td>
            <td style={{ padding: '8px 12px' }}><Chips issues={issuesByAlbum.get(a.key)} album={a} onChanged={refreshHealth} /></td>
            <td className="mono" style={{ padding: '8px 12px', color: 'var(--ink-3)' }}>{a.tracks}</td>
            <td style={{ padding: '8px 12px', textAlign: 'right' }}>
              {fixButton(a)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

// Group the album list by album (one row each, worst first) or by issue type
// (a section per issue; an album with several issues is in each)
function GroupByToggle({ value, onChange }) {
  const option = (v, text) => (
    <button type="button" className="btn sm" aria-pressed={value === v} onClick={() => onChange(v)}
      style={value === v ? { background: 'var(--ink)', color: 'var(--bg-0)', borderColor: 'var(--ink)' } : undefined}>{text}</button>
  )
  return (
    <span role="group" aria-label="Group albums" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <span style={{ color: 'var(--ink-3)' }}>Group by</span>
      {option('album', 'Album')}
      {option('type', 'Issue type')}
    </span>
  )
}

function IssueSections({ sections, counting, ...listProps }) {
  if (sections.length === 0) {
    return <div style={{ padding: 14, fontSize: 12, color: 'var(--ink-4)' }}>{counting ? 'Counting issues…' : 'No albums with this issue.'}</div>
  }
  return sections.map(s => (
    <section key={s.key} aria-labelledby={`issue-section-${s.key}`}>
      <h3 id={`issue-section-${s.key}`} style={{
        margin: 0, padding: '10px 14px', display: 'flex', justifyContent: 'space-between', gap: 12,
        fontSize: 13, fontWeight: 700, background: 'var(--bg-2)', borderTop: '1.5px solid var(--line)', borderBottom: '1px solid var(--line-soft)',
      }}>
        <span>{label(s)}</span>
        <span className="mono" style={{ fontWeight: 400, fontSize: 12, color: 'var(--ink-3)' }}>{s.albums.length} album{s.albums.length !== 1 ? 's' : ''}</span>
      </h3>
      <AlbumList albums={s.albums} {...listProps} />
    </section>
  ))
}

// New warnings and errors in the event log; the log lives under Settings
function EventsLink({ isMobile }) {
  const tone = useEventMarker()
  const text = tone === 'error' ? 'New errors in the event log' : tone === 'warn' ? 'New warnings in the event log' : 'No new warnings in the event log'
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', fontSize: 12,
      border: '1.5px solid var(--line)', background: 'var(--bg-1)', marginTop: isMobile ? 0 : 14,
    }}>
      <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', background: tone === 'error' ? 'var(--pink)' : tone === 'warn' ? 'var(--yellow)' : 'var(--green)' }} />
      <span style={{ flex: 1, color: tone ? 'var(--ink)' : 'var(--ink-3)' }}>{text}</span>
      <Link to="/events" state={{ from: 'health' }} className="btn sm">Events</Link>
    </div>
  )
}

export default function HealthView({ onAddMusic }) {
  useTagSchemaVersion()
  const isMobile = useIsMobile()
  const [summary, setSummary] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [issuesByAlbum, setIssuesByAlbum] = React.useState(() => new Map())
  const [counting, setCounting] = React.useState(false)
  const [tagSettings, setTagSettings] = React.useState(null)
  const location = useLocation()
  // ?issue= picks an issue and ?group= the grouping (Dashboard links); the
  // grouping is otherwise the one last chosen here
  const [pick, setPickState] = React.useState(() => healthLinkState(location.search).issue)
  const [groupBy, setGroupByState] = React.useState(() => healthLinkState(location.search).group ?? loadGroupBy(localStorage))
  React.useEffect(() => {
    const link = healthLinkState(location.search)
    setPickState(link.issue)
    if (link.group) setGroupByState(link.group)
  }, [location.search])
  const [showIgnored, setShowIgnoredState] = React.useState(() => loadShowIgnored(localStorage))
  const setShowIgnored = on => { setShowIgnoredState(on); saveShowIgnored(localStorage, on) }
  const [openKey, setOpenKey] = React.useState(null)
  const [fixAlbum, setFixAlbum] = React.useState(null)
  const [refetchAlbum, setRefetchAlbum] = React.useState(null)
  const [artAlbum, setArtAlbum] = React.useState(null)
  // Albums whose ReplayGain job is running (started here or anywhere else)
  const jobs = useJobs()
  // Asked for, the job not started yet
  const [rgStarting, setRgStarting] = React.useState(() => new Set())
  const navigate = useNavigate()
  const loadId = React.useRef(0)

  // The picked issue is kept in the URL, so Back and shared links keep it
  const setPick = key => {
    setPickState(key)
    const p = new URLSearchParams(location.search)
    if (key) p.set('issue', key)
    else p.delete('issue')
    navigate({ search: p.toString() ? `?${p}` : '' }, { replace: true })
  }
  const setGroupBy = value => {
    setGroupByState(value)
    saveGroupBy(localStorage, value)
    const p = new URLSearchParams(location.search)
    if (p.has('group')) { p.delete('group'); navigate({ search: p.toString() ? `?${p}` : '' }, { replace: true }) }
  }

  const load = React.useCallback(async () => {
    const id = ++loadId.current
    setLoadError(null)
    try {
      const s = await fetchHealthSummary(getJSON, { showIgnored })
      if (id !== loadId.current) return
      setSummary(s)
      // Each album's issues, a few requests at a time; the list fills in as they come
      setCounting(true)
      const keys = new Set(s.albums.map(a => a.key))
      setIssuesByAlbum(prev => new Map([...prev].filter(([k]) => keys.has(k))))
      await mapLimit(s.albums, 4, async a => {
        const issues = await fetchAlbumIssues(sendJSON, a.paths, { showIgnored }).catch(() => null)
        if (id === loadId.current) setIssuesByAlbum(prev => new Map(prev).set(a.key, issues))
      })
      if (id === loadId.current) setCounting(false)
    } catch (e) {
      if (id === loadId.current) { setLoadError(errorMessage(e)); setCounting(false) }
    }
  }, [showIgnored])

  React.useEffect(() => {
    load()
    getJSON('/api/settings').then(c => setTagSettings(c?.tagSettings ?? {})).catch(() => setTagSettings({}))
    window.addEventListener('gt:library-refresh', load)
    return () => window.removeEventListener('gt:library-refresh', load)
  }, [load])

  const mandatory = tagSettings && Object.entries(tagSettings).filter(([, v]) => v === 'mandatory').map(([k]) => k)
  const ignoredCount = tagSettings && ignoredTagCount(tagSettings)
  const totals = issueTotals(issuesByAlbum)
  const worstFirst = summary ? albumsWorstFirst(albumsWithIssues(summary.albums, issuesByAlbum), issuesByAlbum) : []
  const albums = albumsWithIssue(worstFirst, issuesByAlbum, pick)
  const sections = groupBy === 'type' ? albumsByIssue(worstFirst, issuesByAlbum, totals, pick) : null
  const openAlbum = summary?.albums.find(a => a.key === openKey) ?? null
  // Refetch only takes albums with an issue a MusicBrainz lookup fills
  const refetchable = summary ? summary.albums.filter(a => musicBrainzCanFix(issuesByAlbum.get(a.key))) : []
  const refetchPaths = refetchable.flatMap(a => a.paths)

  // The fix the album's button runs: ReplayGain and art straight away, as on
  // the Library album page; anything else in the Fix dialog
  const fixAlbumNow = async album => {
    const fix = directFix(issuesByAlbum.get(album.key))
    if (fix === 'art') { setArtAlbum(album); return }
    if (fix !== 'replaygain') { setFixAlbum(album); return }
    // A background job: the request answers at once, so other pages still
    // load while rsgain runs (#1); the top bar shows its progress
    const started = () => setRgStarting(r => { const n = new Set(r); n.delete(album.key); return n })
    setRgStarting(r => new Set(r).add(album.key))
    try {
      const result = await runReplayGainJob(album.paths, { album: true, onStart: started })
      const [message, tone] = replayGainOutcome(result, album.paths.length, albumTitle(album))
      toast(message, { tone, ...(tone === 'warn' ? { timeout: 12000 } : {}) })
      window.dispatchEvent(new CustomEvent('gt:library-refresh'))
    } catch (e) {
      const [message, tone] = replayGainProblem(e, albumTitle(album))
      toast(message, { tone, timeout: 8000 })
    } finally { started() }
  }
  const rgRunning = new Set([...rgStarting,
    ...(summary?.albums ?? []).filter(a => a.paths.length && jobs.length && jobClient.busy(replayGainTag(a.paths))).map(a => a.key)])
  const pad = isMobile ? 14 : 28

  const listProps = { issuesByAlbum, isMobile, running: rgRunning, onOpen: a => setOpenKey(a.key), onFix: fixAlbumNow }
  const albumsPanel = summary && (
    <div className="panel" style={{ minWidth: 0 }}>
      <div className="panel-hd" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="title">Albums with issues</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--ink-4)', flexWrap: 'wrap' }}>
          {pick ? `${label({ key: pick, label: totals.find(t => t.key === pick)?.label })}: ${albums.length}` : `${summary.albumsWithIssues} album${summary.albumsWithIssues !== 1 ? 's' : ''}`}
          {pick && <button type="button" className="btn ghost sm" onClick={() => setPick(null)}>Show all</button>}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--ink-3)', cursor: 'pointer' }}>
            <input type="checkbox" checked={showIgnored} onChange={e => setShowIgnored(e.target.checked)} />
            Show ignored issues
          </label>
          <GroupByToggle value={groupBy} onChange={setGroupBy} />
        </span>
      </div>
      {worstFirst.length === 0 && !counting
        ? <div style={{ padding: 14, fontSize: 12, color: 'var(--green)' }}>Every album passes.</div>
        : sections
          ? <IssueSections sections={sections} counting={counting} {...listProps} />
          : <AlbumList albums={albums} {...listProps} />}
    </div>
  )

  const tools = summary && (
    <aside aria-labelledby="health-tools" style={{ minWidth: 0 }}>
      <JobsPanel />
      <IntegrityRuns />
      <div className="panel">
        <div className="panel-hd"><span className="title" id="health-tools">Tools</span></div>
        <HealthTools refetchPaths={refetchPaths} refetchAlbums={refetchable.length} counting={counting} ignoredCount={ignoredCount} onChanged={load} />
      </div>
      {!isMobile && <EventsLink isMobile={isMobile} />}
    </aside>
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--bg-0)' }}>
      <TopNav active="health" onAddMusic={onAddMusic} />
      <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
        {loadError && (
          <div role="alert" style={{ padding: 40, textAlign: 'center', color: 'var(--ink-3)' }}>
            <div style={{ fontFamily: 'var(--f-display)', fontSize: 24, marginBottom: 12, color: 'var(--pink)' }}>COULD NOT LOAD HEALTH</div>
            <div style={{ fontSize: 13, marginBottom: 20 }}>{loadError}</div>
            <button className="btn primary" onClick={load}>Retry</button>
          </div>
        )}
        {!summary && !loadError && <div style={{ padding: pad, color: 'var(--ink-3)', fontSize: 13 }}>Loading…</div>}
        {summary && (
          <div style={{ padding: pad, display: 'flex', flexDirection: 'column', gap: isMobile ? 16 : 24, maxWidth: 1500 }}>
            {isMobile && <EventsLink isMobile />}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'minmax(0, 1fr) minmax(320px, 440px)', gap: isMobile ? 16 : 28, alignItems: 'start' }}>
              <Headline summary={summary} mandatory={mandatory} isMobile={isMobile} />
              <IssuesByKind totals={totals} pick={pick} onPick={setPick} loading={counting} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'minmax(0, 1fr) 340px', gap: isMobile ? 16 : 24, alignItems: 'start' }}>
              {albumsPanel}
              {tools}
            </div>
          </div>
        )}
      </div>
      <StatusBar
        left={summary ? `${summary.complete} / ${summary.tracks} tracks complete` : 'Health'}
        right={summary ? `${summary.albumsWithIssues} album${summary.albumsWithIssues !== 1 ? 's' : ''} with issues` : ''}
      />

      {openAlbum && (
        <AlbumDetail album={openAlbum} issues={issuesByAlbum.get(openAlbum.key)} isMobile={isMobile}
          covered={Boolean(fixAlbum || refetchAlbum || artAlbum)} running={rgRunning.has(openAlbum.key)}
          onClose={() => setOpenKey(null)}
          onFix={() => fixAlbumNow(openAlbum)}
          onRefetch={() => setRefetchAlbum(openAlbum)} />
      )}
      {fixAlbum && (
        <FixDialog paths={fixAlbum.paths} scope="album" albumName={albumTitle(fixAlbum)} artist={fixAlbum.albumartist ?? ''}
          onEditTags={() => navigate(libraryLink(fixAlbum))} onOpenLibrary={() => navigate(libraryLink(fixAlbum))}
          onClose={() => { setFixAlbum(null); load() }} />
      )}
      {artAlbum && (
        <ArtDialog albumObj={{ name: albumTitle(artAlbum), tracks: artAlbum.paths.map(path => ({ path })) }} targets={artTargets(issuesByAlbum.get(artAlbum.key))}
          onChanged={() => window.dispatchEvent(new CustomEvent('gt:library-refresh'))}
          onClose={() => { setArtAlbum(null); load() }} />
      )}
      {refetchAlbum && (
        <BatchRefetchDialog paths={refetchAlbum.paths} onClose={() => setRefetchAlbum(null)} onComplete={load} />
      )}
    </div>
  )
}

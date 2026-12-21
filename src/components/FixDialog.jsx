import React from 'react'
import ProcessPanel from './ProcessPanel.jsx'
import LibraryReleaseDialog from './LibraryReleaseDialog.jsx'
import TagName, { tagHintId } from './TagName.jsx'
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import ArtDialog from '../views/library/ArtDialog.jsx'
import DuplicatesDialog from './DuplicatesDialog.jsx'
import SplitReleasesDialog from './SplitReleasesDialog.jsx'
import TagFormatsDialog from './TagFormatsDialog.jsx'
import { artTargets } from '../views/library/coverArt.js'
import { spectrogramUrl } from '../data/health.js'
import { SEVERITY_WORD } from './integrityRuns.js'
import { ACTION_LABEL, FIX_INFO, RELEASE_ID_KEYS, groupButtons, loadFixes, moveSurplusOut, runFixAction, surplusFiles } from './healthFixes.js'
import { ignoreIssue } from '../data/health.js'
import { jobClient } from '../lib/jobClient.js'
import { BusyOverlay, JobBar } from './JobProgress.jsx'
import { replayGainTag } from './replayGainJob.js'
import { useJobBusy } from '../hooks/useJobs.js'
import { useReveal } from '../lib/reveal.js'
import IgnoreIssue from './IgnoreIssue.jsx'
import CauseGroups from './DecodeAdvice.jsx'
import DecodeRepairDialog from './DecodeRepairDialog.jsx'
import { adviceGroups } from './decodeRepair.js'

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

const refreshLibrary = () => window.dispatchEvent(new CustomEvent('gt:library-refresh'))
const fileName = p => p.split('/').pop() ?? p

const IssueName = ({ issue }) => issue.kind && issue.kind !== 'missing_tag'
  ? (issue.label ?? issue.key)
  : <TagName tagKey={issue.key} hintId={tagHintId('issue', issue.key)} />

// A file that fails a check: what is wrong, and its spectrogram for fake lossless
function FileHit({ hit }) {
  const [open, setOpen] = React.useState(false)
  const imgRef = useReveal(open)
  return (
    <li style={{ fontSize: 11, padding: '3px 0', display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span>
        <span className="mono" style={{ color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>{fileName(hit.path)}</span>
        {' · '}{hit.label ?? hit.key}{hit.severity ? ` (${SEVERITY_WORD[hit.severity]})` : ''}: {hit.detail}
      </span>
      {hit.actions?.includes('spectrogram') && (
        <span>
          <button type="button" className="btn sm" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Hide spectrogram' : ACTION_LABEL.spectrogram}</button>
          {open && (
            <img ref={imgRef} src={spectrogramUrl(hit.path)} alt={`Spectrogram of ${fileName(hit.path)}: time across, frequency up. A flat ceiling where the treble stops means a lossy source.`}
              style={{ display: 'block', width: '100%', maxWidth: 640, marginTop: 6, border: '1px solid var(--line)', background: 'var(--bg-3)', minHeight: 60 }} />
          )}
        </span>
      )}
    </li>
  )
}

// A surplus file: what makes it surplus, and the user's choice for it
function SurplusFile({ file, onChanged, onRetag }) {
  const [busy, setBusy] = React.useState(false)
  const run = async fn => {
    setBusy(true)
    try { await fn() } catch (e) { toast(`${fileName(file.path)}: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 }) } finally { setBusy(false) }
  }
  const keep = () => run(async () => {
    await ignoreIssue(sendJSON, [file.path], file.key, null)
    toast(`Kept ${fileName(file.path)}`, { tone: 'success' })
    onChanged()
  })
  const moveOut = () => run(async () => {
    const r = await moveSurplusOut(sendJSON, [file.path], msg => window.confirm(msg))
    if (!r) return
    if (r.moved.length) toast(`Moved ${fileName(file.path)} to the holding folder`, { tone: 'success' })
    if (r.errors.length) toast(`${fileName(file.path)}: ${r.errors[0].error}`, { tone: 'error', timeout: 8000 })
    onChanged()
  })
  return (
    <li style={{ fontSize: 11, padding: '4px 0', display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span>
        <span className="mono" style={{ color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>{fileName(file.path)}</span>
        {' · '}{file.detail}
      </span>
      <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" className="btn sm" disabled={busy} onClick={keep}>{ACTION_LABEL.keep_surplus}</button>
        <button type="button" className="btn sm" disabled={busy} onClick={moveOut}>{ACTION_LABEL.move_surplus}</button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => onRetag(file.path)}>{ACTION_LABEL.retag_surplus}</button>
      </span>
    </li>
  )
}

// One fix: the issues it addresses, what it does, and its buttons
function FixGroup({ group, issues, hits, busy, job, done, onAction, disabledActions, paths, onIgnored, surplus, onRetag, onRepair, onConvert }) {
  const info = FIX_INFO[group.fix] ?? { title: group.fix, text: '' }
  const buttons = groupButtons(group)
  const otherHits = adviceGroups(hits).other
  return (
    <section aria-label={info.title} data-fix={group.fix} style={{ border: '1.5px solid var(--line)', background: 'var(--bg-1)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.04em' }}>{info.title.toUpperCase()}</div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        {group.keys.map(key => {
          const issue = issues.find(i => i.key === key) ?? { key }
          return (
            <li key={key} style={{ fontSize: 12, display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <span style={{ color: issue.severity === 'info' ? 'var(--ink-3)' : issue.missing === issue.total ? 'var(--pink)' : 'var(--yellow)', fontSize: 10 }}>●</span>
              <span style={{ color: 'var(--ink-2)', fontWeight: 600 }}><IssueName issue={issue} /></span>
              {issue.missing != null && <span className="mono" style={{ fontSize: 10, color: 'var(--ink-4)' }}>{issue.missing}{issue.total > 1 ? `/${issue.total}` : ''}</span>}
              <IgnoreIssue compact paths={paths} issue={issue} name={issue.label ?? issue.key} onChanged={onIgnored} />
              {issue.hint && <span style={{ color: 'var(--ink-3)', flexBasis: '100%', paddingLeft: 18 }}>{issue.hint}</span>}
            </li>
          )
        })}
      </ul>
      {/* Decode errors by cause, with repair where it applies; other hits one by one */}
      <div style={{ paddingLeft: 18 }}>
        <CauseGroups hits={hits} onRepair={group.actions?.includes('repair_file') ? p => onRepair(p, 'lossless') : undefined}
          onSalvage={group.actions?.includes('salvage_file') ? p => onRepair(p, 'salvage') : undefined}
          onConvert={group.actions?.includes('convert_file_tags') ? onConvert : undefined} />
      </div>
      {otherHits.length > 0 && <ul style={{ listStyle: 'none', margin: 0, padding: '0 0 0 18px' }}>{otherHits.map(h => <FileHit key={`${h.path}\u0000${h.key}`} hit={h} />)}</ul>}
      {surplus?.length > 0 && <ul aria-label="Surplus files" style={{ listStyle: 'none', margin: 0, padding: '0 0 0 18px' }}>{surplus.map(f => <SurplusFile key={f.path} file={f} onChanged={onIgnored} onRetag={onRetag} />)}</ul>}
      <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{info.text}</div>
      {group.note && <div role="note" style={{ fontSize: 12, color: 'var(--yellow)' }}>{group.note}</div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {buttons.map((action, i) => (
          <button key={action} type="button" className={`btn sm${i === 0 ? ' primary' : ''}`} disabled={busy || disabledActions.has(action)} onClick={() => onAction(action, group)}>
            {busy && i === 0 ? 'Running…' : ACTION_LABEL[action] ?? action}
          </button>
        ))}
        {done && <span role="status" style={{ fontSize: 12, color: 'var(--green)' }}>{done}</span>}
      </div>
      {busy && job && group.fix === 'replaygain' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <JobBar job={job} label="ReplayGain" />
          <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>Runs in the background: you can close this dialog.</span>
        </div>
      )}
    </section>
  )
}

// ─── FixDialog ────────────────────────────────────────────────────────────────
//
// The issues of some tracks, grouped by the fix that addresses them
// (healthFixes.ts), each with its own buttons: only the fixes the user picks
// run. A MusicBrainz lookup runs only from the MusicBrainz group, or from an
// explicit "find the release" or "review the match" choice.
//
// Props:
//   paths       string[]      — library file paths to fix
//   scope       'track'|'album'
//   albumName   string        — display name for the header
//   artist      string        — the album artist, for MusicBrainz searches
//   albumPaths  string[]      — track scope: the album's files (ReplayGain is per album)
//   onEditTags  () => void    — where tags are typed in (the album or track editor)
//   onOpenLibrary () => void  — the album in the Library (from the Health page)
//   onClose     () => void

const FixDialog = ({ paths, scope, albumName, artist, albumPaths, onClose, onEditTags, onOpenLibrary }) => {
  const [data, setData] = React.useState(null) // null = loading
  const [loadError, setLoadError] = React.useState(null)
  const [view, setView] = React.useState('fixes') // 'fixes' | 'musicbrainz'
  const [opened, setOpened] = React.useState(null) // 'art' | 'find_release' | 'review_match' | 'review_duplicates' | 'split_releases' | 'convert_tag_formats'
  const [busy, setBusy] = React.useState(null) // the fix running
  const [busyJob, setBusyJob] = React.useState(null) // its job, for progress
  const [done, setDone] = React.useState({}) // fix → what was done
  const [activePaths, setActivePaths] = React.useState(new Set(paths))
  const [retag, setRetag] = React.useState(null) // a surplus file to pick a release for
  const [repair, setRepair] = React.useState(null) // { paths, mode }: files to repair or salvage
  const [convertPaths, setConvertPaths] = React.useState(null) // decode errors from non-standard tags: the tag format fix

  const load = React.useCallback(() => {
    setLoadError(null)
    loadFixes(sendJSON, paths).then(setData, e => setLoadError(errorMessage(e)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  React.useEffect(() => { load() }, [load])

  const changed = React.useCallback(() => { refreshLibrary(); load() }, [load])

  // ReplayGain is worked out per album: a track's fix runs it on its album
  const replayGainPaths = scope === 'track' ? albumPaths : paths
  const disabledActions = new Set([
    ...(!replayGainPaths?.length ? ['replaygain'] : []),
    ...(!onEditTags ? ['edit_tags'] : []),
    ...(!onOpenLibrary ? ['open_library'] : []),
  ])

  const onAction = async (action, group) => {
    if (action === 'edit_tags') { onEditTags?.(); return }
    if (action === 'open_library') { onOpenLibrary?.(); return }
    setBusy(group.fix)
    setBusyJob(null)
    const runJob = (url, body, opts) => jobClient.run(url, body, { ...opts, onStart: setBusyJob, onUpdate: setBusyJob })
    try {
      const message = await runFixAction(action, {
        sendJSON, runJob, group, tracks: data?.tracks, paths, replayGainPaths,
        open: a => a === 'musicbrainz' ? setView('musicbrainz') : setOpened(a),
      })
      if (message) {
        setDone(d => ({ ...d, [group.fix]: message }))
        changed()
      }
    } catch (e) {
      if (e.cancelled) toast(`${ACTION_LABEL[action] ?? action}: ${errorMessage(e)}`, { tone: 'warn' })
      else toast(`${ACTION_LABEL[action] ?? action} failed: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 })
    } finally { setBusy(null); setBusyJob(null) }
  }
  // ReplayGain started here or elsewhere (Health, the album page) and still running
  const rgElsewhere = useJobBusy(replayGainPaths?.length ? replayGainTag(replayGainPaths) : null)

  const handleFixComplete = React.useCallback(async donePaths => {
    await sendJSON('/api/library/recompute-health', 'POST')
      .catch(e => toast(`Health scores were not recalculated: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 }))
    toast(`${donePaths.length} track${donePaths.length !== 1 ? 's' : ''} tagged from MusicBrainz`, { tone: 'success' })
    setDone(d => ({ ...d, musicbrainz: `Tagged ${donePaths.length} track${donePaths.length !== 1 ? 's' : ''}` }))
    setView('fixes')
    changed()
  }, [changed])

  const togglePath = p => setActivePaths(prev => {
    const next = new Set(prev)
    if (next.has(p)) next.delete(p); else next.add(p)
    return next
  })

  const issues = data?.issues ?? []
  const headerLabel = albumName ? `FIX — ${albumName}` : scope === 'album' ? 'FIX ALBUM' : 'FIX TRACK'

  const fixesView = (
    <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, background: 'var(--bg-0)' }}>
      {loadError ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>
          Could not load issues: {loadError} <button className="btn sm" onClick={load}>Retry</button>
        </div>
      ) : data === null ? (
        <div style={{ fontSize: 12, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)' }}>Loading…</div>
      ) : data.fixes.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--green)' }}>✓ No issues</div>
      ) : (
        <>
          <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Each fix runs only when you choose it.</div>
          {data.fixes.map(group => (
            <FixGroup key={group.fix} group={group} issues={issues} busy={busy === group.fix || (group.fix === 'replaygain' && rgElsewhere)} job={busy === group.fix ? busyJob : null} done={done[group.fix]}
              hits={group.fix === 'file' || group.fix === 'tag_formats' ? data.tracks.filter(t => group.keys.includes(t.key)) : []}
              disabledActions={disabledActions} onAction={onAction} paths={paths} onIgnored={changed}
              surplus={group.fix === 'surplus' ? surplusFiles(group, data.tracks) : null} onRetag={setRetag}
              onRepair={(p, mode) => setRepair({ paths: p, mode })} onConvert={setConvertPaths} />
          ))}
        </>
      )}
      {scope === 'track' && data?.fixes.some(g => g.fix === 'replaygain') && !albumPaths?.length && (
        <div style={{ fontSize: 12, color: 'var(--yellow)' }}>ReplayGain is worked out per album: run it from the album.</div>
      )}
    </div>
  )

  // The MusicBrainz step: the analysis and release picker, on the tracks chosen
  const musicBrainzView = (
    <div className="dialog-split" style={{ background: 'var(--bg-0)' }}>
      <div className="dialog-side" style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto', background: 'var(--bg-1)' }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--line-soft)' }}>
          <button type="button" className="btn ghost sm" onClick={() => setView('fixes')}>← All fixes</button>
        </div>
        {paths.length > 1 && (
          <>
            <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--line-soft)', fontSize: 11, color: 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ flex: 1 }}>Tracks to look up</span>
              <button className="btn ghost" onClick={() => setActivePaths(new Set(paths))} style={{ padding: '1px 6px', fontSize: 10 }}>All</button>
            </div>
            <div style={{ flex: 1, overflow: 'auto' }}>
              {paths.map(p => (
                <label key={p} style={{
                  display: 'flex', alignItems: 'center', gap: 8, padding: '5px 12px', borderBottom: '1px solid var(--line-soft)', cursor: 'pointer',
                  background: activePaths.has(p) ? 'color-mix(in oklch, var(--cyan) 8%, transparent)' : 'transparent',
                }}>
                  <input type="checkbox" checked={activePaths.has(p)} onChange={() => togglePath(p)} style={{ accentColor: 'var(--cyan)' }} />
                  <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)', color: 'var(--ink-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fileName(p)}</span>
                </label>
              ))}
            </div>
          </>
        )}
      </div>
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
  )

  const artGroup = data?.fixes.find(g => g.fix === 'art')
  // The files whose tag formats differ from the preference; stable, so the preview is read once
  const tagFormatPaths = React.useMemo(() => {
    const hit = [...new Set((data?.tracks ?? []).filter(t => t.key === 'tag_formats').map(t => t.path))]
    return hit.length ? hit : paths
  }, [data, paths])

  return (
    <div className="dialog-backdrop" style={{ zIndex: 110 }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label={headerLabel}
        style={{ position: 'relative', width: view === 'musicbrainz' ? 'min(92vw, 1200px)' : 'min(92vw, 760px)', height: view === 'musicbrainz' ? 'min(90dvh, 820px)' : undefined, maxHeight: '90dvh', boxShadow: '4px 4px 0 var(--cyan)' }}>
        <div className="dialog-bar" style={{ padding: '8px 16px', minHeight: 48, gap: 12, borderBottom: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 14, letterSpacing: '0.04em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{headerLabel}</span>
          <span style={{ fontSize: 11, color: 'var(--ink-4)', fontFamily: 'var(--f-mono)', whiteSpace: 'nowrap', flexShrink: 0 }}>
            {paths.length} track{paths.length !== 1 ? 's' : ''}
          </span>
          {issues.length > 0 && (
            <span style={{ fontSize: 11, color: 'var(--yellow)', fontFamily: 'var(--f-mono)', whiteSpace: 'nowrap', flexShrink: 0 }}>
              · {issues.length} issue{issues.length !== 1 ? 's' : ''}
            </span>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose} style={{ padding: '3px 10px', fontSize: 11 }}>✕ Close</button>
        </div>
        {view === 'musicbrainz' ? musicBrainzView : fixesView}
        {/* Re-check reads the files again: the dialog waits for it */}
        {busy === 'file' && <BusyOverlay title="Checking the files again…" job={busyJob ?? undefined} />}
      </div>
      {opened === 'art' && (
        <ArtDialog albumObj={{ name: albumName ?? '', tracks: paths.map(path => ({ path })) }} targets={artTargets(issues)}
          onChanged={refreshLibrary}
          onClose={() => { setOpened(null); changed() }} />
      )}
      {opened === 'review_duplicates' && (
        <DuplicatesDialog paths={albumPaths?.length ? albumPaths : paths} onChanged={refreshLibrary}
          onClose={() => { setOpened(null); changed() }} />
      )}
      {opened === 'split_releases' && (
        <SplitReleasesDialog paths={albumPaths?.length ? albumPaths : paths} onChanged={refreshLibrary}
          onClose={() => { setOpened(null); changed() }} />
      )}
      {opened === 'convert_tag_formats' && (
        <TagFormatsDialog paths={tagFormatPaths}
          onDone={() => { setDone(d => ({ ...d, tag_formats: 'Converted' })); refreshLibrary() }}
          onClose={() => { setOpened(null); changed() }} />
      )}
      {convertPaths && (
        <TagFormatsDialog paths={convertPaths} onDone={refreshLibrary}
          onClose={() => { setConvertPaths(null); changed() }} />
      )}
      {(opened === 'find_release' || opened === 'review_match') && (
        <LibraryReleaseDialog paths={paths} artist={artist} album={albumName}
          {...(opened === 'find_release' ? {
            onlyKeys: RELEASE_ID_KEYS,
            title: 'MUSICBRAINZ — FIND THE RELEASE FOR COVER ART',
            note: 'Only the release IDs are written, so the Cover Art Archive can be searched.',
          } : {})}
          onClose={() => setOpened(null)}
          onApplied={() => { if (opened === 'find_release' && artGroup) setDone(d => ({ ...d, art: 'Release ID written' })); changed() }} />
      )}
      {repair && (
        <DecodeRepairDialog paths={repair.paths} mode={repair.mode} onChanged={refreshLibrary}
          onClose={() => { setRepair(null); changed() }} />
      )}
      {retag && (
        <LibraryReleaseDialog paths={[retag]} artist={artist} album={albumName}
          onClose={() => setRetag(null)}
          onApplied={() => { setRetag(null); changed() }} />
      )}
    </div>
  )
}

export default FixDialog

import React from 'react'
import { TAG_BY_KEY } from '../../data/tags.js'
import { sendJSON } from '../../lib/api.js'
import FixDialog from '../../components/FixDialog.jsx'
import LibraryReleaseDialog from '../../components/LibraryReleaseDialog.jsx'
import { toast } from '../../components/Toast.jsx'
import { isMultiDisc, trackLabel } from '../../components/libraryTracks.js'
import { ALBUM_TAG_KEYS, albumTagValues, albumMoreKeys, planAlbumEdit, planWrites, lacksReplayGain } from './albumTags.js'
import { changedKeys } from './trackFields.js'
import { albumFormats, albumIssueChips, albumIssueText, plural, relativePath, totalDuration } from './format.js'
import { writeTags } from './libraryApi.js'
import TagField, { AddTag, tagLabel } from './TagField.jsx'
import AlbumArt from './AlbumArt.jsx'
import ArtworkPanel from './ArtworkPanel.jsx'
import ArtDialog from './ArtDialog.jsx'
import { artTargets } from './coverArt.js'
import { directFix, fixButtonLabel } from '../../components/healthFixes.js'
import IgnoreIssue, { ignoredNote } from '../../components/IgnoreIssue.jsx'
import { fetchAlbumIssues } from '../../data/health.js'
import DeleteDialog from './DeleteDialog.jsx'
import EditReviewDialog from './EditReviewDialog.jsx'
import MenuButton from './MenuButton.jsx'
import { BackIcon, ChevronIcon } from './icons.jsx'
import { runReplayGainJob, replayGainTag, replayGainProblem, replayGainOutcome } from '../../components/replayGainJob.js'
import { useJobBusy } from '../../hooks/useJobs.js'
import { useReveal } from '../../lib/reveal.js'

const COVER_ART = 'cover_art'
const issueName = key => key === COVER_ART ? 'Cover art' : tagLabel(key)

/**
 * An album: its art, tracks and album tags, read-only until "Edit album
 * tags". Saving an edit that only fills empty tags writes at once; one that
 * replaces a value shows each file's change first.
 */
export default function AlbumView({ artist, album, followed, albumNode, tracks, tracksError, onRetry, libraryPath, tagSettings, isMobile, onBack, onOpenTrack, onChanged, onDeleted }) {
  const [editing, setEditing] = React.useState(false)
  const [vals, setVals] = React.useState({})
  const [orig, setOrig] = React.useState({})
  const [added, setAdded] = React.useState([])
  const [moreOpen, setMoreOpen] = React.useState(false)
  // Opened on request: scrolled into view and focused (useReveal)
  const moreRef = useReveal(moreOpen)
  const [review, setReview] = React.useState(null)
  const [writing, setWriting] = React.useState(false)
  const [writeError, setWriteError] = React.useState(null)
  const [dialog, setDialog] = React.useState(null) // 'art' | 'refetch' | 'fix' | 'delete'
  const [artVersion, setArtVersion] = React.useState(0)
  // ReplayGain runs as a background job; started here, on Health or in Fix
  const [rgStarting, setRgStarting] = React.useState(false)
  // Every issue, ignored ones included (the chips); null until loaded
  const [allIssues, setAllIssues] = React.useState(null)
  const [issuesVersion, setIssuesVersion] = React.useState(0)

  // A new album starts read-only; the same album, renamed by a write, keeps its dialog open
  React.useEffect(() => {
    if (followed) return
    setEditing(false); setAdded([]); setMoreOpen(false); setReview(null); setWriteError(null); setDialog(null)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artist, album])

  const loaded = Array.isArray(tracks) && tracks.length > 0
  const paths = React.useMemo(() => (tracks ?? []).map(t => t.path), [tracks])
  const rgRunning = useJobBusy(paths.length ? replayGainTag(paths) : null) || rgStarting
  const unhealthy = albumNode?.unhealthy || (tracks ?? []).some(t => t.health != null && t.health < 100)

  // What the album's issues are (the health chips), as on the Health page
  // with "Show ignored issues" on: an album whose issues are all ignored
  // still shows them, muted, to undo
  React.useEffect(() => {
    setAllIssues(null)
    if (paths.length === 0) return
    let live = true
    fetchAlbumIssues(sendJSON, paths, { showIgnored: true })
      .then(list => { if (live) setAllIssues(list) })
      .catch(() => {})
    return () => { live = false }
  }, [unhealthy, paths, issuesVersion])
  // Info hits are not scored, so they don't make the album one with issues
  const issues = allIssues && allIssues.filter(i => i.severity !== 'info' && !i.ignored)
  const ignoreChanged = () => { setIssuesVersion(v => v + 1); onChanged?.() }

  const hidden = k => tagSettings[k] === 'ignored' || !!TAG_BY_KEY[k]?.readOnly || !!TAG_BY_KEY[k]?.mergedInto
  const list = tracks ?? []
  const has = k => list.some(t => (t.tags?.[k] ?? '') !== '')
  const primary = ALBUM_TAG_KEYS.filter(k => !hidden(k) && (TAG_BY_KEY[k] || has(k)))
  const more = [...new Set([...albumMoreKeys(list, primary, { hidden }), ...added])].filter(k => !primary.includes(k))
  const values = albumTagValues(list, [...primary, ...more])

  const startEdit = () => {
    const v = Object.fromEntries([...primary, ...more].map(k => [k, values[k].varies ? '' : values[k].value]))
    setVals(v); setOrig(v); setWriteError(null); setEditing(true)
  }
  const cancelEdit = () => { setEditing(false); setAdded([]); setWriteError(null) }
  const addKey = key => {
    setAdded(a => a.includes(key) ? a : [...a, key])
    setVals(v => key in v ? v : { ...v, [key]: '' })
    setOrig(v => key in v ? v : { ...v, [key]: '' })
    setMoreOpen(true)
  }
  const changed = changedKeys(vals, orig)
  const changes = Object.fromEntries(changed.map(k => [k, vals[k].trim()]))
  const plan = editing ? planAlbumEdit(list, changes) : null

  const write = async writes => {
    // Blocks the editor while it writes, with n of N and Cancel (stops before the next file)
    const cancel = new AbortController()
    const progress = (done, total) => setWriting({ done, total, cancel: () => cancel.abort() })
    progress(0, writes.length)
    setWriteError(null)
    const { written, failed } = await writeTags(writes, undefined, { onProgress: progress, signal: cancel.signal })
    setWriting(false)
    if (failed.length) {
      setWriteError(`${failed.length} of ${writes.length} files not written: ${failed[0].error}`)
      if (written.length) onChanged?.()
      return
    }
    const n = writes.reduce((s, w) => s + Object.keys(w.tags).length, 0)
    toast(`Saved ${n} change${n === 1 ? '' : 's'} to ${plural(writes.length, 'file')}`, { tone: 'success' })
    setReview(null)
    setEditing(false)
    setAdded([])
    onChanged?.({ album: changes.album, albumartist: changes.albumartist })
  }
  const save = () => {
    if (!plan || plan.files.length === 0) { cancelEdit(); return }
    if (plan.replaces) setReview(plan)
    else write(planWrites(plan, new Set()))
  }

  const replayGain = async scope => {
    if (scope === 'missing' && !lacksReplayGain(list)) { toast('Every track has ReplayGain'); return }
    setRgStarting(true)
    try {
      const result = await runReplayGainJob(paths, { album: true, onStart: () => setRgStarting(false) })
      const [message, tone] = replayGainOutcome(result, paths.length)
      toast(message, { tone, ...(tone === 'warn' ? { timeout: 12000 } : {}) })
      onChanged?.()
    } catch (e) {
      const [message, tone] = replayGainProblem(e)
      toast(message, { tone, timeout: 8000 })
    } finally { setRgStarting(false) }
  }

  const year = albumNode?.year ?? null
  const folder = paths[0] ? relativePath(paths[0].slice(0, paths[0].lastIndexOf('/')), libraryPath) : ''
  const meta = loaded ? [plural(list.length, 'track'), totalDuration(list), albumFormats(list), !isMobile && folder].filter(Boolean).join(' · ') : ''
  const genreList = loaded && list.every(t => t.fmt === 'MP3')

  const menu = [
    { label: rgRunning ? 'ReplayGain running…' : 'ReplayGain: tracks missing it', disabled: rgRunning || !loaded, onSelect: () => replayGain('missing'), hint: 'Scan the album when any track has no ReplayGain' },
    { label: 'ReplayGain: all tracks', disabled: rgRunning || !loaded, onSelect: () => replayGain('all') },
    'separator',
    { label: 'Fix issues…', disabled: !loaded, onSelect: () => setDialog('fix') },
    { label: 'Cover art…', disabled: !loaded, onSelect: () => setDialog('art') },
    'separator',
    { label: 'Delete album…', danger: true, disabled: !loaded, onSelect: () => setDialog('delete') },
  ]

  // ReplayGain issues only: scan ReplayGain again; missing art only: the art
  // step; anything else: the fix dialog (healthFixes.js)
  const direct = directFix(issues)
  const gainOnly = direct === 'replaygain'
  const issueText = albumIssueText(issues, issueName)
  const mobileRow = isMobile ? { minHeight: 44, fontSize: 14, display: 'flex' } : undefined
  // Before the issues load, or when none is listed: one link to the fixes
  const oneLink = (
    <button key="all" type="button" className="lib-health" disabled={gainOnly && rgRunning}
      onClick={() => gainOnly ? replayGain('all') : setDialog(direct === 'art' ? 'art' : 'fix')}
      title={issueText.title}
      style={mobileRow}>
      <span className="lib-dot" />
      <span style={{ flex: isMobile ? 1 : undefined }}>{issueText.text}</span>
      <span className="go">{direct ? fixButtonLabel(issues, rgRunning) : 'Fix'}</span>
    </button>
  )
  // One chip per issue: Fix (as the link above, for that issue) and Ignore;
  // an ignored one muted, with Undo
  const chip = ({ issue, name, ignored, info }) => {
    const ignore = (
      <IgnoreIssue compact paths={paths} issue={issue} name={`${name} on ${album}`} unignoreLabel="Undo" onChanged={ignoreChanged} />
    )
    const key = `${issue.key}${ignored ? ':ignored' : ''}`
    if (ignored || info) {
      return (
        <div key={key} className="lib-health lib-health-muted" title={ignored ? ignoredNote(issue) : issue.hint} style={mobileRow}>
          <span className="lib-dot" />
          <span style={{ flex: isMobile ? 1 : undefined }}>{name}{ignored ? ' · Ignored' : ''}</span>
          {ignore}
        </div>
      )
    }
    const fix = directFix([issue])
    return (
      <div key={key} className="lib-health-chip" style={mobileRow}>
        <button type="button" className="lib-health" disabled={fix === 'replaygain' && rgRunning} title={issue.hint}
          onClick={() => fix === 'replaygain' ? replayGain('all') : setDialog(fix === 'art' ? 'art' : 'fix')}
          style={isMobile ? { flex: 1, minHeight: 44, fontSize: 14 } : undefined}>
          <span className="lib-dot" />
          <span style={{ flex: isMobile ? 1 : undefined }}>{name}</span>
          <span className="go">{fix ? fixButtonLabel([issue], rgRunning) : 'Fix'}</span>
        </button>
        {ignore}
      </div>
    )
  }
  const chips = albumIssueChips(allIssues, issueName)
  const healthLink = loaded && (chips.length > 0 || unhealthy) && (
    <div className="lib-health-list" role="group" aria-label="Album health" style={isMobile ? { margin: '0 16px 16px', alignItems: 'stretch' } : undefined}>
      {chips.some(c => !c.ignored && !c.info) || !unhealthy ? chips.map(chip) : [oneLink, ...chips.map(chip)]}
    </div>
  )

  const field = key => (
    <TagField key={key} tagKey={key} scope="album" editing={editing}
      value={editing ? vals[key] ?? '' : values[key]?.value ?? ''} original={editing ? orig[key] ?? '' : undefined}
      varies={values[key]?.varies} mandatory={tagSettings[key] === 'mandatory'} genreList={genreList}
      onChange={(k, v) => setVals(prev => ({ ...prev, [k]: v }))} />
  )
  const phoneRow = key => {
    const v = values[key]
    const text = v.varies ? 'Differs between tracks' : v.empty ? (tagSettings[key] === 'mandatory' ? 'Missing · mandatory' : 'Empty') : v.value
    const color = !v.varies && v.empty && tagSettings[key] === 'mandatory' ? 'var(--yellow)' : v.varies || v.empty ? 'var(--ink-3)' : 'var(--ink)'
    return (
      <div key={key} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '10px 0', borderBottom: '1px solid var(--line-soft)' }}>
        <span style={{ color: 'var(--ink-3)', fontSize: 13 }}>{tagLabel(key)}</span>
        <span style={{ fontSize: 14, textAlign: 'right', color, overflowWrap: 'anywhere', minWidth: 0 }}>{text}</span>
      </div>
    )
  }
  const showMore = editing ? (moreOpen || more.some(k => changed.includes(k))) : moreOpen
  const moreToggle = more.length > 0 && (
    <button type="button" className="btn ghost" aria-expanded={showMore} onClick={() => setMoreOpen(o => !o)} style={{ alignSelf: isMobile ? 'stretch' : 'flex-start' }}>
      <ChevronIcon open={showMore} /> {showMore ? 'Fewer tags' : `More tags (${more.length})`}
    </button>
  )
  const editBar = editing && (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', paddingTop: 12, borderTop: '1.5px solid var(--line)' }}>
      <span role="status" style={{ flex: '1 1 160px', color: writeError ? 'var(--pink)' : 'var(--ink-2)', fontSize: 13 }}>
        {writeError ?? (plan?.files.length ? `${plural(plan.files.length, 'file')} to change${plan.replaces ? ' · replaces values, review first' : ''}` : `Applies to all ${plural(list.length, 'track')}`)}
      </span>
      <button className="btn" onClick={cancelEdit} disabled={writing}>Cancel</button>
      <button className="btn primary" onClick={save} disabled={writing || changed.length === 0}>
        {writing ? `Saving ${writing.done ?? 0} of ${writing.total ?? 0}…` : plan?.replaces ? 'Review & save' : 'Save'}
      </button>
    </div>
  )
  const tagsSection = (
    <section style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <h2 className="label" style={{ margin: 0 }}>Album tags <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>· same on every track</span></h2>
      {isMobile && !editing
        ? <div>{primary.map(phoneRow)}{showMore && <div ref={moreRef}>{more.map(phoneRow)}</div>}</div>
        : <>
            <div className="lib-fields two">{primary.map(field)}</div>
            {showMore && more.length > 0 && <div ref={moreRef} className="lib-fields two">{more.map(field)}</div>}
          </>}
      {moreToggle}
      {editing && <AddTag shown={[...primary, ...more]} onAdd={addKey} />}
      {editBar}
    </section>
  )

  const multiDisc = isMultiDisc(list)
  const tracksSection = (
    <section style={{ flex: 1.4, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <h2 className="label" style={{ margin: 0, padding: isMobile ? '0 16px' : 0 }}>Tracks</h2>
      {isMobile ? (
        <div style={{ borderTop: '1.5px solid var(--line)' }}>
          {list.map(t => (
            <button key={t.path} type="button" className="lib-row" onClick={() => onOpenTrack(t)} style={{ minHeight: 52, padding: '6px 16px', border: 0, borderBottom: '1px solid var(--line-soft)', background: 'none', fontSize: 15 }}>
              <span className="count" style={{ width: 30, fontSize: 12 }}>{trackLabel(t, multiDisc)}</span>
              <span className="name">{t.title || 'Untitled'}</span>
              <span className="count" style={{ fontSize: 12 }}>{t.dur}</span>
              <ChevronIcon size={18} />
            </button>
          ))}
        </div>
      ) : (
        <table className="lib-tracks">
          <thead><tr>
            <th scope="col" style={{ width: '8%' }}>#</th>
            <th scope="col" style={{ width: '42%' }}>Title</th>
            <th scope="col" style={{ width: '26%' }}>Artist</th>
            <th scope="col" style={{ width: '12%' }}>Format</th>
            <th scope="col" style={{ width: '12%', textAlign: 'right' }}>Length</th>
          </tr></thead>
          <tbody>
            {list.map((t, i) => (
              <React.Fragment key={t.path}>
                {multiDisc && (i === 0 || list[i - 1].disc !== t.disc) && (
                  <tr><td colSpan={5} className="disc">Disc {t.disc}</td></tr>
                )}
                <tr>
                  <td className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{trackLabel(t, multiDisc)}</td>
                  <td><button type="button" className="link" onClick={() => onOpenTrack(t)}>{t.title || 'Untitled'}</button></td>
                  <td style={{ color: 'var(--ink-2)' }}>{t.artist}</td>
                  <td style={{ color: 'var(--ink-3)', fontSize: 12 }}>{t.fmt}</td>
                  <td className="mono" style={{ textAlign: 'right', fontSize: 12, color: 'var(--ink-2)' }}>{t.dur}</td>
                </tr>
              </React.Fragment>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )

  const artworkSection = loaded && <ArtworkPanel trackPaths={paths} tracks={list} version={artVersion} isMobile={isMobile} />

  const status = !loaded && (
    <div style={{ padding: 32, color: tracksError ? 'var(--pink)' : 'var(--ink-3)', fontSize: 13 }} role={tracksError ? 'alert' : undefined}>
      {tracksError
        ? <>Could not load the album: {tracksError} <button className="btn sm" onClick={onRetry}>Retry</button></>
        : Array.isArray(tracks) ? 'This album is no longer in the library.' : 'Loading…'}
    </div>
  )

  const dialogs = (
    <>
      {dialog === 'art' && <ArtDialog albumObj={{ name: album, tracks: list }} targets={artTargets(issues)} onClose={() => { setDialog(null); setArtVersion(v => v + 1); onChanged?.() }} />}
      {dialog === 'refetch' && (
        <LibraryReleaseDialog paths={paths} artist={artist} album={album}
          onClose={() => setDialog(null)} onApplied={() => onChanged?.()} />
      )}
      {dialog === 'fix' && (
        <FixDialog paths={paths} scope="album" albumName={album} artist={artist}
          onEditTags={() => { setDialog(null); startEdit() }}
          onClose={() => { setDialog(null); onChanged?.() }} />
      )}
      {dialog === 'delete' && (
        <DeleteDialog sel={{ kind: 'album', artist, album }} paths={paths}
          onDeleted={onDeleted} onPartlyDeleted={() => onChanged?.()} onClose={() => setDialog(null)} />
      )}
      {review && (
        <EditReviewDialog plan={review} trackCount={list.length} writing={writing} error={writeError}
          onWrite={optOut => write(planWrites(review, optOut))} onClose={() => { setReview(null); setWriteError(null) }} />
      )}
    </>
  )

  if (isMobile) {
    return (
      <div className="lib-phone" style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="lib-phone-head">
          <button className="btn ghost" onClick={onBack}><BackIcon /> <span>Library</span></button>
          <span style={{ flex: 1 }} />
          <MenuButton label="Album actions" items={menu} style={{ border: 0, minHeight: 44, minWidth: 44 }} />
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', minWidth: 0 }}>
          <section style={{ display: 'flex', gap: 16, padding: '18px 16px', alignItems: 'flex-end' }}>
            <AlbumArt artPath={albumNode?.artPath} name={album} size={116} version={artVersion} onOpen={loaded ? () => setDialog('art') : undefined} label="Cover art" />
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>{[artist, year].filter(Boolean).join(' · ')}</span>
              <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: 24, lineHeight: 1.05, overflowWrap: 'anywhere' }}>{album}</h1>
              {meta && <span style={{ fontSize: 13, color: 'var(--ink-2)' }}>{meta}</span>}
            </div>
          </section>
          {status}
          {loaded && (<>
            {!editing && (
              <div style={{ display: 'flex', gap: 10, padding: '0 16px 16px' }}>
                <button className="btn" style={{ flex: 1, justifyContent: 'center' }} onClick={startEdit}>Edit album tags</button>
                <button className="btn" style={{ flex: 1, justifyContent: 'center' }} onClick={() => setDialog('refetch')}>Refetch</button>
              </div>
            )}
            {healthLink}
            {!editing && tracksSection}
            <div style={{ padding: '20px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>{tagsSection}</div>
            {!editing && <div style={{ paddingBottom: 24 }}>{artworkSection}</div>}
          </>)}
        </div>
        {dialogs}
      </div>
    )
  }

  return (
    <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <section style={{ display: 'flex', gap: 24, alignItems: 'flex-end', padding: '28px 32px', borderBottom: '1.5px solid var(--line)', background: 'var(--bg-1)' }}>
        <AlbumArt artPath={albumNode?.artPath} name={album} size={150} version={artVersion} onOpen={loaded ? () => setDialog('art') : undefined} label="Cover art: manage" />
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label" style={{ margin: 0 }}>{[artist, 'Album', year].filter(Boolean).join(' · ')}</span>
          <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: 44, lineHeight: 1.05, overflowWrap: 'anywhere' }}>{album}</h1>
          {meta && <div style={{ color: 'var(--ink-2)', fontSize: 14, overflowWrap: 'anywhere' }}>{meta}</div>}
          <div style={{ display: 'flex', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
            <button className="btn" onClick={editing ? cancelEdit : startEdit} disabled={!loaded} aria-pressed={editing}>{editing ? 'Editing album tags' : 'Edit album tags'}</button>
            <button className="btn" onClick={() => setDialog('refetch')} disabled={!loaded} title="Look up this album on MusicBrainz and choose the tags to write">Refetch from MusicBrainz</button>
            <button className="btn" onClick={() => setDialog('art')} disabled={!loaded}>Cover art…</button>
            <MenuButton label="More album actions" items={menu} />
          </div>
        </div>
        {healthLink}
      </section>
      {status}
      {loaded && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 24, padding: '24px 32px', overflow: 'auto' }}>
          <div style={{ display: 'flex', gap: 28, alignItems: 'flex-start' }}>
            {tracksSection}
            {tagsSection}
          </div>
          {artworkSection}
        </div>
      )}
      {dialogs}
    </div>
  )
}

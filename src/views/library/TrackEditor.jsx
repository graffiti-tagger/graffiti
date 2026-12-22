import React from 'react'
import { TAGS, TAG_BY_KEY } from '../../data/tags.js'
import { getJSON, errorMessage } from '../../lib/api.js'
import FixDialog from '../../components/FixDialog.jsx'
import LibraryReleaseDialog from '../../components/LibraryReleaseDialog.jsx'
import { toast } from '../../components/Toast.jsx'
import { trackFieldKeys, changedKeys } from './trackFields.js'
import { changeSummary, relativePath, tagText } from './format.js'
import { writeTags } from './libraryApi.js'
import TagField, { AddTag, tagLabel } from './TagField.jsx'
import AlbumArt from './AlbumArt.jsx'
import ArtworkPanel from './ArtworkPanel.jsx'
import MenuButton from './MenuButton.jsx'
import DeleteDialog from './DeleteDialog.jsx'
import { BackIcon, ChevronIcon } from './icons.jsx'
import { useReveal } from '../../lib/reveal.js'

const EXTRA_KEYS = 'gt:editor:extraFields'
const NUMBER_KEYS = new Set(['tracknumber', 'tracktotal', 'discnumber', 'disctotal'])

/**
 * One track's tags, read from the file. The useful tags first, the rest
 * under More tags; Save (in the bar at the bottom) writes the changed tags.
 */
export default function TrackEditor({ artist, album, track, albumPaths, albumNode, trackIndex, trackCount, libraryPath, tagSettings, isMobile, onOpenAlbum, onSaved, onDeleted }) {
  const [fileTags, setFileTags] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [revision, setRevision] = React.useState(0)
  const [vals, setVals] = React.useState({})
  const [orig, setOrig] = React.useState({})
  const [saving, setSaving] = React.useState(false)
  const [message, setMessage] = React.useState(null)
  const [moreOpen, setMoreOpen] = React.useState(false)
  // Opened on request: scrolled into view and focused (useReveal)
  const moreRef = useReveal(moreOpen)
  const [dialog, setDialog] = React.useState(null) // 'refetch' | 'fix' | 'delete'
  const [extraKeys, setExtraKeys] = React.useState(() => {
    try { return JSON.parse(localStorage.getItem(EXTRA_KEYS) ?? '[]') } catch { return [] }
  })
  React.useEffect(() => { localStorage.setItem(EXTRA_KEYS, JSON.stringify(extraKeys)) }, [extraKeys])

  React.useEffect(() => {
    setFileTags(null)
    setLoadError(null)
    setMessage(null)
    let live = true
    getJSON(`/api/tags?path=${encodeURIComponent(track.path)}`)
      .then(data => {
        if (!data || typeof data !== 'object') throw new Error('Unexpected response from /api/tags')
        if (live) setFileTags(data.logicalTags ?? data.tags ?? {})
      })
      .catch(e => { if (live) setLoadError(errorMessage(e)) })
    return () => { live = false }
  }, [track.path, revision])

  const { primary, more } = trackFieldKeys({
    fileTags: fileTags ?? {}, extraKeys, tagSettings, tagByKey: TAG_BY_KEY, order: TAGS.map(t => t.key),
  })
  const allKeys = [...primary, ...more].join('\n')

  // The values shown: the file's, plus empty fields for added tags
  React.useEffect(() => {
    if (!fileTags) return
    const v = Object.fromEntries(allKeys.split('\n').filter(Boolean).map(k => [k, tagText(fileTags[k])]))
    setVals(v)
    setOrig(v)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileTags])
  React.useEffect(() => {
    // A tag added to the editor gets an empty field
    setVals(v => { const n = { ...v }; for (const k of allKeys.split('\n')) if (k && !(k in n)) n[k] = ''; return n })
    setOrig(v => { const n = { ...v }; for (const k of allKeys.split('\n')) if (k && !(k in n)) n[k] = ''; return n })
  }, [allKeys])

  const changed = changedKeys(vals, orig)
  const dirty = changed.length > 0
  const onChange = (key, value) => { setMessage(null); setVals(v => ({ ...v, [key]: value })) }

  const save = async () => {
    if (!dirty || saving) return
    setSaving(true)
    const tags = Object.fromEntries(changed.map(k => [k, vals[k]]))
    const { failed } = await writeTags([{ path: track.path, tags }])
    setSaving(false)
    if (failed.length) { setMessage({ error: true, text: `Not saved: ${failed[0].error}` }); return }
    setOrig({ ...vals })
    const text = `Saved ${changed.length} change${changed.length === 1 ? '' : 's'} to 1 file`
    setMessage({ text })
    toast(text, { tone: 'success' })
    onSaved?.(tags)
  }
  const revert = () => { setVals({ ...orig }); setMessage({ text: 'Changes reverted' }) }
  const addKey = key => {
    if (!extraKeys.includes(key)) setExtraKeys(e => [...e, key])
    setMoreOpen(true)
  }

  const isId3 = track.fmt === 'MP3'
  const field = key => (
    <TagField key={key} tagKey={key} scope="track" editing value={vals[key] ?? ''} original={orig[key] ?? ''}
      mandatory={tagSettings[key] === 'mandatory'} fmt={track.fmt} genreList={isId3} onChange={onChange} />
  )
  const relPath = relativePath(track.path, libraryPath)
  const trackPathList = React.useMemo(() => [track.path], [track.path])
  const summary = message?.text ?? (dirty ? changeSummary(changed, tagLabel) : 'No unsaved changes')
  const loadingNote = !fileTags && !loadError && <p style={{ color: 'var(--ink-3)', fontSize: 13 }}>Loading tags…</p>
  const errorNote = loadError && (
    <p role="alert" style={{ color: 'var(--pink)', fontSize: 13 }}>
      Could not read the file's tags: {loadError}{' '}
      <button className="btn sm" onClick={() => setRevision(r => r + 1)}>Retry</button>
    </p>
  )
  const moreToggle = more.length > 0 && (
    <button type="button" className="btn ghost" aria-expanded={moreOpen} onClick={() => setMoreOpen(o => !o)}
      style={{ alignSelf: isMobile ? 'stretch' : 'flex-start', justifyContent: isMobile ? 'space-between' : 'center' }}>
      {!isMobile && <ChevronIcon open={moreOpen} />}
      {moreOpen ? 'Fewer tags' : `More tags (${more.length})`}
      {isMobile && <ChevronIcon open={moreOpen} />}
    </button>
  )
  const anyMoreChanged = more.some(k => changed.includes(k))
  const showMore = moreOpen || anyMoreChanged
  const menu = [
    { label: 'Fix issues…', onSelect: () => setDialog('fix') },
    { label: 'Re-read tags from the file', onSelect: () => setRevision(r => r + 1) },
  ]
  const dialogs = (
    <>
      {dialog === 'refetch' && (
        <LibraryReleaseDialog paths={[track.path]} artist={artist} album={album}
          onClose={() => setDialog(null)} onApplied={() => { setRevision(r => r + 1); onSaved?.({}) }} />
      )}
      {dialog === 'fix' && (
        <FixDialog paths={[track.path]} scope="track" albumName={album} artist={artist} albumPaths={albumPaths}
          onEditTags={() => { setDialog(null); setRevision(r => r + 1) }}
          onClose={() => { setDialog(null); setRevision(r => r + 1); onSaved?.({}) }} />
      )}
      {dialog === 'delete' && (
        <DeleteDialog sel={{ kind: 'track', artist, album, title: track.title }} paths={[track.path]}
          onDeleted={onDeleted} onPartlyDeleted={onDeleted} onClose={() => setDialog(null)} />
      )}
    </>
  )
  // The track's own art; the phone layout pads the page already
  const artwork = <ArtworkPanel trackPaths={trackPathList} tracks={[track]} version={revision} isMobile={isMobile} flush />
  const bar = (
    <div className="lib-bar">
      <span className="summary" role="status" style={{ color: message?.error ? 'var(--pink)' : undefined }}>{summary}</span>
      {!isMobile && <button className="btn danger" onClick={() => setDialog('delete')}>Delete…</button>}
      <button className="btn" onClick={revert} disabled={!dirty || saving}>Revert</button>
      <button className={`btn primary${isMobile ? '' : ' lg'}`} onClick={save} disabled={!dirty || saving || !fileTags}
        style={isMobile ? undefined : { minHeight: 44, padding: '10px 16px', fontSize: 14 }}>
        {saving ? 'Saving…' : isMobile ? 'Save' : 'Save changes'}
      </button>
    </div>
  )

  if (isMobile) {
    const numbers = primary.filter(k => NUMBER_KEYS.has(k))
    const firstFields = primary.slice(0, primary.findIndex(k => NUMBER_KEYS.has(k)) === -1 ? primary.length : primary.findIndex(k => NUMBER_KEYS.has(k)))
    const restFields = primary.filter(k => !NUMBER_KEYS.has(k) && !firstFields.includes(k))
    return (
      <div className="lib-phone" style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="lib-phone-head">
          <button className="btn ghost" onClick={onOpenAlbum}><BackIcon /> <span>{album}</span></button>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', minWidth: 0 }}>
            <AlbumArt artPath={albumNode?.artPath} name={album} size={56} />
            <div style={{ minWidth: 0 }}>
              <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: 22, lineHeight: 1.1, overflowWrap: 'anywhere' }}>{track.title || 'Untitled'}</h1>
              <span style={{ fontSize: 13, color: 'var(--ink-3)' }}>Track {trackIndex + 1} of {trackCount} · {track.fmt}{track.dur ? ` · ${track.dur}` : ''}</span>
            </div>
          </div>
          {loadingNote}{errorNote}
          {fileTags && (<>
            <div className="lib-fields">{firstFields.map(field)}</div>
            {numbers.length > 0 && <div className="lib-fields numbers">{numbers.map(field)}</div>}
            <div className="lib-fields">{restFields.map(field)}</div>
            {moreToggle}
            {showMore && <div ref={moreRef} className="lib-fields">{more.map(field)}</div>}
            <AddTag shown={[...primary, ...more]} onAdd={addKey} />
          </>)}
          {relPath && <div className="lib-field"><span className="label">File path</span><div className="lib-path">{relPath}</div></div>}
          {artwork}
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn" style={{ flex: 1 }} onClick={() => setDialog('refetch')}>Refetch</button>
            <button className="btn danger" style={{ flex: 1 }} onClick={() => setDialog('delete')}>Delete…</button>
          </div>
          <button className="btn ghost" onClick={() => setDialog('fix')}>Fix issues…</button>
        </div>
        {bar}
        {dialogs}
      </div>
    )
  }

  return (
    <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <section style={{ display: 'flex', gap: 18, alignItems: 'center', padding: '20px 32px', borderBottom: '1.5px solid var(--line)', background: 'var(--bg-1)' }}>
        <AlbumArt artPath={albumNode?.artPath} name={album} size={72} />
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <nav aria-label="Breadcrumb" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
            {artist} / <button type="button" className="text-btn" onClick={onOpenAlbum} style={{ color: 'var(--cyan)', fontSize: 12 }}>{album}</button> / track {trackIndex + 1} of {trackCount}
          </nav>
          <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: 32, lineHeight: 1.05, overflowWrap: 'anywhere' }}>{track.title || 'Untitled'}</h1>
        </div>
        <button className="btn" onClick={() => setDialog('refetch')} title="Look up this track on MusicBrainz and choose the tags to write">Refetch from MusicBrainz</button>
        <MenuButton label="More track actions" items={menu} />
      </section>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '24px 32px', display: 'flex', flexDirection: 'column', gap: 18 }}>
        {loadingNote}{errorNote}
        {fileTags && (<>
          <div className="lib-fields">{primary.map(field)}</div>
          {moreToggle}
          {showMore && <div ref={moreRef} className="lib-fields">{more.map(field)}</div>}
          <AddTag shown={[...primary, ...more]} onAdd={addKey} />
        </>)}
        {relPath && <div className="lib-field"><span className="label">File path</span><div className="lib-path">{relPath}</div></div>}
        {artwork}
      </div>
      {bar}
      {dialogs}
    </div>
  )
}

import React from 'react'
import { getJSON, errorMessage } from '../../lib/api.js'
import { toast } from '../../components/Toast.jsx'
import { treeUrl, writeTags } from './libraryApi.js'
import { plural } from './format.js'
import TagField from './TagField.jsx'
import AlbumArt from './AlbumArt.jsx'
import DeleteDialog from './DeleteDialog.jsx'
import EditReviewDialog from './EditReviewDialog.jsx'
import { planAlbumEdit, planWrites } from './albumTags.js'
import { BackIcon } from './icons.jsx'

const KEYS = ['albumartist', 'artist']

/** An artist: their albums, and the artist tags of all their tracks. */
export default function ArtistView({ artist, artistNode, albums, albumsError, onRetry, tagSettings, isMobile, onBack, onOpenAlbum, onChanged, onDeleted }) {
  const [editing, setEditing] = React.useState(false)
  const [vals, setVals] = React.useState({})
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [deletePaths, setDeletePaths] = React.useState(null)
  const [review, setReview] = React.useState(null)

  React.useEffect(() => { setEditing(false); setError(null); setDeletePaths(null); setReview(null) }, [artist])

  const orig = { albumartist: artist, artist }
  const changed = KEYS.filter(k => (vals[k] ?? '') !== orig[k])
  const artistFiles = () => getJSON(treeUrl.paths(artist))
  const paths = () => artistFiles().then(d => d?.paths ?? [])

  const write = async writes => {
    setBusy(true)
    setError(null)
    try {
      const { failed } = await writeTags(writes)
      if (failed.length) setError(`${failed.length} of ${writes.length} files not written: ${failed[0].error}`)
      else {
        toast(`Saved to ${plural(writes.length, 'file')}`, { tone: 'success' })
        setEditing(false)
        setReview(null)
      }
      const moved = writes.find(w => w.tags.albumartist !== undefined)
      onChanged?.({ albumartist: moved?.tags.albumartist, paths: writes.map(w => w.path) })
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  // As for album edits: filling empty tags writes straight away; replacing a value is reviewed per file first
  const save = async () => {
    setBusy(true)
    setError(null)
    let plan
    try {
      const files = (await artistFiles())?.files ?? []
      plan = planAlbumEdit(files, Object.fromEntries(changed.map(k => [k, (vals[k] ?? '').trim()])))
    } catch (e) { setError(errorMessage(e)); setBusy(false); return }
    setBusy(false)
    if (plan.files.length === 0) { toast('Nothing to change'); setEditing(false); return }
    if (plan.replaces) setReview(plan)
    else write(planWrites(plan, new Set()))
  }
  const startDelete = async () => {
    try { setDeletePaths(await paths()) } catch (e) { setError(errorMessage(e)) }
  }

  return (
    <div className={isMobile ? 'lib-phone' : undefined} style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      {isMobile && (
        <div className="lib-phone-head"><button className="btn ghost" onClick={onBack}><BackIcon /> <span>Library</span></button></div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <section style={{ padding: isMobile ? '18px 16px' : '28px 32px', borderBottom: '1.5px solid var(--line)', background: 'var(--bg-1)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label" style={{ margin: 0 }}>Album artist</span>
          <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: isMobile ? 26 : 44, lineHeight: 1.05, overflowWrap: 'anywhere' }}>{artist}</h1>
          {artistNode && <div style={{ color: 'var(--ink-2)', fontSize: 14 }}>{plural(artistNode.albumCount, 'album')} · {plural(artistNode.trackCount, 'track')}</div>}
          <div style={{ display: 'flex', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => { setVals(orig); setEditing(e => !e) }} aria-pressed={editing}>{editing ? 'Editing artist tags' : 'Edit artist tags'}</button>
            <button className="btn danger" onClick={startDelete}>Delete…</button>
          </div>
        </section>
        <div style={{ padding: isMobile ? 16 : '24px 32px', display: 'flex', flexDirection: 'column', gap: 18 }}>
          {editing && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 720 }}>
              <div className="lib-fields two">
                {KEYS.filter(k => tagSettings[k] !== 'ignored').map(k => (
                  <TagField key={k} tagKey={k} scope="artist" editing value={vals[k] ?? ''} original={orig[k]} onChange={(key, v) => setVals(p => ({ ...p, [key]: v }))} />
                ))}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', paddingTop: 12, borderTop: '1.5px solid var(--line)' }}>
                <span role="status" style={{ flex: '1 1 160px', fontSize: 13, color: error ? 'var(--pink)' : 'var(--ink-2)' }}>
                  {error ?? (artistNode ? `Writes to all ${plural(artistNode.trackCount, 'track')} across ${plural(artistNode.albumCount, 'album')}` : '')}
                </span>
                <button className="btn" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
                <button className="btn primary" onClick={save} disabled={busy || changed.length === 0}>{busy ? 'Saving…' : 'Save'}</button>
              </div>
            </section>
          )}
          {!editing && error && <p role="alert" style={{ color: 'var(--pink)', fontSize: 13 }}>{error}</p>}
          <h2 className="label" style={{ margin: 0 }}>Albums</h2>
          {albumsError && <p role="alert" style={{ color: 'var(--pink)', fontSize: 13 }}>Could not load the albums: {albumsError} <button className="btn sm" onClick={onRetry}>Retry</button></p>}
          {!albums && !albumsError && <p style={{ color: 'var(--ink-3)', fontSize: 13 }}>Loading…</p>}
          <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(${isMobile ? 140 : 170}px, 1fr))`, gap: 18 }}>
            {(albums ?? []).map(al => (
              <button key={al.name} type="button" onClick={() => onOpenAlbum(al.name)}
                style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 0, background: 'none', border: 0, color: 'var(--ink)', textAlign: 'left', cursor: 'pointer', minWidth: 0 }}>
                <AlbumArt artPath={al.artPath} name={al.name} size={isMobile ? 140 : 170} />
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 14, minWidth: 0 }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{al.name}</span>
                  {al.unhealthy && <span className="lib-dot" title="Album has issues" role="img" aria-label="Album has issues" />}
                </span>
                <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>{[al.year, plural(al.trackCount, 'track')].filter(Boolean).join(' · ')}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      {review && (
        <EditReviewDialog plan={review} trackCount={review.files.length} writing={busy} error={error}
          onWrite={optOut => write(planWrites(review, optOut))} onClose={() => { setReview(null); setError(null) }} />
      )}
      {deletePaths && (
        <DeleteDialog sel={{ kind: 'artist', artist }} paths={deletePaths} onDeleted={onDeleted} onPartlyDeleted={() => onChanged?.()} onClose={() => setDeletePaths(null)} />
      )}
    </div>
  )
}

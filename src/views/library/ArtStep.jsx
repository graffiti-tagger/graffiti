import React from 'react'
import { getJSON, sendJSON, errorMessage } from '../../lib/api.js'
import { ArtCard, Lightbox } from './ArtCard.jsx'
import { planArtApply, releaseIdsFrom, archiveSections, sortCandidates, describeImage } from './coverArt.js'

// The cover art step, shared by the art dialog and the Fix dialog: which
// tracks lack art, and the images that can fill it: the art other tracks of
// the album carry, the folder's images, the Cover Art Archive (the release,
// or its release group) and an upload. An image goes into the tracks
// without art; using it on every track replaces other tracks' art only
// after the per-file review.

const FRONT = { key: 'cover_art', label: 'Front cover', pictureType: 3 }
const fileName = p => p.split('/').pop()

const toDataUrl = blob => new Promise((resolve, reject) => {
  const fr = new FileReader()
  fr.onload = () => resolve(fr.result)
  fr.onerror = () => reject(fr.error)
  fr.readAsDataURL(blob)
})

/** The pixel size of an image blob. */
const pixelSize = blob => new Promise(resolve => {
  const url = URL.createObjectURL(blob)
  const img = new Image()
  img.onload = () => { resolve({ width: img.naturalWidth, height: img.naturalHeight }); URL.revokeObjectURL(url) }
  img.onerror = () => { resolve({}); URL.revokeObjectURL(url) }
  img.src = url
})

async function fetchBlob(url) {
  const r = await fetch(url)
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.error ?? `Image not loaded (${r.status})`)
  }
  return r.blob()
}

const Section = ({ title, hint, children }) => (
  <section style={{ marginBottom: 18 }}>
    <div className="label" style={{ marginBottom: 4 }}>{title}</div>
    {hint && <div style={{ fontSize: 11, color: 'var(--ink-4)', marginBottom: 8 }}>{hint}</div>}
    {children}
  </section>
)

const Empty = ({ children }) => (
  <div style={{ color: 'var(--ink-3)', fontSize: 12, padding: 10, border: '1px dashed var(--line)' }}>{children}</div>
)

export default function ArtStep({ trackPaths, targets, onChanged }) {
  const artTargets = targets?.length ? targets : [FRONT]
  const [target, setTarget] = React.useState(artTargets[0])
  const [album, setAlbum] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [settings, setSettings] = React.useState(null)
  const [ids, setIds] = React.useState(null)
  const [archive, setArchive] = React.useState(null)
  const [archiveError, setArchiveError] = React.useState(null)
  const [archiveLoading, setArchiveLoading] = React.useState(false)
  const [chosen, setChosen] = React.useState(null) // { source, key?, label, load: () => Promise<Blob>, sizes? }
  const [preview, setPreview] = React.useState(null) // { url, blob, mimeType, width, height, size }
  const [archiveSize, setArchiveSize] = React.useState(null)
  const [saveToFolder, setSaveToFolder] = React.useState(false)
  const [review, setReview] = React.useState(null) // { plan, ticked: Set }
  const [busy, setBusy] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [done, setDone] = React.useState(null)
  const [lightbox, setLightbox] = React.useState(null)
  const uploadRef = React.useRef(null)
  const replaceRef = React.useRef(null)
  const replacing = React.useRef(null)

  const pictureType = target.pictureType
  const folder = trackPaths[0] ? trackPaths[0].slice(0, trackPaths[0].lastIndexOf('/')) : null

  const loadAlbum = React.useCallback(() => {
    setLoadError(null)
    sendJSON('/api/art/album', 'POST', { trackPaths, pictureType })
      .then(setAlbum)
      .catch(e => setLoadError(errorMessage(e)))
  }, [trackPaths, pictureType])
  React.useEffect(() => { setAlbum(null); loadAlbum() }, [loadAlbum])

  React.useEffect(() => {
    getJSON('/api/settings').then(s => {
      setSettings(s)
      setSaveToFolder(s?.saveArtToFolder === true)
      setArchiveSize(s?.coverArtSize ?? '1200')
    }).catch(() => { setSettings({}); setArchiveSize('1200') })
  }, [])

  // The release IDs the tracks carry now (after any refetch), for the archive
  React.useEffect(() => {
    let live = true
    ;(async () => {
      const found = []
      for (const p of trackPaths) {
        const r = await fetch(`/api/tags?path=${encodeURIComponent(p)}`).catch(() => null)
        if (!r?.ok) continue
        found.push((await r.json()).tags ?? {})
        const got = releaseIdsFrom(found)
        if (got.releaseId && got.releaseGroupId) break
      }
      if (live) setIds(releaseIdsFrom(found))
    })()
    return () => { live = false }
  }, [trackPaths])

  const loadArchive = React.useCallback((group = false) => {
    if (!ids || (!ids.releaseId && !ids.releaseGroupId)) return
    const qs = new URLSearchParams()
    if (ids.releaseId) qs.set('releaseId', ids.releaseId)
    if (ids.releaseGroupId) qs.set('releaseGroupId', ids.releaseGroupId)
    if (group) qs.set('group', '1')
    setArchiveLoading(true)
    setArchiveError(null)
    getJSON(`/api/art/candidates?${qs}`)
      .then(setArchive)
      .catch(e => setArchiveError(errorMessage(e)))
      .finally(() => setArchiveLoading(false))
  }, [ids])
  React.useEffect(() => { loadArchive(false) }, [loadArchive])

  // The chosen image, loaded (again when the archive size changes)
  React.useEffect(() => {
    if (!chosen) { setPreview(null); return }
    let live = true
    let objectUrl = null
    setError(null)
    setPreview(null)
    chosen.load(archiveSize).then(async blob => {
      const dims = await pixelSize(blob)
      if (!live) return
      objectUrl = URL.createObjectURL(blob)
      setPreview({ url: objectUrl, blob, mimeType: blob.type || 'image/jpeg', size: blob.size, ...dims })
    }).catch(e => { if (live) setError(errorMessage(e)) })
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [chosen, archiveSize])

  const choose = c => { setChosen(c); setReview(null); setDone(null) }

  const changed = () => { loadAlbum(); onChanged?.() }

  const saveFolderImage = async (dataUrl, mimeType) => {
    try {
      return await sendJSON('/api/art/file', 'POST', { folder, data: dataUrl, mimeType })
    } catch (e) {
      if (e?.status !== 409) throw e
      if (!window.confirm(`${e.body?.name ?? 'The folder image'} already exists in this folder. Replace it?`)) return null
      return sendJSON('/api/art/file', 'POST', { folder, data: dataUrl, mimeType, replace: true })
    }
  }

  // add: tracks without art (checked again on the server, under each file's
  // lock, so one that gained art meanwhile is skipped); replace: reviewed tracks
  const apply = async ({ add = [], replace = [] }) => {
    if (!preview) return
    setBusy('apply')
    setError(null)
    try {
      const dataUrl = await toDataUrl(preview.blob)
      const embed = (trackPaths, onlyMissing) => trackPaths.length
        ? sendJSON('/api/art/embed', 'POST', { trackPaths, data: dataUrl, mimeType: preview.mimeType, pictureType, onlyMissing })
        : { embedded: [], skipped: [] }
      const results = [await embed(add, true), await embed(replace, false)]
      let saved = null
      if (saveToFolder && (chosen.source === 'archive' || chosen.source === 'upload')) saved = await saveFolderImage(dataUrl, preview.mimeType)
      const n = results.reduce((sum, r) => sum + r.embedded.length, 0)
      const skipped = results.reduce((sum, r) => sum + (r.skipped?.length ?? 0), 0)
      const unreadable = results.flatMap(r => r.unreadable ?? [])
      setDone(`${target.label} embedded in ${n} track${n === 1 ? '' : 's'}` +
        (skipped ? ` · ${skipped} already had one` : '') +
        (saved ? ` · saved as ${saved.name}` : ''))
      if (unreadable.length) setError(`${unreadable.length} track${unreadable.length === 1 ? ' was' : 's were'} left alone: ${unreadable[0].error}`)
      setReview(null)
      changed()
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const useOnAll = () => {
    // Review only when replacing, as for tags
    if (plan.replace.length === 0) apply({ add: plan.add })
    else setReview({ plan, ticked: new Set(plan.replace) })
  }

  const removeEmbedded = async () => {
    if (!window.confirm(`Remove every embedded picture from all ${trackPaths.length} tracks?`)) return
    setBusy('remove')
    setError(null)
    try {
      await sendJSON('/api/art/embed', 'DELETE', { trackPaths })
      changed()
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const deleteFolderImage = async item => {
    if (!window.confirm(`Delete ${item.name}?`)) return
    setBusy(`del-${item.filePath}`)
    setError(null)
    try {
      await sendJSON('/api/art/file', 'DELETE', { filePath: item.filePath })
      if (chosen?.key === item.filePath) choose(null)
      changed()
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const replaceFolderImage = async file => {
    const item = replacing.current
    replacing.current = null
    if (!file || !item) return
    if (!window.confirm(`Replace ${item.name} with ${file.name}?`)) return
    setBusy(`rep-${item.filePath}`)
    setError(null)
    try {
      await sendJSON('/api/art/file', 'POST', { folder, filename: item.name, data: await toDataUrl(file), mimeType: file.type, replace: true })
      changed()
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const addFolderImage = async () => {
    if (!preview) return
    setBusy('folder')
    setError(null)
    try {
      const saved = await saveFolderImage(await toDataUrl(preview.blob), preview.mimeType)
      if (saved) setDone(`Saved as ${saved.name}`)
      changed()
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const onUpload = e => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    choose({ source: 'upload', label: file.name, load: async () => file })
  }

  const sections = archiveSections(archive, ids)
  const missing = album?.tracks.filter(t => !t.has && !t.unreadable) ?? []
  const unreadableTracks = album?.unreadable ?? []
  const cannotHold = new Set((album?.cannotHold ?? []).map(c => c.path))
  const folderName = settings?.folderArtFileName ?? 'cover.jpg'
  const writable = album?.tracks.filter(t => !cannotHold.has(t.path)) ?? []
  const plan = album && chosen ? planArtApply(writable, chosen.source === 'track' ? chosen.key : null, 'all') : null
  const addable = missing.filter(t => !cannotHold.has(t.path)).length

  const archiveCard = (section, img) => (
    <ArtCard key={`${section.releaseId}-${img.imageId}`} url={img.thumbUrl}
      label={img.types.join(', ') || 'Untyped'} sublabel={img.comment || (section.kind === 'release-group' ? 'Release group' : 'This release')}
      selected={chosen?.key === `${section.releaseId}/${img.imageId}`}
      onSelect={() => choose({
        source: 'archive', key: `${section.releaseId}/${img.imageId}`, label: `Cover Art Archive: ${img.types.join(', ') || 'image'}`,
        load: size => fetchBlob(`/api/art/caa?release=${section.releaseId}&image=${img.imageId}&size=${size ?? '1200'}`),
      })} />
  )

  return (
    <div>
      {artTargets.length > 1 && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 14 }}>
          Missing art to add
          <select className="field" value={target.key} onChange={e => { setTarget(artTargets.find(t => t.key === e.target.value)); choose(null) }}>
            {artTargets.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
        </label>
      )}

      {loadError && (
        <div role="alert" style={{ color: 'var(--pink)', fontSize: 12, marginBottom: 12 }}>
          Could not read the album's art: {loadError} <button className="btn sm" onClick={loadAlbum}>Retry</button>
        </div>
      )}
      {!album && !loadError && <div style={{ color: 'var(--ink-3)', fontSize: 12 }}>Reading the tracks…</div>}

      {album && (<>
        <Section title={`${target.label}: tracks`}>
          <div role="status" style={{ fontSize: 13, color: missing.length ? 'var(--yellow)' : 'var(--green)', marginBottom: 6 }}>
            {missing.length === 0
              ? `Every track has a ${target.label.toLowerCase()}.`
              : `${missing.length} of ${album.tracks.length} track${album.tracks.length === 1 ? '' : 's'} without a ${target.label.toLowerCase()}`}
            {album.images.length > 1 && (missing.length ? ` · the others carry ${album.images.length} different images` : ` · they carry ${album.images.length} different images`)}
          </div>
          {missing.length > 0 && missing.length < album.tracks.length && (
            <ul style={{ margin: '0 0 6px', paddingLeft: 18, fontSize: 12, color: 'var(--ink-2)', fontFamily: 'var(--f-mono)' }}>
              {missing.map(t => <li key={t.path}>{fileName(t.path)}</li>)}
            </ul>
          )}
          {unreadableTracks.length > 0 && (
            <div role="note" style={{ fontSize: 12, color: 'var(--pink)', marginTop: 4 }}>
              {unreadableTracks.length} track{unreadableTracks.length === 1 ? "'s pictures" : "s' pictures"} could not be read, so {unreadableTracks.length === 1 ? 'it is' : 'they are'} left alone: {unreadableTracks[0].error}
              {' '}({unreadableTracks.map(u => fileName(u.path)).join(', ')})
            </div>
          )}
          {album.cannotHold.length > 0 && (
            <div role="note" style={{ fontSize: 12, color: 'var(--pink)', marginTop: 4 }}>
              {album.cannotHold.length} track{album.cannotHold.length === 1 ? '' : 's'} can't take a {target.label.toLowerCase()}: {album.cannotHold[0].reason}.
              {' '}({album.cannotHold.map(c => fileName(c.path)).join(', ')})
            </div>
          )}
        </Section>

        <Section title="On the album's tracks" hint={album.images.length ? 'Choose one to copy it to the tracks without art, or to use it on every track.' : null}>
          {album.images.length === 0
            ? <Empty>No track has a {target.label.toLowerCase()} yet.</Empty>
            : <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {album.images.map(img => (
                  <ArtCard key={img.key} url={img.url} label={`On ${img.paths.length} track${img.paths.length === 1 ? '' : 's'}`}
                    sublabel={describeImage(img)} selected={chosen?.key === img.key}
                    onSelect={() => choose({ source: 'track', key: img.key, label: `The image on ${fileName(img.paths[0])}`, load: () => fetchBlob(img.url) })} />
                ))}
              </div>}
          {album.images.length > 0 && (
            <button className="btn ghost sm" onClick={removeEmbedded} disabled={!!busy} style={{ marginTop: 8, color: 'var(--pink)' }}>
              {busy === 'remove' ? 'Removing…' : 'Remove all embedded art…'}
            </button>
          )}
        </Section>

        <Section title="Folder images" hint={<>Image files in <span className="mono">{folder?.split('/').pop()}/</span>. Names like cover, folder or front (or the album's name) mark the album's cover.</>}>
          {album.folderImages.length === 0
            ? <Empty>No image files in the album folder.</Empty>
            : <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {album.folderImages.map(item => (
                  <ArtCard key={item.filePath} url={item.url} label={item.name}
                    sublabel={item.cover ? 'Cover image' : item.mimeType.split('/')[1]?.toUpperCase()}
                    selected={chosen?.key === item.filePath}
                    onSelect={() => choose({ source: 'folder', key: item.filePath, label: item.name, load: () => fetchBlob(item.url) })}
                    actions={[
                      { label: busy === `rep-${item.filePath}` ? 'Replacing…' : 'Replace…', onClick: () => { replacing.current = item; replaceRef.current?.click() }, disabled: !!busy },
                      { label: busy === `del-${item.filePath}` ? 'Deleting…' : 'Delete', color: 'var(--pink)', onClick: () => deleteFolderImage(item), disabled: !!busy },
                    ]} />
                ))}
              </div>}
          <input ref={replaceRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; replaceFolderImage(f) }} />
        </Section>

        <Section title="Cover Art Archive">
          {ids === null && <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Reading the release ID…</div>}
          {archiveLoading && <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>Searching the Cover Art Archive…</div>}
          {archiveError && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>
              {archiveError} <button className="btn sm" onClick={() => loadArchive(false)}>Retry</button>
            </div>
          )}
          {sections.map(section => (
            <div key={section.kind} style={{ marginBottom: 10 }}>
              {section.note && <div role={section.kind === 'release-missing' || section.kind === 'no-ids' ? 'status' : undefined} style={{ fontSize: 12, color: section.kind === 'release-group' ? 'var(--ink-3)' : 'var(--yellow)', marginBottom: 6 }}>{section.note}</div>}
              {section.images.length > 0 && (
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {sortCandidates(section.images, pictureType).map(img => archiveCard(section, img))}
                </div>
              )}
            </div>
          ))}
          {archive?.release && !archive.releaseGroup && ids?.releaseGroupId && (
            <button className="btn ghost sm" onClick={() => loadArchive(true)} disabled={archiveLoading}>Show the release group's art too</button>
          )}
        </Section>

        <Section title="Your own image">
          <input ref={uploadRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={onUpload} />
          <button className="btn" onClick={() => uploadRef.current?.click()} disabled={!!busy}>Upload an image…</button>
        </Section>
      </>)}

      {chosen && (
        <div style={{ position: 'sticky', bottom: 0, marginTop: 8, padding: 12, border: '1.5px solid var(--cyan)', background: 'var(--bg-1)', display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ width: 96, height: 96, background: 'var(--bg-2)', flex: '0 0 auto' }}>
            {preview && <img src={preview.url} alt="" onClick={() => setLightbox(preview)} style={{ width: 96, height: 96, objectFit: 'cover', cursor: 'zoom-in' }} />}
          </div>
          <div style={{ flex: '1 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>{chosen.label}</div>
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
              {preview ? `${describeImage(preview)} · embeds as ${target.label}` : error ? '' : 'Loading…'}
            </div>
            {chosen.source === 'archive' && (
              <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
                Size
                <select className="field" value={archiveSize ?? '1200'} onChange={e => setArchiveSize(e.target.value)}>
                  <option value="1200">1200 px</option>
                  <option value="500">500 px</option>
                  <option value="original">Original</option>
                </select>
              </label>
            )}
            {(chosen.source === 'archive' || chosen.source === 'upload') && (
              <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
                <input type="checkbox" checked={saveToFolder} onChange={e => setSaveToFolder(e.target.checked)} />
                Also save as a folder image ({folderName.replace(/\.[^.]+$/, '')}.{(preview?.mimeType ?? 'image/jpeg').split('/')[1].replace('jpeg', 'jpg')})
              </label>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
              <button className="btn primary" disabled={!preview || !!busy || addable === 0}
                onClick={() => apply({ add: missing.filter(t => !cannotHold.has(t.path)).map(t => t.path) })}>
                {busy === 'apply' && !review ? 'Embedding…' : `Add to ${addable} track${addable === 1 ? '' : 's'} without art`}
              </button>
              <button className="btn" disabled={!preview || !!busy || !plan || (plan.replace.length === 0 && addable === 0)} onClick={useOnAll}
                title="Tracks whose art would be replaced are listed for review first">
                Use on every track{plan?.replace.length ? '…' : ''}
              </button>
              {(chosen.source === 'archive' || chosen.source === 'upload') && (
                <button className="btn ghost" disabled={!preview || !!busy} onClick={addFolderImage}>Save as folder image only</button>
              )}
              <button className="btn ghost" onClick={() => choose(null)} disabled={!!busy}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {review && (
        <div role="dialog" aria-label="Review art to replace" style={{ marginTop: 10, padding: 12, border: '1.5px solid var(--yellow)', background: 'var(--bg-1)' }}>
          <div style={{ fontSize: 13, marginBottom: 8 }}>
            These tracks have another {target.label.toLowerCase()}. Tick the ones to replace{review.plan.add.length ? `; ${review.plan.add.length} track${review.plan.add.length === 1 ? '' : 's'} without art get it too` : ''}.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflow: 'auto' }}>
            {review.plan.replace.map(p => {
              const current = album.images.find(i => i.paths.includes(p))
              return (
                <label key={p} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
                  <input type="checkbox" checked={review.ticked.has(p)} onChange={() => setReview(r => {
                    const ticked = new Set(r.ticked)
                    if (ticked.has(p)) ticked.delete(p); else ticked.add(p)
                    return { ...r, ticked }
                  })} />
                  {current && <img src={current.url} alt="Current" style={{ width: 40, height: 40, objectFit: 'cover' }} />}
                  <span aria-hidden="true">→</span>
                  {preview && <img src={preview.url} alt="New" style={{ width: 40, height: 40, objectFit: 'cover' }} />}
                  <span className="mono" style={{ overflowWrap: 'anywhere' }}>{fileName(p)}</span>
                </label>
              )
            })}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button className="btn primary" disabled={!!busy || (review.ticked.size === 0 && review.plan.add.length === 0)}
              onClick={() => apply({ add: review.plan.add, replace: review.plan.replace.filter(p => review.ticked.has(p)) })}>
              {busy === 'apply' ? 'Embedding…' : `Replace ${review.ticked.size}, add ${review.plan.add.length}`}
            </button>
            <button className="btn ghost" onClick={() => setReview(null)} disabled={!!busy}>Back</button>
          </div>
        </div>
      )}

      {(error || done) && (
        <div role={error ? 'alert' : 'status'} style={{ fontSize: 12, marginTop: 10, color: error ? 'var(--pink)' : 'var(--green)' }}>{error ?? done}</div>
      )}

      {lightbox && <Lightbox url={lightbox.url} label={chosen?.label ?? ''} sublabel={describeImage(lightbox)} actions={[]} onClose={() => setLightbox(null)} />}
    </div>
  )
}

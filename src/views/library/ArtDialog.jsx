import React from 'react'
import { getJSON, sendJSON, errorMessage } from '../../lib/api.js'
import { pressable } from '../../lib/a11y.js'

// The album's cover art: embedded art and image files in its folder; embed,
// remove, upload or fetch from the Cover Art Archive.
const ArtCard = ({ url, label, sublabel, actions, onExpand }) => {
  const [loaded, setLoaded] = React.useState(false)
  const [errored, setErrored] = React.useState(false)
  const [hover, setHover] = React.useState(false)
  return (
    <div style={{ width: 210, border: '1px solid var(--line)', background: 'var(--bg-0)', overflow: 'hidden' }}>
      <div
        style={{ width: '100%', height: 210, background: 'var(--bg-2)', position: 'relative', cursor: onExpand && loaded ? 'zoom-in' : 'default' }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        {...(onExpand && loaded ? { ...pressable(onExpand), 'aria-label': `Enlarge ${label}` } : {})}
      >
        {!errored && (
          <img
            src={url}
            onLoad={() => setLoaded(true)}
            onError={() => setErrored(true)}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: loaded ? 'block' : 'none' }}
            alt=""
          />
        )}
        {!loaded && !errored && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-4)', fontSize: 11 }}>Loading…</div>
        )}
        {errored && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-4)', fontSize: 11 }}>No preview</div>
        )}
        {hover && onExpand && loaded && (
          <div style={{ position: 'absolute', top: 6, right: 6, background: 'oklch(0 0 0 / 0.65)', color: 'white', fontSize: 14, lineHeight: 1, padding: '4px 5px', pointerEvents: 'none' }}>⤢</div>
        )}
      </div>
      <div style={{ padding: '7px 8px' }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</div>
        {sublabel && <div style={{ fontSize: 10, color: 'var(--ink-4)', marginBottom: 4 }}>{sublabel}</div>}
        {actions.map((a, i) => (
          <button
            key={i}
            className="btn ghost"
            onClick={a.onClick}
            disabled={a.disabled}
            style={{ fontSize: 10, padding: '3px 6px', marginTop: 3, width: '100%', color: a.color, borderColor: a.color, opacity: a.disabled ? 0.5 : 1 }}
          >
            {a.label}
          </button>
        ))}
      </div>
    </div>
  )
}

const Lightbox = ({ url, label, sublabel, actions, onClose }) => (
  <div
    className="dialog-backdrop"
    style={{ zIndex: 101, '--backdrop': 'oklch(0 0 0 / 0.92)' }}
    onClick={e => { e.stopPropagation(); onClose() }}
  >
    <div
      onClick={e => e.stopPropagation()}
      className="dialog"
      style={{ maxWidth: 'min(100%, 960px)' }}
    >
      <div className="dialog-bar" style={{ padding: '10px 14px', borderBottom: '1px solid var(--line)', columnGap: 12 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>{label}</span>
        {sublabel && <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>{sublabel}</span>}
        <span style={{ flex: 1 }} />
        <button className="btn ghost" onClick={onClose} style={{ padding: '3px 8px', fontSize: 11 }}>✕ Close</button>
      </div>
      <img
        src={url}
        style={{ display: 'block', maxWidth: '100%', maxHeight: '72dvh', minHeight: 0, objectFit: 'contain', background: 'var(--bg-0)' }}
        alt={label}
      />
      {actions.length > 0 && (
        <div className="dialog-bar wrap" style={{ padding: '10px 14px', borderTop: '1px solid var(--line)', gap: 8 }}>
          {actions.map((a, i) => (
            <button
              key={i}
              className="btn ghost"
              onClick={a.onClick}
              disabled={a.disabled}
              style={{ fontSize: 11, color: a.color, borderColor: a.color, opacity: a.disabled ? 0.5 : 1 }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  </div>
)

const ArtDialog = ({ albumObj, onClose }) => {
  const [arts, setArts] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [op, setOp] = React.useState(null)
  const [uploadPreview, setUploadPreview] = React.useState(null)
  const [uploadFile, setUploadFile] = React.useState(null)
  const [lightbox, setLightbox] = React.useState(null)
  const fileRef = React.useRef(null)

  const firstTrackPath = albumObj?.tracks[0]?.path ?? null
  const folderPath = firstTrackPath ? firstTrackPath.substring(0, firstTrackPath.lastIndexOf('/')) : null
  const trackPaths = React.useMemo(() => albumObj?.tracks.map(t => t.path) ?? [], [albumObj])

  const load = React.useCallback(() => {
    if (!folderPath || !firstTrackPath) return
    setArts(null)
    setLoadError(null)
    getJSON(`/api/art/list?folder=${encodeURIComponent(folderPath)}&sampleTrack=${encodeURIComponent(firstTrackPath)}`)
      .then(data => {
        if (!Array.isArray(data?.embedded) || !Array.isArray(data?.folderFiles)) throw new Error('Unexpected response from /api/art/list')
        setArts(data)
      })
      .catch(e => setLoadError(errorMessage(e)))
  }, [folderPath, firstTrackPath])

  React.useEffect(() => { load() }, [load])

  const removeEmbedded = async () => {
    setLightbox(null)
    setOp('remove-embed')
    setError(null)
    try {
      await sendJSON('/api/art/embed', 'DELETE', { trackPaths })
      load()
    } catch (e) { setError(e.message) }
    finally { setOp(null) }
  }

  const embedFromFile = async (filePath, mimeType) => {
    setLightbox(null)
    setOp(`embed-${filePath}`)
    setError(null)
    try {
      await sendJSON('/api/art/embed', 'POST', { trackPaths, fromFilePath: filePath, mimeType, pictureType: 3 })
      load()
    } catch (e) { setError(e.message) }
    finally { setOp(null) }
  }

  const deleteFile = async (filePath) => {
    setLightbox(null)
    setOp(`del-${filePath}`)
    setError(null)
    try {
      await sendJSON('/api/art/file', 'DELETE', { filePath })
      load()
    } catch (e) { setError(e.message) }
    finally { setOp(null) }
  }

  const fetchOnline = async () => {
    if (!firstTrackPath) return
    setOp('fetch')
    setError(null)
    try {
      const first = v => (Array.isArray(v) ? v[0] : v) || ''
      let releaseId = ''
      let releaseGroupId = ''
      // Use the first track carrying a MusicBrainz ID; the first track alone may lack one
      for (const t of albumObj?.tracks ?? []) {
        if (releaseId && releaseGroupId) break
        const tr = await fetch(`/api/tags?path=${encodeURIComponent(t.path)}`)
        if (!tr.ok) continue
        const { tags } = await tr.json()
        releaseId = releaseId || first(tags?.musicbrainz_releaseid)
        releaseGroupId = releaseGroupId || first(tags?.musicbrainz_releasegroupid)
        if (releaseId || releaseGroupId) break
      }
      if (!releaseId && !releaseGroupId) throw new Error('No MusicBrainz release ID on first track — tag the album first')
      const qs = new URLSearchParams()
      if (releaseId) qs.set('releaseId', releaseId)
      if (releaseGroupId) qs.set('releaseGroupId', releaseGroupId)
      const r = await fetch(`/api/art/fetch?${qs}`)
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error ?? 'No cover art found') }
      const blob = await r.blob()
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader()
        fr.onload = () => resolve(fr.result)
        fr.onerror = () => reject(fr.error)
        fr.readAsDataURL(blob)
      })
      const ext = (blob.type.split('/')[1] || 'jpeg').replace('jpeg', 'jpg')
      setUploadFile(new File([blob], `cover.${ext}`, { type: blob.type }))
      setUploadPreview(dataUrl)
    } catch (e) { setError(e.message) }
    finally { setOp(null) }
  }

  const handleFileSelect = e => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadFile(file)
    const reader = new FileReader()
    reader.onload = ev => setUploadPreview(ev.target.result)
    reader.readAsDataURL(file)
  }

  const uploadAsFolder = async () => {
    if (!uploadFile || !folderPath || !uploadPreview) return
    setOp('upload')
    setError(null)
    try {
      await sendJSON('/api/art/file', 'POST', { folder: folderPath, filename: uploadFile.name, data: uploadPreview, mimeType: uploadFile.type })
      setUploadFile(null); setUploadPreview(null)
      load()
    } catch (e) { setError(e.message) }
    finally { setOp(null) }
  }

  const uploadAsEmbed = async () => {
    if (!uploadFile || !uploadPreview) return
    setOp('upload')
    setError(null)
    try {
      await sendJSON('/api/art/embed', 'POST', { trackPaths, data: uploadPreview, mimeType: uploadFile.type, pictureType: 3 })
      setUploadFile(null); setUploadPreview(null)
      load()
    } catch (e) { setError(e.message) }
    finally { setOp(null) }
  }

  return (
    <div
      className="dialog-backdrop"
      style={{ zIndex: 100 }}
      onClick={onClose}
    >
      <div onClick={e => e.stopPropagation()} className="dialog" style={{ width: 680, maxHeight: '82dvh' }}>
        {/* Header */}
        <div className="dialog-bar" style={{ padding: '14px 20px', borderBottom: '1.5px solid var(--line)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.06em' }}>
            ART MANAGER — {albumObj?.name?.toUpperCase() ?? ''}
          </span>
          <span style={{ fontSize: 11, color: 'var(--ink-3)', whiteSpace: 'nowrap', flexShrink: 0 }}>{trackPaths.length} tracks</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" aria-label="Close" onClick={onClose} style={{ padding: '4px 10px', fontSize: 12 }}>✕</button>
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflow: 'auto', padding: 20 }}>
          {!arts && !loadError && <div style={{ color: 'var(--ink-3)', fontSize: 12 }}>Loading…</div>}
          {loadError && (
            <div role="alert" style={{ color: 'var(--pink)', fontSize: 12, marginBottom: 12 }}>
              Could not load cover art: {loadError}{' '}
              <button className="btn sm" onClick={load}>Retry</button>
            </div>
          )}

          {arts && (<>
            <div className="label" style={{ marginBottom: 10 }}>EMBEDDED ART</div>
            <div style={{ fontSize: 11, color: 'var(--ink-4)', marginBottom: 10 }}>
              Sampled from first track · changes apply to all {trackPaths.length} tracks
            </div>
            {arts.embedded.length === 0
              ? <div style={{ color: 'var(--ink-3)', fontSize: 12, marginBottom: 20, padding: 12, border: '1px dashed var(--line)', textAlign: 'center' }}>No embedded art</div>
              : <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 20 }}>
                  {arts.embedded.map(item => {
                    const embeddedActions = [{
                      label: op === 'remove-embed' ? 'Removing…' : 'Remove from all tracks',
                      color: 'var(--pink)',
                      onClick: removeEmbedded,
                      disabled: !!op,
                    }]
                    return (
                      <ArtCard
                        key={item.index}
                        url={item.url}
                        label={item.pictureTypeLabel}
                        sublabel={`${(item.size / 1024).toFixed(0)} KB · ${item.mimeType.split('/')[1]?.toUpperCase()}`}
                        actions={embeddedActions}
                        onExpand={() => setLightbox({ url: item.url, label: item.pictureTypeLabel, sublabel: `${(item.size / 1024).toFixed(0)} KB · ${item.mimeType}`, actions: embeddedActions })}
                      />
                    )
                  })}
                </div>
            }

            <div className="label" style={{ marginBottom: 10 }}>FOLDER FILES</div>
            <div style={{ fontSize: 11, color: 'var(--ink-4)', marginBottom: 10 }}>
              Image files in <span className="mono">{folderPath?.split('/').pop()}/</span>
            </div>
            {arts.folderFiles.length === 0
              ? <div style={{ color: 'var(--ink-3)', fontSize: 12, marginBottom: 8, padding: 12, border: '1px dashed var(--line)', textAlign: 'center' }}>No image files in album folder</div>
              : <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {arts.folderFiles.map(item => {
                    const fileActions = [
                      {
                        label: op === `embed-${item.filePath}` ? 'Embedding…' : 'Embed in all tracks',
                        color: 'var(--green)',
                        onClick: () => embedFromFile(item.filePath, item.mimeType),
                        disabled: !!op,
                      },
                      {
                        label: op === `del-${item.filePath}` ? 'Deleting…' : 'Delete file',
                        color: 'var(--pink)',
                        onClick: () => deleteFile(item.filePath),
                        disabled: !!op,
                      },
                    ]
                    return (
                      <ArtCard
                        key={item.filePath}
                        url={item.url}
                        label={item.name}
                        sublabel={item.mimeType.split('/')[1]?.toUpperCase()}
                        actions={fileActions}
                        onExpand={() => setLightbox({ url: item.url, label: item.name, sublabel: item.mimeType, actions: fileActions })}
                      />
                    )
                  })}
                </div>
            }
          </>)}

          {/* Upload preview */}
          {uploadPreview && (
            <div style={{ marginTop: 16, padding: 12, border: '1px solid var(--cyan)', background: 'color-mix(in oklch, var(--cyan) 5%, transparent)' }}>
              <div className="label" style={{ marginBottom: 8 }}>SELECTED: {uploadFile?.name}</div>
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                <img src={uploadPreview} style={{ width: 80, height: 80, objectFit: 'cover', border: '1px solid var(--line)' }} alt="" />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <button className="btn primary" onClick={uploadAsEmbed} disabled={!!op} style={{ fontSize: 12 }}>
                    {op === 'upload' ? 'Working…' : 'Embed in all tracks'}
                  </button>
                  <button className="btn ghost" onClick={uploadAsFolder} disabled={!!op} style={{ fontSize: 12 }}>
                    Save as folder file
                  </button>
                  <button className="btn ghost" onClick={() => { setUploadFile(null); setUploadPreview(null) }} style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="dialog-bar wrap" style={{ padding: '10px 20px', borderTop: '1.5px solid var(--line)', background: 'var(--bg-2)' }}>
          {error && <span role="alert" style={{ fontSize: 11, color: 'var(--pink)' }}>{error}</span>}
          <span style={{ flex: 1 }} />
          <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={handleFileSelect} />
          <button className="btn" onClick={fetchOnline} disabled={!!op} title="Download cover art from MusicBrainz / Cover Art Archive">
            {op === 'fetch' ? 'Fetching…' : 'Fetch Online'}
          </button>
          <button className="btn" onClick={() => fileRef.current?.click()} disabled={!!op}>+ Add Image</button>
        </div>
      </div>

      {lightbox && (
        <Lightbox
          url={lightbox.url}
          label={lightbox.label}
          sublabel={lightbox.sublabel}
          actions={lightbox.actions}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  )
}

export default ArtDialog

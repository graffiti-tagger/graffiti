import React from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { getJSON, sendJSON, errorMessage } from '../../lib/api.js'
import { toast } from '../../components/Toast.jsx'
import LibraryReleaseDialog from '../../components/LibraryReleaseDialog.jsx'
import { RELEASE_ID_KEYS } from '../../components/healthFixes.js'
import { ArtCard, Lightbox } from './ArtCard.jsx'
import {
  planArtApply, archiveSections, sortCandidates, describeImage, releaseIdStatus, releaseFixReason,
  embedJobBody, runArtJob, applySummary, searchedReleaseLabel, releaseIdTags, artActions,
} from './coverArt.js'
import { jobClient } from '../../lib/jobClient.js'
import { cancelJob } from '../../components/jobs.js'
import { gatherCandidates, pickBest, artWarnings, candidateDetail, candidateSource } from './artCandidates.js'
import { lookupPlan, caaStatus, itunesStatus, bestMatchState } from './artSearch.js'

// The cover art step, shared by the art dialog and the Fix dialog: which
// tracks lack art, and the images that can fill it: the art other tracks of
// the album carry, the folder's images, the Cover Art Archive (the release,
// its release group, or releases found by artist and album), Apple iTunes
// when it is on in Settings, and an upload. Every online source is searched
// together: when the step opens (the searchArtOnOpen setting) or when the
// user taps Search online. Each source says where it is; the best match
// waits for all of them, then is pre-selected; "Show more options" lists
// every candidate.
// An image goes into the tracks without art; using it on every track
// replaces other tracks' art only after the per-file review. Embedding is one
// server job (the image is sent once); the server writes one file at a time,
// behind a progress overlay that can stop between files.

const FRONT = { key: 'cover_art', label: 'Front cover', pictureType: 3 }
/** Sources whose image is not in the album yet, so it can also be saved as a folder image. */
const NEW_IMAGE = new Set(['archive', 'search', 'itunes', 'upload'])
/** Sizes the online sources are asked for (the archive and iTunes). */
const SIZED = new Set(['archive', 'search', 'itunes'])
const fileName = p => p.split('/').pop()
const first = v => (Array.isArray(v) ? v[0] : v) || ''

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

/** Scrolls a panel into view and moves focus to it when it opens. */
function useReveal(ref, openKey) {
  React.useEffect(() => {
    const el = ref.current
    if (!openKey || !el) return
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView?.({ block: 'nearest', behavior: still ? 'auto' : 'smooth' })
    el.focus?.({ preventScroll: true })
  }, [ref, openKey])
}

const Section = ({ title, hint, children }) => (
  <section style={{ marginBottom: 18 }}>
    <div className="label" style={{ marginBottom: 4 }}>{title}</div>
    {hint && <div style={{ fontSize: 11, color: 'var(--ink-4)', marginBottom: 8 }}>{hint}</div>}
    {children}
  </section>
)

/** Reads one track's tags ({} when it can't be read). */
const readTags = p => fetch(`/api/tags?path=${encodeURIComponent(p)}`)
  .then(r => (r.ok ? r.json() : {})).then(d => d?.tags ?? {}).catch(() => ({}))

/** The artist, album, year and barcode to search by, from the tags read so far. */
const searchWords = (all, albumName) => {
  const named = all.find(t => first(t.album)) ?? {}
  return {
    artist: first(named.albumartist) || first(named.artist),
    barcode: first(all.find(t => first(t.barcode))?.barcode).replace(/\D/g, ''),
    album: first(named.album) || albumName || '',
    year: (first(named.date) || first(named.originaldate) || first(named.year)).slice(0, 4),
  }
}

/** One online source's status line: searching, found, nothing (and what was searched), not searched yet, off, or an error with Retry. */
const SourceStatus = ({ status, testId, onRetry }) => {
  const muted = { fontSize: 12, color: 'var(--ink-3)', marginBottom: 8 }
  if (status.kind === 'error') {
    return (
      <div role="alert" data-testid={testId} style={{ fontSize: 12, color: 'var(--pink)', marginBottom: 8 }}>
        {status.text} <button className="btn sm" onClick={onRetry}>Retry</button>
      </div>
    )
  }
  if (status.kind === 'off') {
    return (
      <div data-testid={testId} style={muted}>
        Turned off in Settings · <Link to="/settings" state={{ section: 'tags' }} style={{ color: 'var(--cyan)' }}>Settings → Tags → Cover art</Link>
      </div>
    )
  }
  return (
    <div role={status.kind === 'searching' ? 'status' : undefined} data-testid={testId}
      style={{ ...muted, color: status.kind === 'found' ? 'var(--green)' : muted.color }}>
      {status.text}
      {status.query && <span style={{ color: 'var(--ink-4)' }}> ({status.query})</span>}
    </div>
  )
}

const Empty = ({ children }) => (
  <div style={{ color: 'var(--ink-3)', fontSize: 12, padding: 10, border: '1px dashed var(--line)' }}>{children}</div>
)

/** Blocks the step while files are written: what, n of N, the file, and Cancel (between files). */
const ProgressOverlay = ({ progress, onCancel }) => {
  const cancelRef = React.useRef(null)
  React.useEffect(() => { cancelRef.current?.focus() }, [])
  const { label, done, total, file, cancelling } = progress
  return createPortal(
    <div className="dialog-backdrop" style={{ zIndex: 300 }} onClick={e => e.stopPropagation()}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="art-progress-label" aria-describedby="art-progress-count"
        style={{ width: 'min(92vw, 440px)', padding: 20, gap: 12 }}>
        <div id="art-progress-label" style={{ fontSize: 14, fontWeight: 600 }}>{label}</div>
        <progress max={total} value={done} aria-label={label} style={{ width: '100%', height: 10, accentColor: 'var(--green)' }} />
        <div id="art-progress-count" aria-live="polite" style={{ fontSize: 12, color: 'var(--ink-2)', fontFamily: 'var(--f-mono)', overflowWrap: 'anywhere' }}>
          {done} of {total}{file ? ` · ${fileName(file)}` : ''}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button ref={cancelRef} className="btn" onClick={onCancel} disabled={cancelling}>
            {cancelling ? 'Stopping after this file…' : 'Cancel'}
          </button>
          <span style={{ fontSize: 11, color: 'var(--ink-4)' }}>Files already done keep their new art.</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export default function ArtStep({ trackPaths, targets, albumName, onChanged, onComplete }) {
  const artTargets = targets?.length ? targets : [FRONT]
  const [target, setTarget] = React.useState(artTargets[0])
  const [finished, setFinished] = React.useState(() => new Set()) // target keys with nothing left
  const [album, setAlbum] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [settings, setSettings] = React.useState(null)
  const [tagsVersion, setTagsVersion] = React.useState(0)
  const [idInfo, setIdInfo] = React.useState(null) // { status, artist, album, year }
  const [archive, setArchive] = React.useState(null)
  const [archiveError, setArchiveError] = React.useState(null)
  const [archiveLoading, setArchiveLoading] = React.useState(false)
  const [search, setSearch] = React.useState(null) // { loading, error, releases, searched }
  const [fixOpen, setFixOpen] = React.useState(false)
  const [chosen, setChosen] = React.useState(null) // { source, key?, label, load: () => Promise<Blob>, release? }
  const [preview, setPreview] = React.useState(null) // { url, blob, mimeType, width, height, size }
  const [archiveSize, setArchiveSize] = React.useState(null)
  const [saveToFolder, setSaveToFolder] = React.useState(false)
  const [setIds, setSetIds] = React.useState(false)
  const [review, setReview] = React.useState(null) // { plan, ticked: Set }
  const [busy, setBusy] = React.useState(null)
  const [progress, setProgress] = React.useState(null) // { label, done, total, file, cancelling }
  const [error, setError] = React.useState(null)
  const [done, setDone] = React.useState(null)
  const [lightbox, setLightbox] = React.useState(null)
  const uploadRef = React.useRef(null)
  const replaceRef = React.useRef(null)
  const replacing = React.useRef(null)
  const cancelled = React.useRef(false)
  const job = React.useRef(null) // the running art job's id, for Cancel
  const panelRef = React.useRef(null)
  const reviewRef = React.useRef(null)
  const [itunes, setItunes] = React.useState(null) // { loading, error, enabled, albums }
  const [showMore, setShowMore] = React.useState(false)
  const userPicked = React.useRef(false) // the user chose (or dismissed) an image: no more pre-selecting

  const pictureType = target.pictureType
  const folder = trackPaths[0] ? trackPaths[0].slice(0, trackPaths[0].lastIndexOf('/')) : null

  const loadAlbum = React.useCallback(() => {
    setLoadError(null)
    return sendJSON('/api/art/album', 'POST', { trackPaths, pictureType })
      .then(a => { setAlbum(a); return a })
      .catch(e => { setLoadError(errorMessage(e)); return null })
  }, [trackPaths, pictureType])
  React.useEffect(() => { setAlbum(null); loadAlbum() }, [loadAlbum])

  React.useEffect(() => {
    getJSON('/api/settings').then(s => {
      setSettings(s)
      setSaveToFolder(s?.saveArtToFolder === true)
      setArchiveSize(s?.coverArtSize ?? '1200')
    }).catch(() => { setSettings({}); setArchiveSize('1200') })
  }, [])

  // Every track's release IDs (do they agree?), and the artist, album and
  // year for the keyword search. The first track is read on its own: without
  // a release ID the keyword searches start while the others are read.
  // Read again after the release is fixed.
  React.useEffect(() => {
    let live = true
    setIdInfo(null)
    ;(async () => {
      const all = [await readTags(trackPaths[0])]
      if (!live) return
      if (trackPaths.length > 1) {
        const t = all[0]
        setIdInfo({ complete: false, firstHasIds: !!(first(t.musicbrainz_releaseid) || first(t.musicbrainz_releasegroupid)), ...searchWords(all, albumName) })
      }
      let next = 1
      await Promise.all(Array.from({ length: Math.min(8, trackPaths.length - 1) }, async () => {
        while (live && next < trackPaths.length) { const i = next++; all[i] = await readTags(trackPaths[i]) }
      }))
      if (!live) return
      setIdInfo({
        complete: true,
        status: releaseIdStatus(all),
        trackReleaseIds: all.map(t => first(t.musicbrainz_releaseid)),
        ...searchWords(all, albumName),
      })
    })()
    return () => { live = false }
  }, [trackPaths, tagsVersion, albumName])

  const ids = idInfo?.complete ? idInfo.status : null
  const itunesOn = settings?.itunesArt === true
  // Search every source when the step opens (the setting), or once asked
  const [requested, setRequested] = React.useState(false)
  const started = !!settings && (settings.searchArtOnOpen !== false || requested)
  const ran = React.useRef({ archive: false, search: false, itunes: false }) // lookups started for these tags

  const runSearch = React.useCallback(({ background = false } = {}) => {
    if (!idInfo || (!idInfo.artist && !idInfo.album)) return
    ran.current.search = true
    setSearch({ loading: true, ...(background ? { background } : {}) })
    sendJSON('/api/art/search', 'POST', {
      artist: idInfo.artist, album: idInfo.album, trackCount: trackPaths.length, ...(idInfo.year ? { year: idInfo.year } : {}),
    })
      .then(r => setSearch({ releases: r.releases, searched: r.searched, retriedAs: r.retriedAs }))
      .catch(e => setSearch({ error: errorMessage(e) }))
  }, [idInfo, trackPaths.length])

  // The release's art (or its group's). group: the release group's too,
  // asked for from Show more options, so the best match stays shown.
  // A release without art goes on to the search by artist and album.
  const loadArchive = React.useCallback((group = false) => {
    if (!ids || (!ids.releaseId && !ids.releaseGroupId)) return
    ran.current.archive = true
    const qs = new URLSearchParams()
    if (ids.releaseId) qs.set('releaseId', ids.releaseId)
    if (ids.releaseGroupId) qs.set('releaseGroupId', ids.releaseGroupId)
    if (group) qs.set('group', '1')
    if (!group) setArchive(null)
    setArchiveLoading(group ? 'more' : true)
    setArchiveError(null)
    getJSON(`/api/art/candidates?${qs}`)
      .then(a => {
        if (!group && !a.release && !ran.current.search) runSearch()
        setArchive(a)
        setArchiveLoading(false)
      })
      .catch(e => { setArchiveError(errorMessage(e)); setArchiveLoading(false) })
  }, [ids, runSearch])

  const fixReason = idInfo ? releaseFixReason(ids, archive) : null

  // Apple iTunes, when it is on in Settings: the album with the release's barcode, and albums by artist and album
  const loadItunes = React.useCallback(() => {
    if (!itunesOn || !idInfo) return
    ran.current.itunes = true
    setItunes({ loading: true })
    sendJSON('/api/art/itunes', 'POST', {
      artist: idInfo.artist, album: idInfo.album, trackCount: trackPaths.length,
      ...(idInfo.year ? { year: idInfo.year } : {}),
      ...(/^\d{8,14}$/.test(idInfo.barcode) ? { barcode: idInfo.barcode } : {}),
      ...(ids?.releaseId ? { releaseId: ids.releaseId } : {}),
    })
      .then(r => setItunes(r))
      .catch(e => setItunes({ error: errorMessage(e) }))
  }, [itunesOn, idInfo, ids, trackPaths.length])

  // Every planned lookup, together, once started
  React.useEffect(() => {
    if (!started) return
    const plan = lookupPlan({ info: idInfo, itunesOn, pictureType })
    if (!plan) return
    if (plan.archive && !ran.current.archive) loadArchive(false)
    if (plan.search && !ran.current.search) runSearch()
    if (plan.itunes && !ran.current.itunes) loadItunes()
  }, [started, idInfo, itunesOn, pictureType, loadArchive, runSearch, loadItunes])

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

  useReveal(panelRef, chosen)
  useReveal(reviewRef, review ? 'open' : null)

  const choose = (c, auto = false) => {
    if (!auto) userPicked.current = true
    setChosen(c); setReview(null); setSetIds(false); if (c && !auto) setDone(null)
  }

  const changed = () => { onChanged?.(); return loadAlbum() }

  const saveFolderImage = async (dataUrl, mimeType) => {
    try {
      return await sendJSON('/api/art/file', 'POST', { folder, data: dataUrl, mimeType })
    } catch (e) {
      if (e?.status !== 409) throw e
      if (!window.confirm(`${e.body?.name ?? 'The folder image'} already exists in this folder. Replace it?`)) return null
      return sendJSON('/api/art/file', 'POST', { folder, data: dataUrl, mimeType, replace: true })
    }
  }

  /** Runs an art job (one request; the server writes file by file) behind the progress overlay. */
  const runJob = async (label, url, body) => {
    cancelled.current = false
    job.current = null
    setProgress({ label, done: 0, total: body.trackPaths.length, file: body.trackPaths[0] ?? null, cancelling: false })
    try {
      return await runArtJob(jobClient.run, url, body, {
        onStart: started => {
          job.current = started.id
          // Cancel pressed while the request was on its way
          if (cancelled.current) cancelJob(started.id).catch(() => {})
        },
        onProgress: (n, total, file) => setProgress(p => p && { ...p, done: n, total, file }),
      })
    } finally { setProgress(null); job.current = null }
  }

  const cancelRun = () => {
    cancelled.current = true
    setProgress(p => p && { ...p, cancelling: true })
    if (job.current) cancelJob(job.current).catch(e => setError(errorMessage(e)))
  }

  // After a write: say what happened, collapse the panel, and close (or go
  // to the next missing art type) when nothing is left to add.
  const finish = async (message, result) => {
    toast(message, { tone: result.failed.length || result.stopped ? 'warn' : 'success', timeout: 6000 })
    choose(null)
    setDone(message)
    const now = await changed()
    if (!now || result.failed.length || result.stopped || result.unreadable.length) return
    const left = now.tracks.filter(t => !t.has && !t.unreadable && !(now.cannotHold ?? []).some(c => c.path === t.path))
    if (left.length) return
    const doneKeys = new Set(finished).add(target.key)
    setFinished(doneKeys)
    const next = artTargets.find(t => !doneKeys.has(t.key))
    if (next) setTarget(next)
    else onComplete?.(message)
  }

  // add: tracks without art (checked again on the server, under each file's
  // lock, so one that gained art meanwhile is skipped); replace: reviewed tracks
  const apply = async ({ add = [], replace = [] }) => {
    if (!preview) return
    setBusy('apply')
    setError(null)
    try {
      // A folder image is read by the server from its path; any other image is sent once
      const fromFilePath = chosen.source === 'folder' ? chosen.key : null
      const dataUrl = fromFilePath ? null : await toDataUrl(preview.blob)
      const result = await runJob(`Embedding the ${target.label.toLowerCase()}`, '/api/art/embed-job', embedJobBody({
        add, replace, data: dataUrl, fromFilePath, mimeType: preview.mimeType, pictureType, source: chosen.provenance,
      }))
      let saved = null
      if (!result.stopped && saveToFolder && NEW_IMAGE.has(chosen.source)) {
        saved = await saveFolderImage(dataUrl, preview.mimeType)
      }
      let idsNote = ''
      if (!result.stopped && setIds && chosen.release) {
        const tags = releaseIdTags(chosen.release)
        await sendJSON('/api/library/musicbrainz/apply-tags', 'POST', { writes: trackPaths.map(path => ({ path, tags })) })
        idsNote = ' · release IDs set'
        setTagsVersion(v => v + 1)
      }
      if (result.unreadable.length) setError(`${result.unreadable.length} track${result.unreadable.length === 1 ? ' was' : 's were'} left alone: ${result.unreadable[0].error}`)
      await finish(applySummary(target.label, result, saved?.name) + idsNote, result)
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const removeEmbedded = async () => {
    if (!window.confirm(`Remove every embedded picture from all ${trackPaths.length} tracks?`)) return
    setBusy('remove')
    setError(null)
    try {
      const result = await runJob('Removing embedded art', '/api/art/remove-job', { trackPaths })
      const n = result.embedded.length
      const message = [result.stopped ? `Stopped after ${result.done} of ${result.total}` : null,
        `Embedded art removed from ${n} track${n === 1 ? '' : 's'}`,
        result.failed.length ? `${result.failed.length} failed: ${result.failed[0].error}` : null].filter(Boolean).join(' · ')
      toast(message, { tone: result.failed.length ? 'warn' : 'success', timeout: 6000 })
      choose(null)
      setDone(message)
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
      if (saved) { toast(`Saved as ${saved.name}`, { tone: 'success' }); choose(null); setDone(`Saved as ${saved.name}`) }
      changed()
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(null) }
  }

  const onUpload = e => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    choose({ source: 'upload', label: file.name, load: async () => file, provenance: { kind: 'upload' } })
  }

  const sections = archiveSections(archive, ids).filter(s => s.kind !== 'no-ids' && s.kind !== 'release-missing')
  const missing = album?.tracks.filter(t => !t.has && !t.unreadable) ?? []
  const unreadableTracks = album?.unreadable ?? []
  const cannotHold = new Set((album?.cannotHold ?? []).map(c => c.path))
  const folderName = settings?.folderArtFileName ?? 'cover.jpg'
  const writable = album?.tracks.filter(t => !cannotHold.has(t.path)) ?? []
  const plan = album && chosen ? planArtApply(writable, chosen.source === 'track' ? chosen.key : null, 'all') : null
  const addPaths = missing.filter(t => !cannotHold.has(t.path)).map(t => t.path)
  const actions = artActions(addPaths.length, plan)
  // Tracks whose release ID setting the found release's IDs would change
  const otherIds = chosen?.release ? (idInfo?.trackReleaseIds ?? []).filter(id => id && id !== chosen.release.id).length : 0

  const useOnAll = () => setReview({ plan, ticked: new Set(plan.replace) })

  const archiveChoice = (releaseId, img, extra = {}) => ({
    source: 'archive', key: `${releaseId}/${img.imageId}`, label: `Cover Art Archive: ${img.types.join(', ') || 'image'}`,
    load: size => fetchBlob(`/api/art/caa?release=${releaseId}&image=${img.imageId}&size=${size ?? '1200'}`),
    provenance: { kind: 'caa', url: `https://coverartarchive.org/release/${releaseId}/${img.imageId}` },
    ...extra,
  })
  const itunesChoice = a => ({
    source: 'itunes', key: `itunes/${a.collectionId}`, label: `Apple iTunes: ${a.title}`,
    load: size => fetchBlob(`/api/art/itunes/image?url=${encodeURIComponent(a.artworkUrl100)}&size=${size ?? '1200'}`),
    provenance: { kind: 'itunes', url: a.artworkUrl100 },
  })
  const choiceFor = c => c.source === 'itunes' ? itunesChoice(c.album)
    : archiveChoice(c.releaseId, c.img, c.match === 'keyword' ? { source: 'search', release: c.release } : {})

  const archiveCard = (releaseId, img, sublabel, extra = {}) => (
    <ArtCard key={`${releaseId}-${img.imageId}`} url={img.thumbUrl}
      label={img.types.join(', ') || 'Untyped'} sublabel={img.comment || sublabel}
      selected={chosen?.key === `${releaseId}/${img.imageId}`}
      onSelect={() => choose(archiveChoice(releaseId, img, extra))} />
  )

  // Every online candidate, and the one to pre-select
  const candidates = gatherCandidates({ archive, ids, search, itunes, pictureType })
  const best = pickBest(candidates, pictureType)
  // Until the settings are read, whether to search is not known yet
  const loadingSettings = { kind: 'searching', text: 'Searching…' }
  const caa = settings ? caaStatus({ started, info: idInfo, archive, archiveLoading, archiveError, search }) : loadingSettings
  const apple = settings ? itunesStatus({ on: itunesOn, started, info: idInfo, itunes, pictureType }) : loadingSettings
  const bestState = bestMatchState({ caa, itunes: apple, hasIds: !!(ids?.releaseId || ids?.releaseGroupId) }, best)
  const showBest = bestState.kind === 'best'
  const expanded = showMore || !showBest
  const openMore = () => {
    setShowMore(true)
    // Other editions: the release group's art and releases found by artist and album
    if (archive?.release && !archive.releaseGroup && ids?.releaseGroupId) loadArchive(true)
    if (!search && idInfo && (idInfo.artist || idInfo.album)) runSearch({ background: true })
  }

  // Each art type (front, back…) gets its own pre-selection
  React.useEffect(() => { userPicked.current = false }, [target.key])
  // Pre-select the best match while the user hasn't chosen: again if a better one turns up
  const bestKey = showBest ? best.key : null
  const wantsArt = missing.length > 0
  React.useEffect(() => {
    if (!bestKey || userPicked.current || !wantsArt || chosen?.key === best.key) return
    choose(choiceFor(best), true)
  }, [bestKey, wantsArt]) // eslint-disable-line react-hooks/exhaustive-deps

  // The chosen image's panel, shown right under the group it was picked from
  const chosenIsBest = !!(chosen && showBest && chosen.key === best.key)
  const panelFor = (...sources) => chosen && (sources.includes('best') ? chosenIsBest : sources.includes(chosen.source) && !chosenIsBest) && (
    <div ref={panelRef} tabIndex={-1} role="region" aria-label={`Use ${chosen.label}`}
      style={{ marginTop: 10, padding: 12, border: '1.5px solid var(--cyan)', background: 'var(--bg-1)', display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start', outline: 'none', scrollMargin: 12 }}>
      <div style={{ width: 96, height: 96, background: 'var(--bg-2)', flex: '0 0 auto' }}>
        {preview && <img src={preview.url} alt="" onClick={() => setLightbox(preview)} style={{ width: 96, height: 96, objectFit: 'cover', cursor: 'zoom-in' }} />}
      </div>
      <div style={{ flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>{chosen.label}</div>
        {chosen.release && <div style={{ fontSize: 12, color: 'var(--yellow)' }}>{searchedReleaseLabel(chosen.release)}</div>}
        <div style={{ fontSize: 12, color: 'var(--ink-3)' }} data-testid="art-preview-size">
          {preview ? `${describeImage(preview)} · embeds as ${target.label}` : error ? '' : 'Loading…'}
        </div>
        {preview && artWarnings(preview, settings?.coverArtSize).map(w => (
          <div key={w} role="note" style={{ fontSize: 12, color: 'var(--yellow)' }}>⚠ {w}</div>
        ))}
        {SIZED.has(chosen.source) && (
          <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
            Size
            <select className="field" value={archiveSize ?? '1200'} onChange={e => setArchiveSize(e.target.value)}>
              <option value="1200">1200 px</option>
              <option value="500">500 px</option>
              <option value="original">Original</option>
            </select>
          </label>
        )}
        {NEW_IMAGE.has(chosen.source) && (
          <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={saveToFolder} onChange={e => setSaveToFolder(e.target.checked)} />
            Also save as a folder image ({folderName.replace(/\.[^.]+$/, '')}.{(preview?.mimeType ?? 'image/jpeg').split('/')[1].replace('jpeg', 'jpg')})
          </label>
        )}
        {chosen.release && (
          <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'flex-start' }}>
            <input type="checkbox" checked={setIds} onChange={e => setSetIds(e.target.checked)} style={{ marginTop: 2 }} />
            <span>
              And set this release's IDs on all {trackPaths.length} tracks (release and release group IDs only)
              {setIds && otherIds > 0 && <span style={{ color: 'var(--yellow)' }}> · replaces the release ID on {otherIds} track{otherIds === 1 ? '' : 's'}</span>}
            </span>
          </label>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          {actions.add > 0 && (
            <button className="btn primary" disabled={!preview || !!busy} onClick={() => apply({ add: addPaths })}>
              Add to {actions.add} track{actions.add === 1 ? '' : 's'} without art
            </button>
          )}
          {actions.every && (
            <button className="btn" disabled={!preview || !!busy || !!review} onClick={useOnAll}
              title="Tracks whose art would be replaced are listed for review first">
              Use on every track…
            </button>
          )}
          {NEW_IMAGE.has(chosen.source) && (
            <button className="btn ghost" disabled={!preview || !!busy} onClick={addFolderImage}>Save as folder image only</button>
          )}
          <button className="btn ghost" onClick={() => choose(null)} disabled={!!busy}>Cancel</button>
        </div>
        {actions.add === 0 && !actions.every && (
          <div role="note" style={{ fontSize: 12, color: 'var(--ink-3)' }}>Every track already carries this image.</div>
        )}
        {error && <div role="alert" style={{ fontSize: 12, color: 'var(--pink)' }}>{error}</div>}
      </div>

      {review && (
        <div ref={reviewRef} tabIndex={-1} role="group" aria-label="Review art to replace"
          style={{ flex: '1 1 100%', padding: 12, border: '1.5px solid var(--yellow)', background: 'var(--bg-0)', outline: 'none', scrollMargin: 12 }}>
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
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            {(review.ticked.size > 0 || review.plan.add.length > 0) && (
              <button className="btn primary" disabled={!!busy}
                onClick={() => apply({ add: review.plan.add, replace: review.plan.replace.filter(p => review.ticked.has(p)) })}>
                {[review.ticked.size ? `Replace ${review.ticked.size}` : null, review.plan.add.length ? `add ${review.plan.add.length}` : null].filter(Boolean).join(', ').replace(/^a/, 'A')}
              </button>
            )}
            <button className="btn ghost" onClick={() => setReview(null)} disabled={!!busy}>Back</button>
          </div>
        </div>
      )}
    </div>
  )

  const releaseFix = fixReason && (
    <div role="status" style={{ fontSize: 12, color: 'var(--yellow)', marginBottom: 8, padding: 10, border: '1px solid var(--yellow)' }}>
      {fixReason.note}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <button className="btn sm" onClick={() => setFixOpen(true)} disabled={!!busy}>Fix the release on MusicBrainz…</button>
        <span style={{ color: 'var(--ink-4)', alignSelf: 'center' }}>Writes the release IDs only, then looks for art again.</span>
      </div>
    </div>
  )

  return (
    <div>
      {artTargets.length > 1 && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 14 }}>
          Missing art to add
          <select className="field" value={target.key} onChange={e => { setTarget(artTargets.find(t => t.key === e.target.value)); choose(null) }}>
            {artTargets.map(t => <option key={t.key} value={t.key}>{t.label}{finished.has(t.key) ? ' (done)' : ''}</option>)}
          </select>
        </label>
      )}

      {done && (
        <div role="status" style={{ fontSize: 13, marginBottom: 12, padding: 10, border: '1.5px solid var(--green)', color: 'var(--green)' }}>{done}</div>
      )}
      {error && !chosen && <div role="alert" style={{ fontSize: 12, marginBottom: 12, color: 'var(--pink)' }}>{error}</div>}

      {loadError && (
        <div role="alert" style={{ color: 'var(--pink)', fontSize: 12, marginBottom: 12 }}>
          Could not read the album's art: {loadError} <button className="btn sm" onClick={loadAlbum}>Retry</button>
        </div>
      )}
      {!album && !loadError && <div style={{ color: 'var(--ink-3)', fontSize: 12 }}>Reading the tracks…</div>}

      {album && (<>
        <Section title={`${target.label}: tracks`}>
          <div style={{ fontSize: 13, color: missing.length ? 'var(--yellow)' : 'var(--green)', marginBottom: 6 }}>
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

        <Section title="Best match">
          {showBest ? (
            <div data-testid="art-best" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <ArtCard url={best.thumbUrl} size={200}
                label={best.source === 'itunes' ? 'Front cover' : best.img.types.join(', ') || 'Untyped'}
                selected={chosenIsBest}
                onSelect={() => choose(choiceFor(best))} />
              <div style={{ flex: '1 1 220px', minWidth: 0, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontWeight: 600, color: best.exact ? 'var(--green)' : 'var(--yellow)' }}>{candidateSource(best)}</div>
                <div style={{ color: 'var(--ink-2)', overflowWrap: 'anywhere' }}>{candidateDetail(best)}</div>
                {!best.exact && <div style={{ color: 'var(--ink-3)' }}>Not an exact match: check it is your edition before using it.</div>}
              </div>
            </div>
          ) : bestState.kind === 'searching' ? (
            <div role="status" data-testid="art-best-status" style={{ fontSize: 12, color: 'var(--ink-3)' }}>Searching…</div>
          ) : bestState.kind === 'idle' ? (
            <div data-testid="art-best-status" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, color: 'var(--ink-3)' }}>
              Not searched yet.
              <button className="btn primary sm" onClick={() => setRequested(true)}>Search online</button>
            </div>
          ) : (
            <div data-testid="art-best-status"><Empty>No online art found: {bestState.reason}. Use the options below.</Empty></div>
          )}
          {panelFor('best')}
          {!expanded && releaseFix}
          {showBest && (
            <button className="btn ghost sm" style={{ marginTop: 8 }} aria-expanded={showMore}
              onClick={() => {
                if (!showMore) return openMore()
                setShowMore(false)
                if (chosen && !chosenIsBest && SIZED.has(chosen.source)) choose(null)
              }}>
              {showMore ? 'Show fewer options' : `Show more options (${candidates.length} online)`}
            </button>
          )}
        </Section>

        <Section title="On the album's tracks" hint={album.images.length ? 'Choose one to copy it to the tracks without art, or to use it on every track.' : null}>
          {album.images.length === 0
            ? <Empty>No track has a {target.label.toLowerCase()} yet.</Empty>
            : <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {album.images.map(img => (
                  <ArtCard key={img.key} url={img.url} label={`On ${img.paths.length} track${img.paths.length === 1 ? '' : 's'}`}
                    sublabel={describeImage(img)} selected={chosen?.key === img.key}
                    onSelect={() => choose({ source: 'track', key: img.key, label: `The image on ${fileName(img.paths[0])}`, load: () => fetchBlob(img.url), provenance: { kind: 'track', url: img.paths[0] } })} />
                ))}
              </div>}
          {panelFor('track')}
          {album.images.length > 0 && (
            <button className="btn ghost sm" onClick={removeEmbedded} disabled={!!busy} style={{ marginTop: 8, color: 'var(--pink)' }}>
              Remove all embedded art…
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
                    onSelect={() => choose({ source: 'folder', key: item.filePath, label: item.name, load: () => fetchBlob(item.url), provenance: { kind: 'file', url: item.filePath } })}
                    actions={[
                      { label: busy === `rep-${item.filePath}` ? 'Replacing…' : 'Replace…', onClick: () => { replacing.current = item; replaceRef.current?.click() }, disabled: !!busy },
                      { label: busy === `del-${item.filePath}` ? 'Deleting…' : 'Delete', color: 'var(--pink)', onClick: () => deleteFolderImage(item), disabled: !!busy },
                    ]} />
                ))}
              </div>}
          {panelFor('folder')}
          <input ref={replaceRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; replaceFolderImage(f) }} />
        </Section>

        {expanded && (<>
        <Section title="Cover Art Archive">
          <SourceStatus status={caa} testId="art-status-caa" onRetry={() => (caa.retry === 'search' ? runSearch() : loadArchive(false))} />
          {releaseFix}
          {sections.map(section => (
            <div key={section.kind} style={{ marginBottom: 10 }}>
              {section.note && <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 6 }}>{section.note}</div>}
              {section.images.length > 0 && (
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {sortCandidates(section.images, pictureType).map(img => archiveCard(section.releaseId, img, section.kind === 'release-group' ? 'Release group' : 'This release'))}
                </div>
              )}
            </div>
          ))}
          {archive?.release && !archive.releaseGroup && ids?.releaseGroupId && (
            <button className="btn ghost sm" onClick={() => loadArchive(true)} disabled={archiveLoading}>Show the release group's art too</button>
          )}
          {panelFor('archive')}

          <div style={{ marginTop: 12 }}>
            {search?.releases?.length > 0 && (
              <div>
                <div className="label" style={{ margin: '4px 0' }}>Found by artist and album</div>
                {search.retriedAs && <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 6 }}>Nothing found with the edition words, so searched again for “{search.retriedAs}”.</div>}
                {search.releases.map(r => (
                  <div key={r.id} style={{ marginBottom: 10 }}>
                    <div style={{ fontSize: 12, color: 'var(--yellow)', marginBottom: 6 }}>{searchedReleaseLabel(r)}{r.totalTracks ? ` ${r.totalTracks} tracks.` : ''}</div>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      {sortCandidates(r.images, pictureType).map(img => archiveCard(r.imageReleaseId ?? r.id, img, r.title, { source: 'search', release: r }))}
                    </div>
                    {chosen?.release?.id === r.id && panelFor('search')}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Section>

        <Section title="Apple iTunes" hint={itunesOn && itunes?.country ? `The ${itunes.country} store. Found by barcode is the release itself; found by artist and album needs checking.` : null}>
          <SourceStatus status={apple} testId="art-status-itunes" onRetry={loadItunes} />
          {itunesOn && pictureType === 3 && itunes?.albums?.length > 0 && (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {itunes.albums.map(a => (
                <ArtCard key={a.collectionId} url={a.thumbUrl}
                  label={a.exact ? 'Matched by barcode' : a.title}
                  sublabel={candidateDetail({ source: 'itunes', album: a })}
                  selected={chosen?.key === `itunes/${a.collectionId}`}
                  onSelect={() => choose(itunesChoice(a))} />
              ))}
            </div>
          )}
          {panelFor('itunes')}
        </Section>
        </>)}

        <Section title="Your own image">
          <input ref={uploadRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={onUpload} />
          <button className="btn" onClick={() => uploadRef.current?.click()} disabled={!!busy}>Upload an image…</button>
          {panelFor('upload')}
        </Section>
      </>)}

      {progress && <ProgressOverlay progress={progress} onCancel={cancelRun} />}

      {fixOpen && (
        <LibraryReleaseDialog paths={trackPaths} artist={idInfo?.artist ?? ''} album={idInfo?.album ?? albumName ?? ''}
          onlyKeys={RELEASE_ID_KEYS} addArt={false}
          title="MUSICBRAINZ — FIX THE RELEASE FOR COVER ART"
          note={`${fixReason?.note ?? ''} Only the release IDs are written.`.trim()}
          onClose={() => setFixOpen(false)}
          onApplied={writes => {
            const n = (writes ?? []).filter(w => Object.keys(w.tags ?? {}).length).length
            setDone(n ? `Release IDs written to ${n} track${n === 1 ? '' : 's'}. Looking for art again.` : 'No release IDs changed. Looking for art again.')
            ran.current = { archive: false, search: false, itunes: false }
            setArchive(null)
            setSearch(null)
            setItunes(null)
            setTagsVersion(v => v + 1)
            onChanged?.()
          }} />
      )}

      {lightbox && <Lightbox url={lightbox.url} label={chosen?.label ?? ''} sublabel={describeImage(lightbox)} actions={[]} onClose={() => setLightbox(null)} />}
    </div>
  )
}

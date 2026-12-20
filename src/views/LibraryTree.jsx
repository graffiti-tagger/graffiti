import React from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { TopNav, StatusBar } from '../components/shell.jsx'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import { useTagSchemaVersion } from '../data/tags.js'
import { useId3GenresVersion } from '../data/id3genres.js'
import { cancelledText } from '../components/jobs.js'
import { jobClient } from '../lib/jobClient.js'
import { JobBar } from '../components/JobProgress.jsx'
import { findSelectedTrack } from '../components/libraryTracks.js'
import { getJSON } from '../lib/api.js'
import { toast } from '../components/Toast.jsx'
import { treeKeyAction } from '../lib/a11y.js'
import { useLibraryTree, useTreeSearch } from './library/useLibraryTree.js'
import { trackAlbums } from './library/libraryApi.js'
import { followAlbum, followArtist, splitNote } from './library/albumIdentity.js'
import { albumKey, treeRows, isSelectedRow, selectionFromParams, selectionToParams } from './library/treeRows.js'
import { plural } from './library/format.js'
import AlbumView from './library/AlbumView.jsx'
import TrackEditor from './library/TrackEditor.jsx'
import ArtistView from './library/ArtistView.jsx'
import AlbumArt from './library/AlbumArt.jsx'
import { ChevronIcon, SearchIcon } from './library/icons.jsx'
import './library/library.css'

const MIN_PANEL = 220
const MAX_PANEL = 600
const SESSION_KEY = 'gt-library-state'
const LS_PANEL_KEY = 'gt-library-panel-width'
// The open album's files, so it can be found again once renamed elsewhere (the Grid)
const PATHS_KEY = 'gt-library-album-paths'

function savedAlbumPaths() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(PATHS_KEY) ?? 'null')
    return typeof saved?.key === 'string' && Array.isArray(saved.paths) ? saved : null
  } catch { return null }
}

// The artist an album lands under once its album artist is set: the first
// of several split on ";" (as the tree splits them)
const firstArtist = albumartist => albumartist.split(/;(?! )/).map(s => s.trim()).find(Boolean)

const LibraryTree = ({ onAddMusic }) => {
  const location = useLocation()
  const navigate = useNavigate()
  const isMobile = useIsMobile()
  useTagSchemaVersion()
  useId3GenresVersion()

  const lib = useLibraryTree()
  const [query, setQuery] = React.useState('')
  const search = useTreeSearch(query, lib.artists)
  const [open, setOpen] = React.useState({})
  const [searchOpen, setSearchOpen] = React.useState({})
  const [sel, setSel] = React.useState(null)
  const [focusKey, setFocusKey] = React.useState(null)
  const treeRef = React.useRef(null)
  const [panelWidth, setPanelWidth] = React.useState(() => {
    const saved = parseInt(localStorage.getItem(LS_PANEL_KEY) ?? '')
    return isNaN(saved) ? 310 : Math.max(MIN_PANEL, Math.min(MAX_PANEL, saved))
  })
  const [settings, setSettings] = React.useState({ libraryPath: '', tagSettings: {} })
  const [scanning, setScanning] = React.useState(false)
  const [scanResult, setScanResult] = React.useState(null)
  const [wantFirstAlbum, setWantFirstAlbum] = React.useState(null)

  React.useEffect(() => { localStorage.setItem(LS_PANEL_KEY, String(panelWidth)) }, [panelWidth])

  React.useEffect(() => {
    getJSON('/api/settings')
      .then(cfg => setSettings({ libraryPath: cfg?.libraryPath ?? '', tagSettings: cfg?.tagSettings ?? {} }))
      .catch(() => {})
  }, [])

  // Search opens what its matches are under; clearing it restores the tree as it was
  const result = search.result
  React.useEffect(() => {
    if (!result) { setSearchOpen({}); return }
    setSearchOpen(Object.fromEntries([
      ...result.openArtists.map(a => [a, true]),
      ...result.openAlbums.map(([a, al]) => [albumKey(a, al), true]),
    ]))
  }, [result])

  const openMap = result ? searchOpen : open
  const isOpen = (key, kind) => (isMobile && kind === 'album') ? false : !!openMap[key]
  const toggle = key => (result ? setSearchOpen : setOpen)(o => ({ ...o, [key]: !o[key] }))

  // Select something and open the tree down to it
  const select = React.useCallback(next => {
    setSel(next)
    if (!next) return
    const keys = { [next.artist]: true }
    if (next.album != null) keys[albumKey(next.artist, next.album)] = true
    setOpen(o => ({ ...o, ...keys }))
    if (result) setSearchOpen(o => ({ ...o, ...keys }))
  }, [result])

  // The selection follows the URL (links, back/forward); without one, the
  // last selection this session, else (desktop) the first album
  const applied = React.useRef(null)
  const restored = React.useRef(false)
  React.useEffect(() => {
    if (!lib.artists || location.search === applied.current) return
    applied.current = location.search
    const fromUrl = selectionFromParams(location.search)
    if (fromUrl) {
      // Links from Health name the album artist as the files have it ("Bach;Handel")
      const known = name => lib.artists.artists.some(a => a.artist === name)
      if (!known(fromUrl.artist) && known(firstArtist(fromUrl.artist) ?? '')) fromUrl.artist = firstArtist(fromUrl.artist)
      select(fromUrl)
      restored.current = true
      return
    }
    if (restored.current) { setSel(null); return }
    restored.current = true
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null')
      if (saved?.sel?.artist && lib.artists.artists.some(a => a.artist === saved.sel.artist)) {
        setOpen(Object.fromEntries((saved.openKeys ?? []).map(k => [k, true])))
        select(saved.sel)
        return
      }
    } catch { /* malformed session data */ }
    const first = lib.artists.artists[0]
    if (first && !isMobile) { setOpen({ [first.artist]: true }); setWantFirstAlbum(first.artist) }
  }, [lib.artists, location.search, select, isMobile])

  React.useEffect(() => {
    const albums = wantFirstAlbum && lib.albums[wantFirstAlbum]
    if (!albums) return
    setWantFirstAlbum(null)
    if (albums[0]) select({ kind: 'album', artist: wantFirstAlbum, album: albums[0].name })
  }, [wantFirstAlbum, lib.albums, select])

  // Mirror the selection into the URL (so a reload keeps it) and the session
  React.useEffect(() => {
    if (!restored.current) return
    const next = selectionToParams(sel)
    if (next !== location.search) {
      applied.current = next
      navigate({ pathname: '/tree', search: next }, { replace: true })
    }
    if (sel) {
      const openKeys = Object.entries(open).filter(([, v]) => v).map(([k]) => k)
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ sel, openKeys }))
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, open])

  // Load what is open or selected
  const { ensureAlbums, ensureTracks } = lib
  React.useEffect(() => {
    const embedded = new Set((result?.artists ?? []).flatMap(a => a.albums.filter(al => al.tracks).map(al => albumKey(a.artist, al.name))))
    for (const [key, isOn] of Object.entries(openMap)) {
      if (!isOn) continue
      const nl = key.indexOf('\n')
      if (nl === -1) ensureAlbums(key)
      else if (!isMobile && !embedded.has(key)) ensureTracks(key.slice(0, nl), key.slice(nl + 1))
    }
    if (sel) {
      ensureAlbums(sel.artist)
      if (sel.album != null) ensureTracks(sel.artist, sel.album)
    }
  }, [openMap, result, sel, isMobile, ensureAlbums, ensureTracks, lib.albums, lib.tracks])

  // After following a renamed album, its files are shown until they load under the new name
  const carry = React.useRef(null)
  const selKey = sel?.album != null ? albumKey(sel.artist, sel.album) : null
  const loadedTracks = selKey != null ? lib.tracks[selKey] : undefined
  const selTracks = loadedTracks ?? (selKey != null && carry.current?.key === selKey ? carry.current.tracks : undefined)
  React.useEffect(() => { if (loadedTracks) carry.current = null }, [loadedTracks])

  // The open album's files: where to look for it once it is renamed
  const known = React.useRef(undefined)
  if (known.current === undefined) known.current = savedAlbumPaths()
  React.useEffect(() => {
    if (selKey == null || !selTracks?.length) return
    known.current = { key: selKey, paths: selTracks.map(t => t.path) }
    try { sessionStorage.setItem(PATHS_KEY, JSON.stringify(known.current)) } catch { /* storage full or off */ }
  }, [selKey, selTracks])

  const selRef = React.useRef(sel)
  selRef.current = sel
  // Links from before selections carried the path name the track by number
  React.useEffect(() => {
    if (sel?.kind !== 'track' || sel.path || !selTracks) return
    const t = findSelectedTrack(selTracks, sel)
    setSel(t ? { ...sel, path: t.path } : { kind: 'album', artist: sel.artist, album: sel.album })
  }, [sel, selTracks])

  React.useEffect(() => {
    const handler = () => changed()
    window.addEventListener('gt:library-refresh', handler)
    return () => window.removeEventListener('gt:library-refresh', handler)
  })

  // What to reload after a change: the open artists and albums, and the selection
  function keep(next = sel) {
    const on = Object.entries(open).filter(([, v]) => v).map(([k]) => k)
    const artists = on.filter(k => !k.includes('\n'))
    const albums = on.filter(k => k.includes('\n')).map(k => [k.slice(0, k.indexOf('\n')), k.slice(k.indexOf('\n') + 1)])
    if (next) {
      artists.push(next.artist)
      if (next.album != null) albums.push([next.artist, next.album])
    }
    return { artists: [...new Set(artists)], albums }
  }

  // Where the selection is after an edit, from the edit itself (when the
  // index can't be asked): a new album artist or album moves it
  const fromEdit = (from, moved) => {
    if (from.kind !== 'artist' && (moved?.album || moved?.albumartist)) {
      return { ...from, artist: (moved.albumartist && firstArtist(moved.albumartist)) || from.artist, album: moved.album || from.album }
    }
    if (from.kind === 'artist' && moved?.albumartist) return { kind: 'artist', artist: firstArtist(moved.albumartist) || from.artist }
    return from
  }

  // After a write: an edit can rename the album or change its album artist,
  // so ask the index where the selection's files are now and go there
  // (replacing the URL). An album split by the edit opens where most of its
  // tracks went. `renamed` says so when the rename was made elsewhere.
  const follow = async (from, paths, moved, { renamed = false } = {}) => {
    let next = from
    let note = null
    try {
      const tracks = paths.length ? await trackAlbums(paths) : []
      if (from.kind === 'artist') {
        const to = followArtist(from.artist, tracks)
        next = to ? (to.moved ? { kind: 'artist', artist: to.artist } : from) : fromEdit(from, moved)
      } else {
        const to = followAlbum(from, tracks)
        if (to?.moved) {
          next = from.kind === 'track'
            ? { ...from, artist: to.artist, album: to.album, followed: true }
            : { kind: 'album', artist: to.artist, album: to.album, followed: true }
          if (renamed) note = `This album is now "${to.album}" by ${to.artist}`
        } else if (!to) next = fromEdit(from, moved)
        note = (to && splitNote(to)) || note
      }
    } catch {
      next = fromEdit(from, moved)
    }
    // The user went elsewhere meanwhile: leave them there
    if (selRef.current !== from) { lib.refresh(keep(selRef.current)); return }
    if (next !== from) {
      if (next.album != null && selTracks?.length) carry.current = { key: albumKey(next.artist, next.album), tracks: selTracks }
      select(next)
    }
    if (note) toast(note, { timeout: 10000 })
    lib.refresh(keep(next))
  }

  const changed = moved => {
    if (!sel) { lib.refresh(keep()); return }
    const paths = sel.kind === 'track' ? [sel.path].filter(Boolean)
      : sel.kind === 'album' ? (selTracks ?? []).map(t => t.path)
        : moved?.paths ?? []
    follow(sel, paths, moved)
  }

  // The open album is gone (renamed in the Grid or another tab): look for
  // its files before saying it is no longer in the library
  const [recovering, setRecovering] = React.useState(null)
  const tried = React.useRef(null)
  React.useEffect(() => {
    if (selKey == null || !Array.isArray(selTracks) || selTracks.length > 0) return
    if (known.current?.key !== selKey || tried.current === selKey) return
    tried.current = selKey
    setRecovering(selKey)
    follow(sel, known.current.paths, null, { renamed: true }).finally(() => setRecovering(null))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, selTracks])
  const deleted = () => { setSel(null); lib.refresh(keep(null)) }

  // A scan job: n of N here, and in the top bar if the page is left
  const scan = async () => {
    setScanning({ status: 'running', done: 0, total: 0, unit: 'files' })
    setScanResult(null)
    try {
      setScanResult(await jobClient.run('/api/library/scan', undefined, { onStart: setScanning, onUpdate: setScanning }))
    } catch (e) {
      // Cancelled: folders done so far are updated
      setScanResult(e.cancelled ? { cancelled: cancelledText(e.job) } : { error: e.message })
    } finally {
      setScanning(false)
      lib.refresh(keep())
    }
  }

  const onDividerMouseDown = e => {
    e.preventDefault()
    const onMove = ev => setPanelWidth(Math.min(MAX_PANEL, Math.max(MIN_PANEL, ev.clientX)))
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const shownArtists = result ? result.artists : lib.artists?.artists
  const rows = treeRows(shownArtists, {
    isOpen,
    albumsOf: a => a.albums ?? lib.albums[a.artist],
    tracksOf: (artist, al) => al.tracks ?? lib.tracks[albumKey(artist, al.name)],
  })
  const selectedRow = rows.find(r => isSelectedRow(r, sel))
  const tabStopKey = (rows.some(r => r.key === focusKey) && focusKey) || selectedRow?.key || rows[0]?.key

  const activate = r => {
    setFocusKey(r.key)
    if (r.kind === 'artist') {
      if (isMobile) { toggle(r.key); return }
      select({ kind: 'artist', artist: r.artist })
    } else if (r.kind === 'album') {
      select({ kind: 'album', artist: r.artist, album: r.album })
    } else {
      select({ kind: 'track', artist: r.artist, album: r.album, path: r.path })
    }
  }

  const totals = lib.artists
    ? `${plural(lib.artists.artists.length, 'artist')} · ${plural(lib.artists.albums, 'album')} · ${plural(lib.artists.tracks, 'track')}`
    : ''
  const scanText = scanResult && (scanResult.cancelled
    ? `Scan ${scanResult.cancelled.charAt(0).toLowerCase()}${scanResult.cancelled.slice(1)}`
    : scanResult.error
      ? `Scan error: ${scanResult.error}`
      : `Scan complete — ${scanResult.added} added, ${scanResult.updated} updated, ${scanResult.skipped} unchanged in ${(scanResult.durationMs / 1000).toFixed(1)}s`)

  const searchBox = (
    <label style={{ position: 'relative', display: 'block' }}>
      <span style={{ position: 'absolute', left: isMobile ? 12 : 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)', display: 'flex' }}><SearchIcon size={isMobile ? 18 : 16} /></span>
      <input
        className="field"
        type="search"
        placeholder="Search everything"
        aria-label="Search the library"
        value={query}
        onChange={e => setQuery(e.target.value)}
        style={{ paddingLeft: isMobile ? 38 : 34, minHeight: isMobile ? 44 : 36, fontSize: isMobile ? 16 : 14 }}
      />
    </label>
  )
  const searchStatus = query.trim() && (
    <div role="status" style={{ fontSize: 12, color: search.error ? 'var(--pink)' : 'var(--ink-3)' }}>
      {search.error ? `Search failed: ${search.error}`
        : !result ? 'Searching…'
          : result.matches === 0 ? 'No matches.'
            : result.capped ? `Showing the first ${result.artists.length ? 200 : 0} of ${result.matches} matches. Type more to narrow it down.`
              : plural(result.matches, 'match').replace('matchs', 'matches')}
    </div>
  )

  const renderRow = (r, i) => {
    const active = isSelectedRow(r, sel)
    const onKeyDown = e => {
      const keyRows = rows.map(x => ({ depth: x.depth, expandable: x.kind !== 'track' && !(isMobile && x.kind === 'album'), expanded: x.expanded }))
      const action = treeKeyAction(e.key, keyRows, i)
      if (!action) return
      e.preventDefault()
      if (action.type === 'open') activate(r)
      else if (action.type === 'expand' || action.type === 'collapse') toggle(r.key)
      else if (action.type === 'focus') {
        setFocusKey(rows[action.index].key)
        treeRef.current?.querySelector(`[data-tree-index="${action.index}"]`)?.focus()
      }
    }
    const expandable = r.kind === 'artist' || (r.kind === 'album' && !isMobile)
    const chevron = expandable && (
      <span className="chev" aria-hidden="true" onClick={e => { e.stopPropagation(); setFocusKey(r.key); toggle(r.key) }}>
        <ChevronIcon open={r.expanded} size={isMobile ? 16 : 14} />
      </span>
    )
    const common = {
      key: r.key,
      role: 'treeitem',
      'data-tree-index': i,
      tabIndex: r.key === tabStopKey ? 0 : -1,
      'aria-level': r.depth + 1,
      'aria-expanded': expandable ? r.expanded : undefined,
      'aria-selected': active,
      onClick: () => activate(r),
      onKeyDown,
      onFocus: () => setFocusKey(r.key),
    }
    if (r.kind === 'artist') return (
      <div {...common} className="lib-row" style={{ fontWeight: 700 }}>
        {chevron}
        <span className="name">{r.artist}</span>
        <span className="count" style={isMobile ? { fontFamily: 'var(--f-ui)', fontWeight: 400, fontSize: 12 } : undefined}>
          {isMobile ? `${plural(r.albumCount, 'album')} · ${plural(r.trackCount, 'track')}` : `${r.albumCount} · ${r.trackCount}`}
        </span>
      </div>
    )
    if (r.kind === 'album') {
      if (isMobile) return (
        <div {...common} className="lib-row album">
          <AlbumArt artPath={r.artPath} name={r.album} size={48} />
          <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span className="name" style={{ fontWeight: 600 }}>{r.album}</span>
            <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>{[r.year, plural(r.trackCount, 'track')].filter(Boolean).join(' · ')}</span>
          </span>
          {r.unhealthy && <span className="lib-dot" title="Album has issues" role="img" aria-label="Album has issues" />}
          <span className="chev"><ChevronIcon open={false} size={18} /></span>
        </div>
      )
      return (
        <div {...common} className="lib-row" style={{ paddingLeft: 30, fontWeight: 600 }}>
          {chevron}
          <span className="name">{r.album}</span>
          {r.unhealthy && <span className="lib-dot" title="Album has issues" role="img" aria-label="Album has issues" />}
          {r.year && <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{r.year}</span>}
        </div>
      )
    }
    return (
      <div {...common} className="lib-row" style={{ paddingLeft: 52, color: 'var(--ink-2)' }}>
        <span className="count">{r.label}</span>
        <span className="name">{r.title || 'Untitled'}</span>
        <span className="count">{r.dur}</span>
      </div>
    )
  }

  const treeBody = (
    <div ref={treeRef} role="tree" aria-label="Library" style={{ flex: 1, overflow: 'auto', padding: isMobile ? 0 : '6px 0', minHeight: 0, borderTop: isMobile ? '1.5px solid var(--line)' : undefined }}>
      {lib.loading && !lib.artists && <div style={{ padding: 16, color: 'var(--ink-3)', fontSize: 12 }}>Loading…</div>}
      {lib.error && (
        <div role="alert" style={{ padding: 16, color: 'var(--pink)', fontSize: 12 }}>
          Could not load the library: {lib.error}
          <div style={{ marginTop: 8 }}><button className="btn sm" onClick={lib.reloadArtists}>Retry</button></div>
        </div>
      )}
      {lib.artists && lib.artists.artists.length === 0 && (
        <div style={{ padding: 16, color: 'var(--ink-3)', fontSize: 12 }}>
          No tracks yet. <button className="btn sm" onClick={scan} disabled={scanning}>{scanning ? 'Scanning…' : 'Scan library folder'}</button>
        </div>
      )}
      {rows.map(renderRow)}
    </div>
  )

  const sidebarHead = (
    <div style={{ padding: isMobile ? '14px 16px 10px' : 14, display: 'flex', flexDirection: 'column', gap: 10, borderBottom: isMobile ? undefined : '1.5px solid var(--line)' }}>
      {isMobile && <h1 style={{ margin: 0, fontFamily: 'var(--f-display)', fontWeight: 400, fontSize: 26 }}>Library</h1>}
      {searchBox}
      {searchStatus}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-3)' }}>
        <span>{totals}</span>
        <button type="button" className="btn sm" onClick={scan} disabled={scanning} title="Index new and changed files in the library folder">{scanning ? 'Scanning…' : 'Scan'}</button>
      </div>
      {(scanning || scanText) && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: scanResult?.error ? 'var(--pink)' : 'var(--ink-3)' }}>
          {scanning ? <span style={{ flex: 1, minWidth: 0 }}><JobBar job={scanning} label="Scanning the library folder" /></span> : <span style={{ flex: 1 }}>{scanText}</span>}
        </div>
      )}
    </div>
  )

  // The selection's data
  const albumNode = sel?.album != null ? lib.albums[sel.artist]?.find(a => a.name === sel.album) : undefined
  const selTrackIndex = sel?.kind === 'track' && selTracks ? selTracks.findIndex(t => t.path === sel.path) : -1
  const back = () => select(null)
  let detail = null
  if (sel?.kind === 'artist') {
    detail = (
      <ArtistView artist={sel.artist} artistNode={lib.artists?.artists.find(a => a.artist === sel.artist)}
        albums={lib.albums[sel.artist]} albumsError={lib.albumsError(sel.artist)} onRetry={() => lib.refresh(keep())}
        tagSettings={settings.tagSettings} isMobile={isMobile} onBack={back}
        onOpenAlbum={name => select({ kind: 'album', artist: sel.artist, album: name })}
        onChanged={changed} onDeleted={deleted} />
    )
  } else if (sel?.kind === 'album' || (sel?.kind === 'track' && selTrackIndex === -1 && Array.isArray(selTracks) && sel.path)) {
    detail = (
      <AlbumView artist={sel.artist} album={sel.album} albumNode={albumNode} tracks={recovering === selKey ? undefined : selTracks} followed={!!sel.followed}
        tracksError={lib.tracksError(sel.artist, sel.album)} onRetry={() => lib.refresh(keep())}
        libraryPath={settings.libraryPath} tagSettings={settings.tagSettings} isMobile={isMobile} onBack={back}
        onOpenTrack={t => select({ kind: 'track', artist: sel.artist, album: sel.album, path: t.path })}
        onChanged={changed} onDeleted={deleted} />
    )
  } else if (sel?.kind === 'track' && selTrackIndex !== -1) {
    detail = (
      <TrackEditor artist={sel.artist} album={sel.album} track={selTracks[selTrackIndex]} albumPaths={selTracks.map(t => t.path)} albumNode={albumNode}
        trackIndex={selTrackIndex} trackCount={selTracks.length}
        libraryPath={settings.libraryPath} tagSettings={settings.tagSettings} isMobile={isMobile}
        onOpenAlbum={() => select({ kind: 'album', artist: sel.artist, album: sel.album })}
        onSaved={tags => changed(tags)} onDeleted={() => { select({ kind: 'album', artist: sel.artist, album: sel.album }); lib.refresh(keep({ kind: 'album', artist: sel.artist, album: sel.album })) }} />
    )
  } else if (sel?.kind === 'track') {
    detail = <div style={{ padding: 32, color: lib.tracksError(sel.artist, sel.album) ? 'var(--pink)' : 'var(--ink-3)', fontSize: 13 }}>{lib.tracksError(sel.artist, sel.album) ?? 'Loading…'}</div>
  }

  const statusLeft = scanText || (sel ? `Selected: ${sel.artist}${sel.album != null ? ' / ' + sel.album : ''}${sel.kind === 'track' && selTrackIndex !== -1 ? ' / ' + (selTracks[selTrackIndex].title || 'Untitled') : ''}` : 'No selection')

  if (isMobile) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--bg-0)', minWidth: 0 }}>
        <TopNav active="tree" pendingCount={0} onAddMusic={onAddMusic} />
        {detail ?? (
          <div className="lib-phone" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            {sidebarHead}
            {treeBody}
          </div>
        )}
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--bg-0)' }}>
      <TopNav active="tree" pendingCount={0} onAddMusic={onAddMusic} />
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <aside aria-label="Library browser" style={{ width: panelWidth, flex: `0 0 ${panelWidth}px`, display: 'flex', flexDirection: 'column', background: 'var(--bg-1)', minHeight: 0 }}>
          {sidebarHead}
          {treeBody}
        </aside>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the library browser"
          onMouseDown={onDividerMouseDown}
          style={{ width: 5, flex: '0 0 5px', background: 'var(--line)', cursor: 'col-resize' }}
          onMouseEnter={e => { e.currentTarget.style.background = 'var(--green)' }}
          onMouseLeave={e => { e.currentTarget.style.background = 'var(--line)' }}
        />
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {detail ?? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-3)', fontSize: 13 }}>
              Select an artist, album or track
            </div>
          )}
        </div>
      </div>
      <StatusBar left={statusLeft} right="" />
    </div>
  )
}

export default LibraryTree

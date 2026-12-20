import React from 'react'
import { useLocation } from 'react-router-dom'
import { TopNav, StatusBar, Pill } from '../components/shell.jsx'
import { useTagSchemaVersion } from '../data/tags.js'
import { gridColumns, defaultGridColumns, columnPickerSections } from './gridColumns.js'
import TagName, { tagHintId } from '../components/TagName.jsx'
import { ID3_GENRES_SORTED, useId3GenresVersion } from '../data/id3genres.js'
import { genreOptions } from '../components/genreOptions.js'
import FixDialog from '../components/FixDialog.jsx'
import UnhealthyAlbumsPanel from '../components/UnhealthyAlbumsPanel.jsx'
import BatchRefetchDialog from '../components/BatchRefetchDialog.jsx'
import { toast } from '../components/Toast.jsx'
import { getJSON, errorMessage } from '../lib/api.js'

const CHECKBOX_COL_W = 36
const MIN_COL_W = 40

const initWidths = () => {
  try {
    const saved = localStorage.getItem('gt:grid:colWidths')
    if (saved) {
      const parsed = JSON.parse(saved)
      // Merge saved widths over defaults so new columns get their default width
      return { ...Object.fromEntries(gridColumns().map(c => [c.key, c.w])), ...parsed }
    }
  } catch {}
  return Object.fromEntries(gridColumns().map(c => [c.key, c.w]))
}

const initVisible = () => {
  try {
    const saved = localStorage.getItem('gt:grid:visible')
    if (saved) {
      const parsed = JSON.parse(saved)
      // Only keep keys that still exist as columns
      const valid = parsed.filter(k => gridColumns().some(c => c.key === k))
      if (valid.length > 0) return valid
    }
  } catch {}
  return defaultGridColumns()
}

const initFilters = () => {
  try {
    const saved = localStorage.getItem('gt:grid:filters')
    if (saved) return JSON.parse(saved)
  } catch {}
  return {}
}

const initEmptyOnly = () => {
  try {
    const saved = localStorage.getItem('gt:grid:emptyOnly')
    if (saved) return new Set(JSON.parse(saved))
  } catch {}
  return new Set()
}

const initSortKey = () => localStorage.getItem('gt:grid:sortKey') ?? 'albumartist'
const initSortDir = () => localStorage.getItem('gt:grid:sortDir') ?? 'asc'

// Rows are loaded in chunks as the user scrolls towards the end of the grid.
const CHUNK = 200
// Wait this long after the last keystroke in a filter box before searching.
const FILTER_DEBOUNCE_MS = 250

const LibraryGrid = ({ onAddMusic }) => {
  const [tracks, setTracks] = React.useState([])
  const [libraryPath, setLibraryPath] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState(null) // { message, append }
  const [visible, setVisible] = React.useState(initVisible)
  const [sortKey, setSortKey] = React.useState(initSortKey)
  const [sortDir, setSortDir] = React.useState(initSortDir)
  const [total, setTotal] = React.useState(0)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [filters, setFilters] = React.useState(initFilters)
  const [queryFilters, setQueryFilters] = React.useState(filters)
  const [emptyOnly, setEmptyOnly] = React.useState(initEmptyOnly)
  const [filterFocus, setFilterFocus] = React.useState(null)
  const [editing, setEditing] = React.useState(null)
  const [edits, setEdits] = React.useState({})
  const [colMenu, setColMenu] = React.useState(false)
  const [selected, setSelected] = React.useState(new Set())
  const [colWidths, setColWidths] = React.useState(initWidths)
  const [fixState, setFixState] = React.useState(null)
  const [unhealthyOnly, setUnhealthyOnly] = React.useState(false)
  const [batchPaths, setBatchPaths] = React.useState(null)
  const [rgRunning, setRgRunning] = React.useState(false)
  const [tagSettings, setTagSettings] = React.useState({})
  const dragState = React.useRef(null)

  React.useEffect(() => {
    fetch('/api/settings').then(r => r.json()).then(cfg => setTagSettings(cfg.tagSettings ?? {})).catch(() => {})
  }, [])

  React.useEffect(() => { localStorage.setItem('gt:grid:visible',   JSON.stringify(visible)) }, [visible])
  React.useEffect(() => { localStorage.setItem('gt:grid:colWidths', JSON.stringify(colWidths)) }, [colWidths])
  React.useEffect(() => { localStorage.setItem('gt:grid:filters',   JSON.stringify(filters)) }, [filters])
  React.useEffect(() => { localStorage.setItem('gt:grid:emptyOnly', JSON.stringify([...emptyOnly])) }, [emptyOnly])
  React.useEffect(() => { localStorage.setItem('gt:grid:sortKey',   sortKey) }, [sortKey])
  React.useEffect(() => { localStorage.setItem('gt:grid:sortDir',   sortDir) }, [sortDir])

  useTagSchemaVersion()
  useId3GenresVersion()
  // Built on every render: tags added in Settings become columns straight away
  const allColumns = gridColumns()
  const location = useLocation()
  React.useEffect(() => {
    const params = new URLSearchParams(location.search)
    const empty = params.get('empty')
    if (empty) {
      const cols = empty.split(',').filter(Boolean)
      setEmptyOnly(new Set(cols))
      // ensure those columns are visible (only if not ignored)
      setVisible(v => {
        const missing = cols.filter(c => !v.includes(c) && allColumns.some(col => col.key === c) && (tagSettings[c] ?? 'optional') !== 'ignored')
        return missing.length ? [...v, ...missing] : v
      })
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search])

  // Each load gets a sequence number; only the newest load may update the grid,
  // so a slow response for an older search can't overwrite a newer one.
  const loadSeq = React.useRef(0)
  const scrollRef = React.useRef(null)
  const sentinelRef = React.useRef(null)

  // keep: reload as many rows as are loaded now (after edits), instead of the first chunk.
  // append: load the next chunk after the rows already loaded.
  const loadTracks = ({ append = false, keep = false } = {}) => {
    const seq = ++loadSeq.current
    const offset = append ? tracks.length : 0
    const limit = keep ? Math.max(CHUNK, tracks.length) : CHUNK
    if (append) setLoadingMore(true)
    else setLoading(true)
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) })
    if (sortKey) { params.set('sortKey', sortKey); params.set('sortDir', sortDir) }
    const activeFilters = Object.fromEntries(Object.entries(queryFilters).filter(([, v]) => v && v.trim()))
    if (Object.keys(activeFilters).length) params.set('filters', JSON.stringify(activeFilters))
    if (emptyOnly.size) params.set('empty', [...emptyOnly].join(','))
    setLoadError(null)
    getJSON(`/api/library/tracks?${params.toString()}`)
      .then(data => {
        if (seq !== loadSeq.current) return
        if (!Array.isArray(data?.tracks)) throw new Error('Unexpected response from /api/library/tracks')
        const page = data.tracks
        if (append) {
          setTracks(prev => {
            const seen = new Set(prev.map(t => t.id))
            return [...prev, ...page.filter(t => !seen.has(t.id))]
          })
        } else {
          setTracks(page)
          // Selection only covers rows in the grid, so bulk actions never reach hidden tracks.
          const ids = new Set(page.map(t => t.id))
          setSelected(sel => {
            const kept = [...sel].filter(id => ids.has(id))
            return kept.length === sel.size ? sel : new Set(kept)
          })
        }
        setLibraryPath(data.libraryPath ?? "")
        setTotal(Number(data.total ?? 0))
      })
      .catch(e => {
        if (seq !== loadSeq.current) return
        setLoadError({ message: errorMessage(e), append })
      })
      .finally(() => {
        if (seq !== loadSeq.current) return
        setLoading(false)
        setLoadingMore(false)
      })
  }
  const reload = () => loadTracks({ keep: true })

  React.useEffect(() => {
    const t = setTimeout(() => setQueryFilters(filters), FILTER_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [filters])

  React.useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    loadTracks()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortKey, sortDir, queryFilters, emptyOnly])

  // The refresh event can fire at any time, so call the latest reload, which sees the current filters.
  const reloadRef = React.useRef(reload)
  reloadRef.current = reload
  React.useEffect(() => {
    const handler = () => reloadRef.current()
    window.addEventListener('gt:library-refresh', handler)
    return () => window.removeEventListener('gt:library-refresh', handler)
  }, [])

  // Load the next chunk when the end of the grid scrolls into view.
  const hasMore = tracks.length < total
  React.useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasMore || loading || loadingMore || loadError) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        observer.disconnect()
        loadTracks({ append: true })
      }
    }, { root: scrollRef.current, rootMargin: '600px 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMore, loading, loadingMore, loadError, tracks.length])

  // Filter out ignored tags — they can't be shown or chosen
  const availableColumns = allColumns.filter(c => (tagSettings[c.key] ?? 'optional') !== 'ignored')
  const cols = visible.map(k => availableColumns.find(c => c.key === k)).filter(Boolean)
  const pickerSections = columnPickerSections(availableColumns)
  const columnOption = c => (
    <label key={c.key} style={{ display: "flex", gap: 8, padding: "3px 0", fontSize: 13, cursor: "pointer" }}>
      <input
        type="checkbox"
        checked={visible.includes(c.key)}
        onChange={() => setVisible(v => v.includes(c.key) ? v.filter(x => x !== c.key) : [...v, c.key])}
        aria-describedby={c.group ? tagHintId('pick', c.key) : undefined}
        style={{ accentColor: "var(--green)" }}
      />
      {c.group ? <span><TagName tagKey={c.key} label={c.label} hintId={tagHintId('pick', c.key)} focusable={false} /></span> : c.label}
    </label>
  )

  // Filtering and sorting are applied server-side; rows are the chunks loaded so far.
  const rows = tracks

  const rowIds = rows.map(r => r.id)
  const allSelected = rowIds.length > 0 && rowIds.every(id => selected.has(id))
  const someSelected = rowIds.some(id => selected.has(id))

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelected(s => { const n = new Set(s); rowIds.forEach(id => n.delete(id)); return n })
    } else {
      setSelected(s => new Set([...s, ...rowIds]))
    }
  }

  const toggleRow = id => {
    setSelected(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  }

  const onHeaderClick = k => {
    if (sortKey === k) setSortDir(d => d === "asc" ? "desc" : "asc")
    else { setSortKey(k); setSortDir("asc") }
  }

  const onResizeMouseDown = (e, key) => {
    e.preventDefault()
    e.stopPropagation()
    dragState.current = { key, startX: e.clientX, startW: colWidths[key] ?? allColumns.find(c => c.key === key)?.w ?? 120 }

    const onMove = ev => {
      if (!dragState.current) return
      const { key, startX, startW } = dragState.current
      const newW = Math.max(MIN_COL_W, startW + ev.clientX - startX)
      setColWidths(w => ({ ...w, [key]: newW }))
    }
    const onUp = () => {
      dragState.current = null
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
    }
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }

  const valueFor = (r, k) => {
    const ek = `${r.id}:${k}`
    return ek in edits ? edits[ek] : (r[k] ?? "")
  }
  const isEdited = (r, k) => `${r.id}:${k}` in edits

  const commitEdit = (r, k, v) => {
    const original = r[k] ?? ""
    setEdits(e => {
      if (v === original) {
        const { [`${r.id}:${k}`]: _, ...rest } = e
        return rest
      }
      return { ...e, [`${r.id}:${k}`]: v }
    })
    setEditing(null)
  }

  const [committing, setCommitting] = React.useState(false)

  const commitAll = async () => {
    setCommitting(true)
    // Group edits by track id
    const byTrack = {}
    for (const [key, value] of Object.entries(edits)) {
      const colon = key.indexOf(':')
      const id = Number(key.slice(0, colon))
      const tag = key.slice(colon + 1)
      if (!byTrack[id]) byTrack[id] = {}
      byTrack[id][tag] = value
    }
    // Write each track's changed tags
    const results = await Promise.allSettled(
      Object.entries(byTrack).map(([id, tags]) => {
        const track = tracks.find(t => t.id === Number(id))
        if (!track?.path) return Promise.reject(new Error(`No path for track ${id}`))
        return fetch(`/api/tags?path=${encodeURIComponent(track.path)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tags),
        }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`) })
      })
    )
    const failed = results.filter(r => r.status === 'rejected').length
    if (failed === 0) {
      setEdits({})
      reload()
    } else {
      toast(`${failed} track(s) failed to save. Check the console for details.`, { tone: 'error' })
      results.forEach((r) => r.status === 'rejected' && console.error(`Track write failed:`, r.reason))
    }
    setCommitting(false)
  }

  const bulkEdit = (key, value) => {
    setEdits(prev => {
      const next = { ...prev }
      for (const id of selected) {
        const track = tracks.find(t => t.id === id)
        if (!track) continue
        const original = track[key] ?? ""
        const editKey = `${id}:${key}`
        if (value === original) delete next[editKey]
        else next[editKey] = value
      }
      return next
    })
  }

  const pendingCount = Object.keys(edits).length
  const selectedCount = selected.size
  const selectedTracks = React.useMemo(
    () => tracks.filter(t => selected.has(t.id)),
    [tracks, selected]
  )
  const allSelectedMp3 = selectedTracks.length > 0 && selectedTracks.every(t => t.fmt === "MP3")

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-0)" }}>
      <TopNav active="grid" pendingCount={pendingCount} onCommit={commitAll} onAddMusic={onAddMusic} />

      {/* Toolbar */}
      <div style={{ height: 44, padding: "0 18px", display: "flex", alignItems: "center", gap: 10, background: "var(--bg-1)", borderBottom: "1.5px solid var(--line)", flex: "0 0 auto" }}>
        <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>{unhealthyOnly ? "UNHEALTHY ALBUMS" : "GRID"}</span>
        <span style={{ fontSize: 12, color: "var(--ink-3)" }}>
          {loading ? "Loading…" : loadError && !loadError.append ? <span style={{ color: "var(--pink)" }}>Load failed</span> : hasMore ? `${total} tracks · ${tracks.length} loaded` : `${total} tracks`}
          {selectedCount > 0 && <span style={{ color: "var(--cyan)", marginLeft: 8 }}>· {selectedCount} selected</span>}
        </span>
        <span style={{ flex: 1 }} />
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--ink-3)", whiteSpace: "nowrap" }}>
          <input type="checkbox" checked={unhealthyOnly} onChange={e => setUnhealthyOnly(e.target.checked)} style={{ accentColor: "var(--green)" }} />
          Albums below 100% health
        </label>
        {selectedCount > 0 && <button className="btn sm" disabled={rgRunning} title="Scan selected tracks with rsgain and write ReplayGain tags" onClick={async () => {
          setRgRunning(true)
          try {
            const res = await fetch('/api/library/replaygain', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ paths: selectedTracks.map(t => t.path).filter(Boolean) }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(data.error || 'ReplayGain failed')
            toast(`ReplayGain written for ${selectedCount} track(s)`)
            reload()
          } catch (e) { toast(e.message, { tone: 'error' }) }
          finally { setRgRunning(false) }
        }}>{rgRunning ? 'Scanning…' : '♪ ReplayGain (selected)'}</button>}
        {!unhealthyOnly && <button className="btn primary sm" onClick={async () => {
          try {
            const [albumResponse, trackResponse] = await Promise.all([fetch('/api/library/albums?unhealthy=1'), fetch('/api/library/tracks')])
            if (!albumResponse.ok || !trackResponse.ok) throw new Error('Unable to load unhealthy albums')
            const albums = (await albumResponse.json()).albums ?? []
            const tracks = (await trackResponse.json()).tracks ?? []
            const keys = new Set(albums.map(a => `${a.albumartist || ''}\u0000${a.album || ''}`))
            const paths = tracks.filter(t => keys.has(`${t.albumartist || t.artist || ''}\u0000${t.album || 'Unknown Album'}`)).map(t => t.path).filter(Boolean)
            if (paths.length) setBatchPaths(paths)
          } catch (e) { console.error(e); toast(e.message, { tone: 'error' }) }
        }}>↻ Refetch unhealthy</button>}
        {!unhealthyOnly && <div style={{ position: "relative" }}>
          <button className="btn sm" aria-expanded={colMenu} onClick={() => setColMenu(m => !m)}>
            ▦ Columns ({cols.length})
          </button>
          {colMenu && (
            <div style={{ position: "absolute", top: "100%", right: 0, zIndex: 10, background: "var(--bg-2)", border: "1.5px solid var(--green)", boxShadow: "4px 4px 0 var(--pink)", padding: 12, width: 220, marginTop: 4 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <div className="label" style={{ margin: 0 }}>Visible columns</div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="text-btn" aria-label="Show all columns" onClick={() => setVisible(availableColumns.map(c => c.key))} style={{ fontSize: 11, color: "var(--cyan)" }}>All</button>
                  <span aria-hidden="true" style={{ color: "var(--ink-4)", alignSelf: "center" }}>·</span>
                  <button type="button" className="text-btn" aria-label="Reset columns" onClick={() => setVisible(defaultGridColumns())} style={{ fontSize: 11, color: "var(--cyan)" }}>Reset</button>
                </div>
              </div>
              <div style={{ maxHeight: 280, overflow: "auto" }}>
                {pickerSections.lead.map(columnOption)}
                {pickerSections.more.length > 0 && (
                  <details open={pickerSections.more.some(c => visible.includes(c.key)) || undefined} style={{ marginTop: 6 }}>
                    <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--ink-3)", padding: "3px 0" }}>More tags ({pickerSections.more.length})</summary>
                    {pickerSections.more.map(columnOption)}
                  </details>
                )}
              </div>
            </div>
          )}
        </div>}
        <button className="btn sm" onClick={() => { setFilters({}); setEmptyOnly(new Set()) }}>Clear filters</button>
      </div>

      {/* Grid */}
      <div ref={scrollRef} style={{ flex: 1, overflow: "auto", background: "var(--bg-0)" }} onClick={() => colMenu && setColMenu(false)}>
        {unhealthyOnly ? <UnhealthyAlbumsPanel /> : <table style={{ borderCollapse: "collapse", fontSize: 13, tableLayout: "fixed", minWidth: "100%" }}>
          <colgroup>
            <col style={{ width: CHECKBOX_COL_W }} />
            {cols.map(c => <col key={c.key} style={{ width: colWidths[c.key] ?? c.w }} />)}
          </colgroup>
          <thead>
            {/* Above the filter row, so a header's tag tooltip shows over it */}
            <tr style={{ background: "var(--bg-1)", position: "sticky", top: 0, zIndex: 3 }}>
              <th style={{ width: CHECKBOX_COL_W, borderBottom: "1.5px solid var(--line)", textAlign: "center", padding: 0 }}>
                <label className="cell-hit">
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={el => { if (el) el.indeterminate = someSelected && !allSelected }}
                  onChange={toggleSelectAll}
                  aria-label="Select all loaded tracks"
                  style={{ accentColor: "var(--green)", cursor: "pointer" }}
                />
                </label>
              </th>
              {cols.map(c => (
                <th key={c.key} aria-sort={sortKey === c.key ? (sortDir === "asc" ? "ascending" : "descending") : "none"} style={{
                  width: colWidths[c.key] ?? c.w,
                  textAlign: c.align || "left",
                  fontSize: 11, letterSpacing: "0.06em", textTransform: "uppercase",
                  color: sortKey === c.key ? "var(--green)" : "var(--ink-3)",
                  fontWeight: 700,
                  borderBottom: "1.5px solid var(--line)",
                  userSelect: "none",
                  position: "relative",
                  overflow: "visible",
                }}>
                  <button type="button" className="text-btn" onClick={() => onHeaderClick(c.key)} aria-describedby={c.group ? tagHintId('col', c.key) : undefined} style={{ fontWeight: 700, width: "100%", justifyContent: c.align === "right" ? "flex-end" : c.align === "center" ? "center" : "flex-start" }}>
                    {c.group ? <TagName tagKey={c.key} label={c.label} hintId={tagHintId('col', c.key)} focusable={false} /> : c.label}
                    {sortKey === c.key && <span aria-hidden="true" style={{ marginLeft: 6 }}>{sortDir === "asc" ? "▲" : "▼"}</span>}
                  </button>
                  {/* Resize handle — header only */}
                  <ResizeHandle onMouseDown={e => onResizeMouseDown(e, c.key)} />
                </th>
              ))}
            </tr>
            {selectedCount < 2 && (
              <tr style={{ background: "var(--bg-2)", position: "sticky", top: 33, zIndex: 2 }}>
                <td style={{ borderBottom: "1.5px solid var(--line)" }} />
                {cols.map(c => (
                  <th key={c.key} style={{ borderBottom: "1.5px solid var(--line)", overflow: "visible", position: "relative" }}>
                    {emptyOnly.has(c.key) ? (
                      <div style={{
                        display: "flex", alignItems: "center", gap: 4,
                        padding: "3px 6px", fontSize: 11,
                        background: "color-mix(in oklch, var(--yellow) 15%, var(--bg-0))",
                        border: "1px solid var(--yellow)", color: "var(--yellow)",
                      }}>
                        <span style={{ flex: 1 }}>empty only</span>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Clear the empty-only filter on ${c.label}`}
                          onClick={() => setEmptyOnly(s => { const n = new Set(s); n.delete(c.key); return n })}
                          style={{ opacity: 0.7, fontSize: 13 }}
                        >×</button>
                      </div>
                    ) : (
                    <div style={{ position: "relative" }}>
                      <input
                        placeholder="filter…"
                        aria-label={`Filter ${c.label}`}
                        value={filters[c.key] || ""}
                        onChange={e => setFilters(f => ({ ...f, [c.key]: e.target.value }))}
                        onFocus={() => setFilterFocus(c.key)}
                        onBlur={() => setTimeout(() => setFilterFocus(f => f === c.key ? null : f), 150)}
                        style={{
                          width: "100%", minHeight: 24, padding: "3px 6px", fontSize: 12,
                          background: "var(--bg-0)", color: "var(--ink)",
                          border: "1px solid var(--line)", fontFamily: "var(--f-ui)",
                        }}
                      />
                      {filterFocus === c.key
                        && filters[c.key]
                        && "empty".startsWith(filters[c.key].toLowerCase())
                        && (
                        <div
                          onMouseDown={e => {
                            e.preventDefault()
                            setEmptyOnly(s => new Set([...s, c.key]))
                            setFilters(f => { const n = { ...f }; delete n[c.key]; return n })
                            setFilterFocus(null)
                          }}
                          style={{
                            position: "absolute", top: "100%", left: 0, right: 0, zIndex: 20,
                            background: "var(--bg-2)", border: "1px solid var(--yellow)",
                            padding: "4px 7px", cursor: "pointer", marginTop: 1,
                            display: "flex", alignItems: "center", gap: 6,
                            fontSize: 11, color: "var(--yellow)",
                          }}
                        >
                          <span>⬚</span>
                          <span>Show empty only</span>
                        </div>
                      )}
                    </div>
                  )}
                  </th>
                ))}
              </tr>
            )}
            {selectedCount >= 2 && (() => {
              const bulkInputStyle = {
                width: "100%", padding: "3px 6px", fontSize: 12,
                background: "var(--bg-0)",
                color: "var(--ink)", border: "1px solid var(--line)",
                fontFamily: "var(--f-ui)",
              }
              return (
                <tr style={{ background: "color-mix(in oklch, var(--cyan) 10%, var(--bg-1))", position: "sticky", top: 33, zIndex: 2, outline: "1.5px solid var(--pink)" }}>
                  <th style={{ borderBottom: "1.5px solid var(--pink)", borderTop: "1.5px solid var(--pink)", textAlign: "center" }}>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                      <span style={{ fontFamily: "var(--f-mono)", fontSize: 9, color: "var(--cyan)", letterSpacing: "0.08em", textTransform: "uppercase", opacity: 0.8 }}>bulk</span>
                      <span style={{ fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--cyan)", fontWeight: 700, lineHeight: 1 }}>{selectedCount}</span>
                    </div>
                  </th>
                  {cols.map(c => {
                    if (c.readOnly) return (
                      <th key={c.key} style={{ borderBottom: "1.5px solid var(--pink)", borderTop: "1.5px solid var(--pink)" }} />
                    )
                    const vals = new Set(selectedTracks.map(t => { const ek = `${t.id}:${c.key}`; return ek in edits ? edits[ek] : (t[c.key] ?? "") }))
                    const mixed = vals.size > 1
                    const value = mixed ? "" : ([...vals][0] ?? "")
                    return (
                      <th key={c.key} style={{ borderBottom: "1.5px solid var(--pink)", borderTop: "1.5px solid var(--pink)" }}>
                        {c.key === "genre" && allSelectedMp3 ? (
                          <select
                            key={`bulk-${c.key}-${value}`}
                            defaultValue={value}
                            onChange={e => bulkEdit(c.key, e.target.value)}
                            aria-label={`Set ${c.label} on ${selectedCount} selected tracks`}
                            style={bulkInputStyle}
                          >
                            <option value="">—</option>
                            {genreOptions(value, ID3_GENRES_SORTED).map(g => <option key={g} value={g}>{g}</option>)}
                          </select>
                        ) : (
                          <input
                            key={`bulk-${c.key}-${mixed}-${value}`}
                            defaultValue={value}
                            placeholder={mixed ? "(mixed)" : ""}
                            aria-label={`Set ${c.label} on ${selectedCount} selected tracks`}
                            onKeyDown={e => {
                              if (e.key === "Enter") { bulkEdit(c.key, e.target.value); e.target.blur() }
                              if (e.key === "Escape") e.target.blur()
                            }}
                            onBlur={e => { if (e.target.value !== value) bulkEdit(c.key, e.target.value) }}
                            style={bulkInputStyle}
                          />
                        )}
                      </th>
                    )
                  })}
                </tr>
              )
            })()}
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const isSelected = selected.has(r.id)
              return (
                <tr key={r.id} style={{ background: isSelected ? "color-mix(in oklch, var(--cyan) 8%, transparent)" : i % 2 ? "var(--bg-0)" : "transparent" }}>
                  <td style={{ borderBottom: "1px solid var(--line-soft)", textAlign: "center", padding: 0 }}>
                    <label className="cell-hit">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleRow(r.id)}
                      aria-label={`Select ${r.title || r.path || 'track'}`}
                      style={{ accentColor: "var(--green)", cursor: "pointer" }}
                    />
                    </label>
                  </td>
                  {cols.map(c => {
                    const rawV = valueFor(r, c.key)
                  const v = c.key === "path" && libraryPath && rawV.startsWith(libraryPath)
                    ? rawV.slice(libraryPath.length).replace(/^\//, '')
                    : rawV
                    const edited = isEdited(r, c.key)
                    const isEditingCell = editing && editing.id === r.id && editing.key === c.key
                    const cellStyle = {
                      borderBottom: "1px solid var(--line-soft)",
                      color: edited ? "var(--pink)" : c.readOnly ? "var(--ink-4)" : "var(--ink-2)",
                      textAlign: c.align || "left",
                      whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                      cursor: c.readOnly ? "default" : "text",
                      fontWeight: edited ? 600 : 400,
                      background: edited ? "color-mix(in oklch, var(--pink) 10%, transparent)" : "transparent",
                    }
                    const editInputStyle = {
                      width: "100%", padding: "5px 10px",
                      background: "var(--bg-0)", color: "var(--ink)",
                      border: "2px solid var(--green)", outline: "none",
                      fontFamily: "var(--f-ui)", fontSize: 13,
                    }
                    if (isEditingCell) return (
                      <td key={c.key} style={cellStyle}>
                        {c.key === "genre" && r.fmt === "MP3"
                          ? <select autoFocus value={v} style={editInputStyle}
                              onChange={e => commitEdit(r, c.key, e.target.value)}
                              onBlur={e => commitEdit(r, c.key, e.target.value)}
                              onKeyDown={e => e.key === "Escape" && setEditing(null)}
                            >
                              <option value="">—</option>
                              {genreOptions(v, ID3_GENRES_SORTED).map(g => <option key={g} value={g}>{g}</option>)}
                            </select>
                          : <input
                              autoFocus
                              defaultValue={v}
                              onKeyDown={e => {
                                if (e.key === "Enter") commitEdit(r, c.key, e.target.value)
                                if (e.key === "Escape") setEditing(null)
                              }}
                              onBlur={e => commitEdit(r, c.key, e.target.value)}
                              style={editInputStyle}
                            />
                        }
                      </td>
                    )
                    if (c.key === "health") {
                      const score = r.health !== null && r.health !== undefined ? r.health : null
                      if (score === null) return <td key={c.key} style={cellStyle}><span style={{ color: "var(--ink-4)" }}>—</span></td>
                      const hColor = score >= 90 ? 'var(--green)' : score >= 60 ? 'var(--yellow)' : 'var(--pink)'
                      return (
                        <td key={c.key} style={{ ...cellStyle, paddingTop: 0, paddingBottom: 0 }}><button type="button" className="text-btn" aria-label={`Health ${score}%. Fix ${r.album || 'this album'}`} onClick={async () => {
                          // Fetch the whole album: it may run past the loaded rows or be partly hidden by filters.
                          try {
                            const exact = JSON.stringify({ albumartist: r.albumartist ?? '', album: r.album ?? '' })
                            const res = await fetch(`/api/library/tracks?${new URLSearchParams({ exact })}`)
                            if (!res.ok) throw new Error('Unable to load the album\'s tracks')
                            const albumPaths = ((await res.json()).tracks ?? []).map(t => t.path).filter(Boolean)
                            setFixState({ paths: albumPaths, scope: 'album', albumName: r.album })
                          } catch (e) { console.error(e); toast(e.message, { tone: 'error' }) }
                        }}>
                          <span style={{
                            fontSize: 11, fontFamily: 'var(--f-mono)',
                            padding: '1px 6px',
                            background: `color-mix(in oklch, ${hColor} 15%, transparent)`,
                            border: `1px solid ${hColor}`,
                            color: hColor,
                          }}>{score}%</span>
                        </button></td>
                      )
                    }
                    if (c.key === "fmt") {
                      return (
                        <td key={c.key} style={cellStyle}>
                          <Pill accent={v === "FLAC" ? "green" : v === "MP3" ? "cyan" : v === "OGG" ? "yellow" : "pink"}>{v}</Pill>
                        </td>
                      )
                    }
                    return (
                      <td key={c.key} style={cellStyle} onClick={() => !c.readOnly && setEditing({ id: r.id, key: c.key })}>
                        {edited && <span style={{ color: "var(--pink)", marginRight: 5 }}>●</span>}
                        {v || <span style={{ color: "var(--ink-4)" }}>—</span>}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
         </table>}
        {!unhealthyOnly && loadError && !loading && !loadingMore && (
          <div role="alert" style={{ padding: "14px 18px", fontSize: 12, color: "var(--pink)" }}>
            Could not load tracks: {loadError.message}{' '}
            <button className="btn sm" onClick={() => loadTracks(loadError.append ? { append: true } : { keep: true })}>Retry</button>
          </div>
        )}
        {!unhealthyOnly && hasMore && !loadError && (
          <div ref={sentinelRef} style={{ padding: "14px 18px", fontSize: 12, color: "var(--ink-3)" }}>
            {loadingMore ? "Loading more…" : `${total - tracks.length} more`}
          </div>
        )}
      </div>

      {/* Pending operations bar */}
      {pendingCount > 0 && (
        <div style={{
          padding: "10px 18px",
          background: "var(--bg-2)",
          borderTop: "1.5px solid var(--green)",
          display: "flex", alignItems: "center", gap: 10,
          flex: "0 0 auto",
        }}>
          <span className="sticker pink" style={{ fontSize: 11 }}>● {pendingCount} PENDING</span>
          <span style={{ fontSize: 12, color: "var(--ink-2)" }}>Edits queued in memory — commit to write to disk.</span>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={() => setEdits({})}>Discard all</button>
          <button className="btn primary" onClick={commitAll} disabled={committing}>
            {committing ? "Writing…" : "Commit changes"}
          </button>
        </div>
      )}

      <StatusBar
        left={`Sort: ${sortKey} ${sortDir === "asc" ? "↑" : "↓"} · Filters: ${Object.values(filters).filter(Boolean).length + emptyOnly.size}`}
        right="Click a cell to edit · Enter to save · Esc to cancel"
      />

      {batchPaths && (
        <BatchRefetchDialog
          paths={batchPaths}
          onClose={() => setBatchPaths(null)}
          onComplete={() => { reload(); window.dispatchEvent(new CustomEvent('gt:library-refresh')) }}
        />
      )}

      {fixState && (
        <FixDialog
          paths={fixState.paths}
          scope={fixState.scope}
          albumName={fixState.albumName}
          onClose={() => setFixState(null)}
        />
      )}
    </div>
  )
}

const ResizeHandle = ({ onMouseDown }) => {
  const [hover, setHover] = React.useState(false)
  return (
    <div
      onMouseDown={onMouseDown}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        position: "absolute", top: 0, right: 0, bottom: 0,
        width: 6,
        cursor: "col-resize",
        display: "flex", alignItems: "stretch", justifyContent: "center",
        zIndex: 1,
      }}
    >
      <div style={{
        width: 2,
        background: hover ? "var(--green)" : "transparent",
        transition: "background 120ms",
      }} />
    </div>
  )
}

export default LibraryGrid

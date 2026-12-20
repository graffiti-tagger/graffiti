import React from 'react'
import { useLocation } from 'react-router-dom'
import { TopNav, StatusBar } from '../components/shell.jsx'
import { useTagSchemaVersion, TAG_BY_KEY } from '../data/tags.js'
import { useId3GenresVersion } from '../data/id3genres.js'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import FixDialog from '../components/FixDialog.jsx'
import { toast } from '../components/Toast.jsx'
import { getJSON, sendJSON, errorMessage } from '../lib/api.js'
import { gridColumns, defaultGridColumns, columnPickerSections, loadVisible, saveVisible, pinTitle } from './gridColumns.js'
import { addFilter, removeFilter, loadFilters, saveFilters, filtersFromSearch } from './grid/filters.js'
import { splitChanges, bulkChanges, mergePending, pendingValue, writesByTrack, reviewRows } from './grid/edits.js'
import { writeFiles } from './grid/writeTags.js'
import { useGridTracks } from './grid/useGridTracks.js'
import FilterBar from './grid/FilterBar.jsx'
import ColumnPicker from './grid/ColumnPicker.jsx'
import GridTable from './grid/GridTable.jsx'
import BulkBar from './grid/BulkBar.jsx'
import ReviewDialog from './grid/ReviewDialog.jsx'
import './grid/grid.css'

const SEARCH_DEBOUNCE_MS = 250

const readJSON = (key, fallback) => {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback } catch { return fallback }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

const LibraryGrid = ({ onAddMusic }) => {
  useTagSchemaVersion()
  useId3GenresVersion()
  const isMobile = useIsMobile()
  const location = useLocation()

  const [tagSettings, setTagSettings] = React.useState({})
  React.useEffect(() => {
    getJSON('/api/settings').then(cfg => setTagSettings(cfg?.tagSettings ?? {})).catch(() => {})
  }, [])

  // Columns: built on every render, so tags added in Settings show straight away.
  // Ignored tags can't be shown or chosen.
  const allColumns = gridColumns()
  const available = allColumns.filter(c => (tagSettings[c.key] ?? 'optional') !== 'ignored')
  const [visible, setVisible] = React.useState(() => loadVisible(localStorage, allColumns.map(c => c.key), defaultGridColumns()))
  React.useEffect(() => { saveVisible(localStorage, visible) }, [visible])
  const [widths, setWidths] = React.useState(() => readJSON('gt:grid:colWidths', {}))
  React.useEffect(() => { localStorage.setItem('gt:grid:colWidths', JSON.stringify(widths)) }, [widths])
  const shownKeys = isMobile ? pinTitle(visible) : visible
  const cols = shownKeys.map(k => available.find(c => c.key === k)).filter(Boolean)
  const sections = columnPickerSections(available)
  const labelOf = key => allColumns.find(c => c.key === key)?.label ?? TAG_BY_KEY[key]?.label ?? key
  const tagOptions = {
    lead: sections.lead.filter(c => c.group),
    file: sections.lead.filter(c => !c.group && c.key !== 'health'),
    more: sections.more,
  }

  // Filters, search and sort: remembered between visits; a link's ?empty= wins.
  const [filters, setFilters] = React.useState(() => filtersFromSearch(location.search) ?? loadFilters(localStorage))
  React.useEffect(() => {
    const fromLink = filtersFromSearch(location.search)
    if (fromLink) setFilters(fromLink)
  }, [location.search])
  React.useEffect(() => { saveFilters(localStorage, filters) }, [filters])
  const [searchText, setSearchText] = React.useState('')
  const [search, setSearch] = React.useState('')
  React.useEffect(() => {
    const t = setTimeout(() => setSearch(searchText), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [searchText])
  const [sortKey, setSortKey] = React.useState(() => localStorage.getItem('gt:grid:sortKey') ?? 'albumartist')
  const [sortDir, setSortDir] = React.useState(() => localStorage.getItem('gt:grid:sortDir') ?? 'asc')
  React.useEffect(() => { localStorage.setItem('gt:grid:sortKey', sortKey); localStorage.setItem('gt:grid:sortDir', sortDir) }, [sortKey, sortDir])
  const onSort = k => {
    if (sortKey === k) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(k); setSortDir('asc') }
  }

  const grid = useGridTracks({ filters, search, sortKey, sortDir })
  const { tracks, total } = grid
  const scrollRef = React.useRef(null)
  React.useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0 }, [filters, search, sortKey, sortDir])

  // Every track seen, by id: pending changes keep their track when filters hide it.
  const known = React.useRef(new Map())
  for (const t of tracks) known.current.set(t.id, t)
  const byId = known.current

  // Selection covers loaded rows only, so bulk edits never reach hidden tracks.
  const [selected, setSelected] = React.useState(() => new Set())
  const lastClicked = React.useRef(null)
  React.useEffect(() => {
    const ids = new Set(tracks.map(t => t.id))
    setSelected(sel => {
      const kept = [...sel].filter(id => ids.has(id))
      return kept.length === sel.size ? sel : new Set(kept)
    })
  }, [tracks])
  const rowIds = tracks.map(t => t.id)
  const allSelected = rowIds.length > 0 && rowIds.every(id => selected.has(id))
  const someSelected = rowIds.some(id => selected.has(id))
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(rowIds))
  const toggleRow = (id, index, shift) => {
    // Read before setSelected: its updater may run after lastClicked moves on
    const from = shift ? lastClicked.current : null
    setSelected(sel => {
      const next = new Set(sel)
      const on = !sel.has(id)
      if (from !== null) {
        const [a, b] = [Math.min(from, index), Math.max(from, index)]
        for (const rid of rowIds.slice(a, b + 1)) on ? next.add(rid) : next.delete(rid)
      } else if (on) next.add(id)
      else next.delete(id)
      return next
    })
    lastClicked.current = index
  }

  // Edits: filling an empty tag writes now; replacing a value waits for review.
  const [pending, setPending] = React.useState([])
  const [reviewOpen, setReviewOpen] = React.useState(false)
  const [writing, setWriting] = React.useState(false)
  const pendingFor = (id, key) => pendingValue(pending, id, key)

  const write = async changes => {
    const files = writesByTrack(changes, byId)
    if (!files.length) return { written: [], failed: [] }
    const result = await writeFiles(files)
    if (result.failed.length) {
      for (const f of result.failed) console.error('Tag write failed:', f.path, f.error)
      toast(`${plural(result.failed.length, 'file')} not written: ${result.failed[0].error}`, { tone: 'error' })
    }
    if (result.written.length) {
      grid.reload()
    }
    return result
  }

  const applyChanges = async (changes, { openReview = false } = {}) => {
    const { direct, review } = splitChanges(changes, byId)
    if (review.length) {
      setPending(p => mergePending(p, review, byId))
      if (openReview) setReviewOpen(true)
    }
    // An edit back to the file's value drops a pending change for that cell
    const unchanged = changes.filter(c => !direct.includes(c) && !review.includes(c))
    if (unchanged.length) setPending(p => mergePending(p, unchanged, byId))
    if (direct.length) {
      const { written } = await write(direct)
      if (written.length) toast(`Wrote ${plural(direct.filter(c => written.includes(c.id)).length, 'tag')} to ${plural(written.length, 'file')}`)
    }
  }

  const commitCell = (track, key, value) => applyChanges([{ id: track.id, key, value }])
  const applyBulk = (key, value) => applyChanges(bulkChanges([...selected], key, value, byId), { openReview: true })

  const writeReviewed = async rows => {
    setWriting(true)
    const changes = rows.map(r => pending.find(p => p.id === r.id && p.key === r.key)).filter(Boolean)
    try {
      const { written } = await write(changes)
      const done = new Set(written)
      setPending(p => p.filter(c => !(done.has(c.id) && changes.includes(c))))
      if (written.length) toast(`Wrote ${plural(written.length, 'file')}`)
      if (written.length === new Set(changes.map(c => c.id)).size) setReviewOpen(false)
    } finally {
      setWriting(false)
    }
  }

  const [rgRunning, setRgRunning] = React.useState(false)
  const replayGain = async () => {
    setRgRunning(true)
    try {
      const paths = tracks.filter(t => selected.has(t.id)).map(t => t.path).filter(Boolean)
      await sendJSON('/api/library/replaygain', 'POST', { paths })
      toast(`ReplayGain written for ${plural(paths.length, 'track')}`)
      grid.reload()
    } catch (e) { toast(errorMessage(e), { tone: 'error' }) } finally { setRgRunning(false) }
  }

  // Health cell: fix the whole album, which may run past the loaded rows or be partly filtered out.
  const [fixState, setFixState] = React.useState(null)
  const openFix = async r => {
    try {
      const exact = JSON.stringify({ albumartist: r.albumartist ?? '', album: r.album ?? '' })
      const data = await getJSON(`/api/library/tracks?${new URLSearchParams({ exact })}`)
      setFixState({ paths: (data.tracks ?? []).map(t => t.path).filter(Boolean), scope: 'album', albumName: r.album })
    } catch (e) { toast(errorMessage(e), { tone: 'error' }) }
  }

  // Load the next chunk when the end of the grid scrolls into view.
  const sentinelRef = React.useRef(null)
  const { hasMore, loading, loadingMore, loadError } = grid
  React.useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasMore || loading || loadingMore || loadError) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { observer.disconnect(); grid.loadMore() }
    }, { root: scrollRef.current, rootMargin: '600px 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMore, loading, loadingMore, loadError, tracks.length])

  const [colsOpen, setColsOpen] = React.useState(false)
  const colsButton = React.useRef(null)
  const closeCols = () => { setColsOpen(false); colsButton.current?.focus() }
  React.useEffect(() => {
    if (!colsOpen || isMobile) return
    const onDoc = () => setColsOpen(false)
    document.addEventListener('click', onDoc)
    return () => document.removeEventListener('click', onDoc)
  }, [colsOpen, isMobile])

  const count = loading && !tracks.length ? 'Loading…'
    : loadError && !loadError.append ? 'Load failed'
      : `${total} track${total === 1 ? '' : 's'}${hasMore ? ` · ${tracks.length} loaded` : ''}`
  const selectedCount = [...selected].filter(id => byId.has(id)).length

  return (
    <div className="grid-view">
      <TopNav active="grid" pendingCount={pending.length} onCommit={() => setReviewOpen(true)} onAddMusic={onAddMusic} />

      <div className="grid-head" style={{ position: 'relative' }}>
        <h1>GRID</h1>
        <span className="grid-count" aria-live="polite">{count}</span>
        <div className="grid-head-tools">
          <div className="grid-search">
            <span aria-hidden="true">⌕</span>
            <input className="field" type="search" placeholder="Search all tags" aria-label="Search all tags" value={searchText} onChange={e => setSearchText(e.target.value)} />
          </div>
          <button ref={colsButton} type="button" className="btn" aria-expanded={colsOpen} aria-haspopup="dialog"
            onClick={e => { e.stopPropagation(); setColsOpen(o => !o) }} style={{ minHeight: 36 }}
            aria-label={`Columns, ${cols.length} shown`}>
            <span aria-hidden="true">▦</span>{!isMobile && ` Columns (${cols.length})`}
          </button>
        </div>
        {colsOpen && (
          <ColumnPicker
            sheet={isMobile}
            sections={sections}
            columns={available}
            visible={visible.filter(k => available.some(c => c.key === k))}
            onChange={setVisible}
            onReset={() => setVisible(defaultGridColumns())}
            onClose={closeCols}
          />
        )}
      </div>

      <FilterBar
        filters={filters}
        labelOf={labelOf}
        tagOptions={tagOptions}
        isMobile={isMobile}
        onAdd={f => setFilters(list => addFilter(list, f))}
        onRemove={i => setFilters(list => removeFilter(list, i))}
        onClear={() => setFilters([])}
      />

      <div ref={scrollRef} className="grid-scroll">
        <GridTable
          rows={tracks}
          cols={cols}
          widths={widths}
          onResize={(key, w) => setWidths(ws => ({ ...ws, [key]: w }))}
          sortKey={sortKey}
          sortDir={sortDir}
          onSort={onSort}
          selected={selected}
          onToggleRow={toggleRow}
          allSelected={allSelected}
          someSelected={someSelected}
          onToggleAll={toggleAll}
          pendingFor={pendingFor}
          libraryPath={grid.libraryPath}
          onCommit={commitCell}
          onHealth={openFix}
          pinTitle={isMobile}
        />
        {!loading && !loadError && tracks.length === 0 && (
          <div style={{ padding: '18px 20px', color: 'var(--ink-3)' }}>
            {filters.length || search ? 'No tracks match these filters.' : 'No tracks in the library yet.'}
          </div>
        )}
        {loadError && !loading && !loadingMore && (
          <div role="alert" style={{ padding: '14px 20px', fontSize: 12, color: 'var(--pink)' }}>
            Could not load tracks: {loadError.message}{' '}
            <button type="button" className="btn sm" onClick={grid.retry}>Retry</button>
          </div>
        )}
        {hasMore && !loadError && (
          <div ref={sentinelRef} style={{ padding: '14px 20px', fontSize: 12, color: 'var(--ink-3)' }}>
            {loadingMore ? 'Loading more…' : `${total - tracks.length} more`}
          </div>
        )}
      </div>

      {selectedCount > 0 && (
        <BulkBar
          count={selectedCount}
          columns={available}
          onApply={applyBulk}
          onClear={() => setSelected(new Set())}
          onReplayGain={replayGain}
          rgRunning={rgRunning}
          isMobile={isMobile}
        />
      )}
      {pending.length > 0 && (
        <div className="grid-bar" role="region" aria-label="Changes waiting for review" style={{ borderTopColor: 'var(--pink)' }}>
          <span style={{ color: 'var(--pink)', fontWeight: 700 }}>{plural(pending.length, 'change')} to review</span>
          <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>They replace values already in the files.</span>
          <span className="spacer" />
          <button type="button" className="btn" onClick={() => setPending([])}>Discard</button>
          <button type="button" className="btn primary" onClick={() => setReviewOpen(true)}>Review &amp; save</button>
        </div>
      )}

      <StatusBar
        left={`Sort: ${labelOf(sortKey)} ${sortDir === 'asc' ? '↑' : '↓'} · ${plural(filters.length, 'filter')}`}
        right={isMobile ? 'Tap a cell to edit' : 'Click a cell or press Enter to edit · Arrow keys move · Tab next cell · Esc cancel · Shift-click selects a range'}
      />

      {reviewOpen && pending.length > 0 && (
        <ReviewDialog
          rows={reviewRows(pending, byId, labelOf)}
          writing={writing}
          onWrite={writeReviewed}
          onBack={() => setReviewOpen(false)}
          onDiscard={() => { setPending([]); setReviewOpen(false) }}
        />
      )}
      {fixState && (
        <FixDialog paths={fixState.paths} scope={fixState.scope} albumName={fixState.albumName} onClose={() => setFixState(null)} />
      )}
    </div>
  )
}

export default LibraryGrid

import React from 'react'
import { TopNav, StatusBar } from '../components/shell.jsx'
import { toast } from '../components/Toast.jsx'
import {
  LOG_LEVELS, LEVEL_LABEL, LEVEL_COLOR, eventsUrl, formatEventTime, mergeEvents, markEventsSeen,
} from '../data/events.js'

const REFRESH_MS = 5000

const LevelBadge = ({ level }) => (
  <span style={{
    display: 'inline-block', minWidth: 62, textAlign: 'center',
    fontSize: 10, fontWeight: 700, letterSpacing: '0.06em',
    padding: '2px 6px', border: `1.5px solid ${LEVEL_COLOR[level]}`, color: LEVEL_COLOR[level],
  }}>{(LEVEL_LABEL[level] ?? level).toUpperCase()}</span>
)

const EventRow = ({ event, open, onToggle }) => {
  const hasMore = event.path || event.details
  return (
    <div style={{ borderBottom: '1px solid var(--line-soft)', background: open ? 'var(--bg-2)' : 'transparent' }}>
      <div
        onClick={hasMore ? onToggle : undefined}
        style={{ display: 'grid', gridTemplateColumns: '78px 110px 92px 1fr', gap: 12, alignItems: 'baseline', padding: '7px 16px', cursor: hasMore ? 'pointer' : 'default' }}
      >
        <LevelBadge level={event.level} />
        <span title={new Date(event.ts).toLocaleString()} style={{ fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--ink-3)' }}>
          {formatEventTime(event.ts)}
        </span>
        <span style={{ fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--ink-2)' }}>{event.source}</span>
        <span style={{ fontSize: 12, color: 'var(--ink)', minWidth: 0 }}>
          {event.message}
          {event.path && !open && (
            <span style={{ display: 'block', fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {event.path}
            </span>
          )}
        </span>
      </div>
      {open && (
        <div style={{ padding: '0 16px 10px 310px', fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--ink-2)' }}>
          {event.path && <div style={{ wordBreak: 'break-all', marginBottom: 6 }}>{event.path}</div>}
          {event.details && (
            <pre style={{ margin: 0, padding: 8, background: 'var(--bg-1)', border: '1px solid var(--line)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {JSON.stringify(event.details, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

const EventsView = ({ onAddMusic }) => {
  const [level, setLevel] = React.useState(() => localStorage.getItem('gt:events:level') ?? 'info')
  const [source, setSource] = React.useState('')
  const [search, setSearch] = React.useState('')
  const [q, setQ] = React.useState('')
  const [sources, setSources] = React.useState([])
  const [events, setEvents] = React.useState([])
  const [hasMore, setHasMore] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [live, setLive] = React.useState(true)
  const [openId, setOpenId] = React.useState(null)

  const filters = React.useMemo(() => ({ level, source, q }), [level, source, q])

  React.useEffect(() => { localStorage.setItem('gt:events:level', level) }, [level])

  // Debounce typing in the search box
  React.useEffect(() => {
    const id = setTimeout(() => setQ(search), 300)
    return () => clearTimeout(id)
  }, [search])

  const loadSources = React.useCallback(() => {
    fetch('/api/events/sources').then(r => r.json()).then(d => setSources(d.sources ?? [])).catch(() => {})
  }, [])

  // First page whenever the filters change
  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    fetch(eventsUrl(filters))
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
      .then(d => {
        if (cancelled) return
        setEvents(d.events ?? [])
        setHasMore(!!d.hasMore)
        setError(null)
        if (d.events?.[0]) markEventsSeen(d.events[0].id)
      })
      .catch(e => { if (!cancelled) setError(e.message) })
      .finally(() => { if (!cancelled) setLoading(false) })
    loadSources()
    return () => { cancelled = true }
  }, [filters, loadSources])

  // Live: add newer events on top
  React.useEffect(() => {
    if (!live) return
    const id = setInterval(async () => {
      try {
        const d = await fetch(eventsUrl(filters)).then(r => r.json())
        setEvents(prev => mergeEvents(prev, d.events ?? []))
        if (d.events?.[0]) markEventsSeen(d.events[0].id)
      } catch { /* next tick */ }
    }, REFRESH_MS)
    return () => clearInterval(id)
  }, [live, filters])

  const loadMore = async () => {
    const oldest = events[events.length - 1]
    if (!oldest) return
    setLoading(true)
    try {
      const d = await fetch(eventsUrl(filters, oldest.id)).then(r => r.json())
      setEvents(prev => [...prev, ...(d.events ?? []).filter(e => !prev.some(p => p.id === e.id))])
      setHasMore(!!d.hasMore)
    } catch (e) { setError(e.message) } finally { setLoading(false) }
  }

  const clearLog = async () => {
    if (!window.confirm('Delete every event in the log?')) return
    const r = await fetch('/api/events', { method: 'DELETE' })
    if (!r.ok) { toast('Could not clear the event log', { tone: 'error' }); return }
    setEvents([])
    setHasMore(false)
    loadSources()
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--bg-0)' }}>
      <TopNav active="events" pendingCount={0} onAddMusic={onAddMusic} />

      <div style={{ padding: '16px 20px', borderBottom: '1.5px solid var(--line)', background: 'var(--bg-1)', flex: '0 0 auto' }}>
        <h1 style={{ margin: '0 0 12px', fontFamily: 'var(--f-display)', fontSize: 26 }}>EVENTS</h1>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <select className="field" value={level} onChange={e => setLevel(e.target.value)} title="Lowest level shown" style={{ width: 'auto', flex: '0 0 auto' }}>
            {LOG_LEVELS.map(l => <option key={l} value={l}>{LEVEL_LABEL[l]}{l === 'error' ? '' : ' and above'}</option>)}
          </select>
          <select className="field" value={source} onChange={e => setSource(e.target.value)} style={{ width: 'auto', flex: '0 0 auto' }}>
            <option value="">All sources</option>
            {sources.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <input className="field" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search messages and paths…" style={{ flex: '1 1 220px', minWidth: 160 }} />
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-2)', cursor: 'pointer' }}>
            <input type="checkbox" checked={live} onChange={e => setLive(e.target.checked)} /> Live
          </label>
          <button className="btn sm" onClick={clearLog}>Clear log</button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto' }}>
        {error && <div style={{ padding: 16, color: 'var(--pink)', fontSize: 12 }}>Could not load events: {error}</div>}
        {!error && !loading && events.length === 0 && (
          <div style={{ padding: 24, color: 'var(--ink-3)', fontSize: 12, fontFamily: 'var(--f-mono)' }}>
            No events{level !== 'debug' ? ` at ${LEVEL_LABEL[level].toLowerCase()} level or above` : ''}{source ? ` from ${source}` : ''}{q ? ` matching "${q}"` : ''}.
          </div>
        )}
        {events.map(e => (
          <EventRow key={e.id} event={e} open={openId === e.id} onToggle={() => setOpenId(id => id === e.id ? null : e.id)} />
        ))}
        {hasMore && (
          <div style={{ padding: 14, textAlign: 'center' }}>
            <button className="btn sm" onClick={loadMore} disabled={loading}>{loading ? 'Loading…' : 'Load older events'}</button>
          </div>
        )}
      </div>

      <StatusBar left={`Section: events · ${events.length} shown`} right={live ? 'Live' : 'Paused'} />
    </div>
  )
}

export default EventsView

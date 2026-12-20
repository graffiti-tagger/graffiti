import React from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { TopNav, StatusBar } from '../components/shell.jsx'
import { toast } from '../components/Toast.jsx'
import {
  LOG_LEVELS, LEVEL_LABEL, LEVEL_COLOR, eventsUrl, formatEventTime, mergeEvents, markEventsSeen, shortPath,
} from '../data/events.js'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import { pressable } from '../lib/a11y.js'
import { JobsPanel } from '../components/JobProgress.jsx'

const REFRESH_MS = 5000

const LevelBadge = ({ level, compact }) => (
  <span style={{
    display: 'inline-block', minWidth: compact ? 0 : 62, textAlign: 'center',
    fontSize: compact ? 9 : 10, fontWeight: 700, letterSpacing: '0.06em',
    padding: compact ? '1px 5px' : '2px 6px', border: `1.5px solid ${LEVEL_COLOR[level]}`, color: LEVEL_COLOR[level],
    background: `color-mix(in oklch, ${LEVEL_COLOR[level]} 12%, transparent)`,
  }}>{(LEVEL_LABEL[level] ?? level).toUpperCase()}</span>
)

const Details = ({ event, indent }) => (
  <div style={{ padding: indent ? '0 16px 10px 310px' : '0 12px 12px 15px', fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--ink-2)' }}>
    {event.path && <div style={{ wordBreak: 'break-all', marginBottom: 6 }}>{event.path}</div>}
    {event.details && (
      <pre style={{ margin: 0, padding: 8, background: 'var(--bg-1)', border: '1px solid var(--line)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowX: 'auto' }}>
        {JSON.stringify(event.details, null, 2)}
      </pre>
    )}
  </div>
)

// Desktop: one row per event in aligned columns
const EventRow = ({ event, open, onToggle }) => {
  const hasMore = event.path || event.details
  return (
    <div style={{ borderBottom: '1px solid var(--line-soft)', borderLeft: `3px solid ${LEVEL_COLOR[event.level]}`, background: open ? 'var(--bg-2)' : 'transparent' }}>
      <div
        {...(hasMore ? { ...pressable(onToggle), 'aria-expanded': open } : {})}
        style={{ display: 'grid', gridTemplateColumns: '78px 110px 92px 1fr', gap: 12, alignItems: 'baseline', padding: '7px 16px 7px 13px', cursor: hasMore ? 'pointer' : 'default' }}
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
      {open && <Details event={event} indent />}
    </div>
  )
}

// Phones: a card per event; level, source and time on top, the message full width
const EventCard = ({ event, open, onToggle }) => {
  const hasMore = event.path || event.details
  return (
    <div
      {...(hasMore ? { ...pressable(onToggle), 'aria-expanded': open } : {})}
      style={{
        margin: '8px 10px', background: open ? 'var(--bg-2)' : 'var(--bg-1)',
        border: '1.5px solid var(--line)', borderLeft: `4px solid ${LEVEL_COLOR[event.level]}`,
        cursor: hasMore ? 'pointer' : 'default',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px 0' }}>
        <LevelBadge level={event.level} compact />
        <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-3)', padding: '1px 5px', border: '1px solid var(--line)' }}>{event.source}</span>
        <span style={{ flex: 1 }} />
        <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)' }}>{formatEventTime(event.ts)}</span>
      </div>
      <div style={{ padding: '6px 12px 9px', fontSize: 13, lineHeight: 1.35, color: 'var(--ink)', overflowWrap: 'anywhere' }}>
        {event.message}
        {event.path && !open && (
          <div style={{ marginTop: 4, fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {shortPath(event.path)}
          </div>
        )}
      </div>
      {open && <Details event={event} />}
    </div>
  )
}

const EventsView = ({ onAddMusic }) => {
  const isMobile = useIsMobile()
  const navigate = useNavigate()
  const fromHealth = useLocation().state?.from === 'health'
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

      {/* The event log is part of Settings; opened from Health, it leads back there */}
      <button
        onClick={() => navigate(fromHealth ? '/health' : '/settings')}
        style={{
          display: 'block', width: '100%', padding: isMobile ? '10px 16px' : '8px 20px', textAlign: 'left',
          background: 'var(--bg-1)', border: 'none', borderBottom: '1.5px solid var(--line)',
          color: 'var(--ink-2)', fontSize: 13, cursor: 'pointer', flex: '0 0 auto',
        }}
      >{fromHealth ? '← Back to Health' : '← Settings'}</button>

      <div style={{ padding: isMobile ? '12px 12px 10px' : '16px 20px', borderBottom: '1.5px solid var(--line)', background: 'var(--bg-1)', flex: '0 0 auto' }}>
        <h1 style={{ margin: isMobile ? '0 0 10px' : '0 0 12px', fontFamily: 'var(--f-display)', fontSize: isMobile ? 22 : 26 }}>EVENTS</h1>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: isMobile ? 8 : 10, alignItems: 'center' }}>
          <select className="field" aria-label="Lowest level shown" value={level} onChange={e => setLevel(e.target.value)} title="Lowest level shown"
            style={isMobile ? { flex: '1 1 0', minWidth: 0, width: 'auto' } : { width: 'auto', flex: '0 0 auto' }}>
            {LOG_LEVELS.map(l => <option key={l} value={l}>{LEVEL_LABEL[l]}{l === 'error' ? '' : isMobile ? '+' : ' and above'}</option>)}
          </select>
          <select className="field" aria-label="Source" value={source} onChange={e => setSource(e.target.value)}
            style={isMobile ? { flex: '1 1 0', minWidth: 0, width: 'auto' } : { width: 'auto', flex: '0 0 auto' }}>
            <option value="">All sources</option>
            {sources.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <input className="field" aria-label="Search events" value={search} onChange={e => setSearch(e.target.value)} placeholder={isMobile ? 'Search…' : 'Search messages and paths…'}
            style={isMobile ? { flex: '1 1 100%', minWidth: 0 } : { flex: '1 1 220px', minWidth: 160 }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginLeft: isMobile ? 0 : undefined, flex: isMobile ? '1 1 100%' : '0 0 auto' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-2)', cursor: 'pointer' }}>
              <input type="checkbox" checked={live} onChange={e => setLive(e.target.checked)} /> Live
            </label>
            {isMobile && <span style={{ flex: 1 }} />}
            <button className="btn sm" onClick={clearLog}>Clear log</button>
          </div>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto' }}>
        {/* Jobs running now (and just finished): their outcome lands in the log below */}
        <JobsPanel style={{ margin: isMobile ? '10px 12px 0' : '12px 20px 0' }} />
        {error && <div style={{ padding: 16, color: 'var(--pink)', fontSize: 12 }}>Could not load events: {error}</div>}
        {!error && !loading && events.length === 0 && (
          <div style={{ padding: 24, color: 'var(--ink-3)', fontSize: 12, fontFamily: 'var(--f-mono)' }}>
            No events{level !== 'debug' ? ` at ${LEVEL_LABEL[level].toLowerCase()} level or above` : ''}{source ? ` from ${source}` : ''}{q ? ` matching "${q}"` : ''}.
          </div>
        )}
        {events.map(e => {
          const Row = isMobile ? EventCard : EventRow
          return <Row key={e.id} event={e} open={openId === e.id} onToggle={() => setOpenId(id => id === e.id ? null : e.id)} />
        })}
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

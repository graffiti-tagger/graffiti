import { Link } from 'react-router-dom'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import { useAppVersion } from '../hooks/useAppVersion.js'
import { useEventMarker } from '../hooks/useEventMarker.js'
import { navItems } from './navItems.js'
import { useHealthCount } from '../hooks/useHealthCount.js'
import { JobIndicator } from './JobProgress.jsx'

export const Marker = ({ tone }) => tone ? (
  <span role="img" aria-label={markerLabel(tone)} title={markerLabel(tone)} style={{
    display: 'inline-block', width: 7, height: 7, borderRadius: '50%', marginLeft: 6, verticalAlign: 'middle',
    background: tone === 'error' ? 'var(--pink)' : 'var(--yellow)',
  }} />
) : null

function markerLabel(tone) {
  return tone === 'error' ? 'New errors in the event log' : 'New warnings in the event log'
}

export const Wordmark = ({ size = 22, tilt = -2 }) => (
  <span className="wordmark" style={{ fontSize: size, transform: `rotate(${tilt}deg)`, lineHeight: 1 }}>
    Graffiti<span style={{ color: "var(--green)", marginLeft: 4 }}>Tagger</span>
  </span>
)

export const SprayCan = ({ size = 22 }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <rect x="9" y="11" width="14" height="18" rx="1" fill="var(--bg-3)" stroke="var(--ink)" strokeWidth="1.5"/>
    <rect x="11" y="6" width="10" height="4" fill="var(--ink-2)" stroke="var(--ink)" strokeWidth="1.5"/>
    <rect x="13" y="3" width="6" height="3" fill="var(--pink)" stroke="var(--ink)" strokeWidth="1.5"/>
    <rect x="11" y="15" width="10" height="3" fill="var(--green)"/>
  </svg>
)

// Albums with issues, on the Health nav item: a yellow dot like the Settings
// marker. The count is in its label for screen readers and on hover.
const Badge = ({ count }) => {
  if (!count) return null
  const label = `${count} album${count !== 1 ? 's' : ''} with issues`
  return (
    <span role="img" aria-label={label} title={label} style={{
      display: 'inline-block', width: 7, height: 7, borderRadius: '50%', marginLeft: 6, verticalAlign: 'middle',
      background: 'var(--yellow)',
    }} />
  )
}

// Line icons for the phone tab bar
const TAB_ICONS = {
  dashboard: <><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /></>,
  tree: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="2.5" /></>,
  grid: <><rect x="3" y="4" width="18" height="16" /><path d="M3 9h18M3 14h18M9 4v16" /></>,
  health: <path d="M2 12h5l2-5 4 10 2-5h7" />,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" /></>,
}

// Phone: the main nav as a bottom tab bar. Rendered once by App, below every page.
export const BottomTabBar = ({ active }) => {
  const eventMarker = useEventMarker()
  const healthCount = useHealthCount()
  const items = navItems(active, eventMarker, healthCount)
  return (
    <nav aria-label="Main" style={{
      flex: '0 0 auto', display: 'flex', background: 'var(--bg-1)', borderTop: '1.5px solid var(--line)',
      paddingBottom: 'env(safe-area-inset-bottom)',
    }}>
      {items.map(it => (
        <Link key={it.id} to={it.path} className="plain" aria-current={it.active ? 'page' : undefined} style={{
          flex: 1, minWidth: 0, minHeight: 56, position: 'relative',
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3,
          color: it.active ? 'var(--green)' : 'var(--ink-3)', fontSize: 11, fontWeight: 600, textDecoration: 'none',
        }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">{TAB_ICONS[it.id]}</svg>
          <span>{it.label}<Badge count={it.badge} /><Marker tone={it.marker} /></span>
        </Link>
      ))}
    </nav>
  )
}

export const TopNav = ({ active, pendingCount = 0, onCommit, onAddMusic }) => {
  const isMobile = useIsMobile()
  const eventMarker = useEventMarker()
  const healthCount = useHealthCount()

  // Phones: the nav is the bottom tab bar; the top bar keeps + Add (and Commit)
  if (isMobile) {
    return (
      <div style={{
        height: 52, padding: '0 14px',
        display: 'flex', alignItems: 'center', gap: 10,
        background: 'var(--bg-1)',
        borderBottom: '1.5px solid var(--line)',
        flex: '0 0 auto',
      }}>
        <SprayCan size={20} />
        <Wordmark size={17} />
        <span style={{ flex: 1 }} />
        <JobIndicator />
        {pendingCount > 0 && (
          <button className="btn sm" onClick={onCommit} style={{ fontSize: 12, padding: '4px 10px' }}>
            Commit ({pendingCount})
          </button>
        )}
        <button className="btn primary sm" onClick={onAddMusic} aria-label="Add music" style={{ fontSize: 12, padding: '4px 12px' }}>
          + Add
        </button>
      </div>
    )
  }

  const items = navItems(active, eventMarker, healthCount)

  return (
    <div style={{
      height: 52, padding: "0 18px",
      display: "flex", alignItems: "center", gap: 18,
      background: "var(--bg-1)",
      borderBottom: "1.5px solid var(--line)",
      flex: "0 0 auto",
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <SprayCan />
        <Wordmark size={22} tilt={-2} />
      </div>
      <div style={{ width: 1, height: 24, background: "var(--line)" }} />
      <nav aria-label="Main" style={{ display: "flex", gap: 2 }}>
        {items.map(it => (
          <Link key={it.id} to={it.path} className="plain" aria-current={it.active ? 'page' : undefined} style={{
            display: "inline-flex", alignItems: "center", minHeight: 24,
            padding: "6px 12px",
            fontSize: 12, fontWeight: it.active ? 700 : 500,
            background: it.active ? "var(--green)" : "transparent",
            color: it.active ? "oklch(0.15 0 0)" : "var(--ink-2)",
            border: it.active ? "1.5px solid var(--ink)" : "1.5px solid transparent",
            boxShadow: it.active ? "2px 2px 0 var(--pink)" : "none",
            cursor: "pointer",
          }}>{it.label}<Badge count={it.badge} /><Marker tone={it.marker} /></Link>
        ))}
      </nav>
      <div style={{ flex: 1 }} />
      <JobIndicator />
      <button className="btn primary sm" onClick={onAddMusic} style={{ fontSize: 11, padding: '4px 12px' }}>
        + Add Music
      </button>
      {pendingCount > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span className="sticker pink" style={{ fontSize: 11 }}>● {pendingCount} PENDING</span>
          <button className="btn primary sm" onClick={onCommit}>COMMIT CHANGES</button>
        </div>
      )}
    </div>
  )
}

export const StatusBar = ({ left, right }) => {
  const isMobile = useIsMobile()
  const version = useAppVersion()
  if (isMobile) return null
  return (
    <div style={{
      height: 26, padding: "0 14px",
      background: "var(--bg-1)",
      borderTop: "1.5px solid var(--line)",
      display: "flex", alignItems: "center", gap: 14,
      fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--ink-3)",
      flex: "0 0 auto",
    }}>
      <span><span style={{ color: "var(--green)" }}>●</span> ready</span>
      {version && (
        <>
          <span style={{ color: "var(--ink-4)" }}>│</span>
          <span title="Graffiti Tagger version">{version}</span>
        </>
      )}
      <span style={{ color: "var(--ink-4)" }}>│</span>
      <span>{left}</span>
      <span style={{ flex: 1 }} />
      <span>{right}</span>
    </div>
  )
}

export const Pill = ({ children, accent }) => {
  const c = accent === "green" ? "var(--green)" : accent === "cyan" ? "var(--cyan)" : accent === "pink" ? "var(--pink)" : accent === "yellow" ? "var(--yellow)" : "var(--ink-3)"
  return (
    <span style={{
      fontSize: 10, fontWeight: 700, letterSpacing: "0.04em",
      color: c, border: `1px solid ${c}`,
      padding: "1px 6px",
      display: "inline-block",
    }}>{children}</span>
  )
}

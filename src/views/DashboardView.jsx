import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { TopNav, StatusBar } from '../components/shell.jsx'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import { getJSON, errorMessage } from '../lib/api.js'
import { issueLabel } from '../data/health.js'
import { TAG_BY_KEY, useTagSchemaVersion } from '../data/tags.js'
import {
  formatCount, compactBytes, compactHours, formatShares, sharePercent,
  artistLink, genreLink, decadeLink, healthIssueLink, albumHealth,
} from './dashboard.js'

function splitArtists(albumartist) {
  if (!albumartist) return [albumartist]
  const parts = albumartist.split(/;(?! )/).map(s => s.trim()).filter(Boolean)
  return parts.length > 0 ? parts : [albumartist]
}

const FMT_COLOR = {
  FLAC: 'var(--green)',
  MP3:  'var(--pink)',
  M4A:  'var(--cyan)',
  OGG:  'var(--yellow)',
  M4B:  'var(--orange)',
}
const GENRE_COLORS = [
  'var(--pink)', 'var(--green)', 'var(--cyan)',
  'var(--yellow)', 'var(--orange)', 'var(--ink-3)',
]

function fmtDur(secs) {
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}
function fmtBytes(b) {
  if (!b) return '—'
  return b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(0)} MB`
}
function fmtAge(unixSecs) {
  if (!unixSecs) return ''
  const days = Math.floor((Date.now() / 1000 - unixSecs) / 86400)
  if (days === 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days}d ago`
  if (days < 365) return `${Math.floor(days / 30)}mo ago`
  return `${Math.floor(days / 365)}y ago`
}

function ArtImg({ path, album, size, style = {} }) {
  const [ok, setOk] = React.useState(null)
  return (
    <div style={{ width: size, height: size, flexShrink: 0, overflow: 'hidden', background: 'var(--bg-3)', position: 'relative', ...style }}>
      <img
        src={`/api/art?path=${encodeURIComponent(path)}`}
        onLoad={() => setOk(true)}
        onError={() => setOk(false)}
        style={{ width: '100%', height: '100%', objectFit: 'cover', display: ok ? 'block' : 'none' }}
        alt=""
      />
      {ok === false && (
        <div style={{
          position: 'absolute', inset: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontFamily: 'var(--f-display)', fontSize: 10, color: 'var(--ink-4)',
          textTransform: 'uppercase', textAlign: 'center', padding: 4, lineHeight: 1.1,
        }}>{album}</div>
      )}
    </div>
  )
}

// Share of the library per format: a thin segmented bar (by size or by
// tracks) over one compact row per format. The rows name each format, so
// they carry the swatch and no separate legend is needed.
function FormatShare({ formats }) {
  const [by, setBy] = React.useState('bytes')
  const hasBytes = formats.some(f => f.bytes > 0)
  const measure = hasBytes ? by : 'count'
  const shares = formatShares(formats, measure)
  const total = shares.reduce((a, s) => a + s.value, 0)
  const unit = measure === 'bytes' ? 'size' : 'tracks'
  const describe = s => `${s.fmt} ${sharePercent(s.value, total)}`
  return (
    <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      {hasBytes && (
        <div role="group" aria-label="Share by" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--ink-3)' }}>
          <span>Share by</span>
          {[['bytes', 'Size'], ['count', 'Tracks']].map(([v, text]) => (
            <button key={v} type="button" className="btn sm" aria-pressed={by === v} onClick={() => setBy(v)}
              style={by === v ? { background: 'var(--ink)', color: 'var(--bg-0)', borderColor: 'var(--ink)' } : undefined}>{text}</button>
          ))}
        </div>
      )}
      <div role="img" aria-label={`Share by ${unit}: ${shares.map(describe).join(', ')}`}
        style={{ display: 'flex', gap: 2, height: 8 }}>
        {shares.filter(s => s.value > 0).map(s => (
          <div key={s.fmt} title={describe(s)} style={{
            flex: `${s.value} 0 0`, minWidth: 4, borderRadius: 4, background: FMT_COLOR[s.fmt] || 'var(--ink-4)',
          }} />
        ))}
      </div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {formats.map((f, i) => (
          <li key={f.fmt} style={{
            display: 'grid', gridTemplateColumns: '8px minmax(0, 1fr) auto', alignItems: 'center', gap: 8,
            padding: '5px 0', borderTop: '1px solid var(--line-soft)', fontSize: 12, whiteSpace: 'nowrap',
          }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: FMT_COLOR[f.fmt] || 'var(--ink-4)' }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--ink-3)' }}>
              <span style={{ fontWeight: 700, color: 'var(--ink)' }}>{f.fmt}</span>
              {` · ${formatCount(f.count)} track${f.count !== 1 ? 's' : ''} · ${compactHours(f.secs)}`}
              {f.bytes > 0 && ` · ${compactBytes(f.bytes)}`}
            </span>
            <span className="mono" style={{ color: 'var(--ink-3)', fontVariantNumeric: 'tabular-nums', minWidth: '4ch', textAlign: 'right' }}>
              {sharePercent(shares[i].value, total)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

// A list row: swatch, name, then count and percent in their own right-aligned
// columns, so single- and double-digit percents line up
const LIST_ROW = { display: 'grid', gridTemplateColumns: '8px minmax(0, 1fr) auto 4ch', alignItems: 'center', gap: 8, padding: '4px 0', fontSize: 12 }
const NUM = { fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--ink-3)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }

// Albums healthy against albums with issues, and the issues that affect the
// most albums; the numbers come from health-summary, as on the Health page
function HealthCard({ health, healthError }) {
  useTagSchemaVersion()
  if (!health) {
    return <div style={{ padding: '14px', fontSize: 12, color: healthError ? 'var(--pink)' : 'var(--ink-4)' }}>{healthError ? `Could not load health: ${healthError}` : 'Loading…'}</div>
  }
  const h = albumHealth(health)
  const top = (health.issues ?? []).slice(0, 4)
  const more = (health.issues ?? []).length - top.length
  return (
    <div style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: 'var(--f-display)', fontSize: 32, lineHeight: 1, color: h.withIssues ? 'var(--ink)' : 'var(--green)' }}>
          {h.percent === null ? '–' : `${h.percent}%`}
        </span>
        <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>of albums pass every check</span>
      </div>
      {h.total > 0 && (
        <div role="img" aria-label={`${formatCount(h.healthy)} albums healthy, ${formatCount(h.withIssues)} with issues`} style={{ display: 'flex', gap: 2, height: 8 }}>
          {h.healthy > 0 && <div title={`${formatCount(h.healthy)} healthy`} style={{ flex: `${h.healthy} 0 0`, minWidth: 4, borderRadius: 4, background: 'var(--green)' }} />}
          {h.withIssues > 0 && <div title={`${formatCount(h.withIssues)} with issues`} style={{ flex: `${h.withIssues} 0 0`, minWidth: 4, borderRadius: 4, background: 'var(--yellow)' }} />}
        </div>
      )}
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--ink-3)' }}>
        <span><span aria-hidden="true" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: 'var(--green)', marginRight: 6 }} />{formatCount(h.healthy)} healthy</span>
        {h.withIssues > 0
          ? <Link to="/health" style={{ color: 'var(--yellow)' }}>
              <span aria-hidden="true" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: 'var(--yellow)', marginRight: 6 }} />
              {formatCount(h.withIssues)} album{h.withIssues !== 1 ? 's' : ''} need attention
            </Link>
          : <span style={{ color: 'var(--green)' }}>Nothing needs attention</span>}
      </div>
      {top.length > 0 && (
        <ul aria-label="Issues by type" style={{ listStyle: 'none', margin: 0, padding: 0, borderTop: '1px solid var(--line-soft)' }}>
          {top.map(i => (
            <li key={i.key}>
              <Link to={healthIssueLink(i.key)} className="plain dash-row" style={{ ...LIST_ROW, gridTemplateColumns: 'minmax(0, 1fr) auto', padding: '7px 0', borderBottom: '1px solid var(--line-soft)' }}>
                <span style={{ color: 'var(--ink)', textDecoration: 'underline', textDecorationColor: 'var(--line)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{issueLabel(i, TAG_BY_KEY)}</span>
                <span style={NUM}>{formatCount(i.albums)} album{i.albums !== 1 ? 's' : ''}</span>
              </Link>
            </li>
          ))}
          {more > 0 && <li style={{ paddingTop: 7, fontSize: 11, color: 'var(--ink-4)' }}><Link to="/health" style={{ color: 'var(--ink-3)' }}>{more} more issue type{more !== 1 ? 's' : ''}</Link></li>}
        </ul>
      )}
    </div>
  )
}

function StatBlock({ label, value, accent, compact = false }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <div style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)', letterSpacing: '0.08em', textTransform: 'uppercase' }}>{label}</div>
      <div style={{
        fontFamily: 'var(--f-display)', fontSize: compact ? 24 : 30, lineHeight: 1, color: accent || 'var(--ink)',
        letterSpacing: '-0.01em', overflowWrap: 'anywhere',
      }}>{value}</div>
    </div>
  )
}

export default function DashboardView({ onAddMusic }) {
  const navigate = useNavigate()
  const isMobile = useIsMobile()
  const [stats, setStats] = React.useState(null)
  const [libraryPath, setLibraryPath] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState(null)
  const [health, setHealth] = React.useState(null)
  const [healthError, setHealthError] = React.useState(null)

  // Totals, top lists and the worst albums, summed up by the server
  const load = React.useCallback(() => {
    setLoading(true)
    setLoadError(null)
    getJSON('/api/library/stats')
      .then(data => {
        if (typeof data?.tracks !== 'number') throw new Error('Unexpected response from /api/library/stats')
        setStats(data.tracks > 0 ? data : null)
        setLibraryPath(data.libraryPath ?? '')
      })
      .catch(e => setLoadError(errorMessage(e)))
      .finally(() => setLoading(false))
    setHealthError(null)
    getJSON('/api/library/health-summary?issues=1')
      .then(setHealth)
      .catch(e => setHealthError(errorMessage(e)))
  }, [])

  React.useEffect(() => { load() }, [load])

  const bgUrls = stats?.artPaths.map(path => `/api/art?path=${encodeURIComponent(path)}`) ?? []
  const maxArtistSecs = stats?.topArtists[0]?.secs || 1
  const maxDecadeCount = stats ? Math.max(...stats.decades.map(d => d.count)) : 1
  const fmtCount = stats?.formats.length ?? 0
  const otherGenreTracks = stats ? stats.tracks - stats.topGenres.reduce((a, g) => a + g.count, 0) : 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--bg-0)' }}>
      <TopNav active="dashboard" onAddMusic={onAddMusic} />

      <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>

        {/* ── Hero ── */}
        <div style={{ position: 'relative', overflow: 'hidden', background: 'var(--bg-1)', borderBottom: '1.5px solid var(--line)' }}>
          {/* Background art strip */}
          <div style={{
            position: 'absolute', inset: 0, display: 'flex',
            alignItems: 'stretch', pointerEvents: 'none', zIndex: 0,
          }}>
            {bgUrls.map((url, i) => (
              <img
                key={i} src={url} alt=""
                style={{ flex: 1, objectFit: 'cover', opacity: 0.10, filter: 'blur(1px) saturate(0.6)' }}
                onError={e => { e.target.style.display = 'none' }}
              />
            ))}
            <div style={{
              position: 'absolute', inset: 0,
              background: 'linear-gradient(to right, var(--bg-1) 0%, oklch(0.17 0.01 270 / 0.7) 30%, oklch(0.17 0.01 270 / 0.7) 70%, var(--bg-1) 100%)',
            }} />
            <div style={{
              position: 'absolute', inset: 0,
              background: 'linear-gradient(to bottom, transparent 40%, var(--bg-1) 100%)',
            }} />
          </div>

          {/* Hero content */}
          <div style={{ position: 'relative', zIndex: 1, padding: isMobile ? '16px 14px' : '24px 28px 20px' }}>
            {/* Stats strip */}
            {stats && (() => {
              // Phones: a 3-column grid (3 + 2) so no stat ends up alone on a row; no dividers
              const divider = !isMobile && <div style={{ width: 1, height: 40, background: 'var(--line)', alignSelf: 'center' }} />
              return (
                <div style={isMobile
                  ? { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '14px 16px', alignItems: 'end' }
                  : { display: 'flex', gap: 32, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                  <StatBlock label="Artists" value={stats.artists} accent="var(--ink)" compact={isMobile} />
                  {divider}
                  <StatBlock label="Albums" value={stats.albums} accent="var(--ink)" compact={isMobile} />
                  {divider}
                  <StatBlock label="Tracks" value={stats.tracks} accent="var(--ink)" compact={isMobile} />
                  {divider}
                  <StatBlock label="Total Runtime" value={fmtDur(stats.totalSecs)} accent="var(--yellow)" compact={isMobile} />
                  {stats.totalBytes > 0 && <>
                    {divider}
                    <StatBlock label="On Disk" value={fmtBytes(stats.totalBytes)} accent="var(--pink)" compact={isMobile} />
                  </>}
                </div>
              )
            })()}
            {loading && (
              <div style={{ fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--ink-4)' }}>Loading library…</div>
            )}
          </div>
        </div>

        {stats && (
          <div style={{ padding: isMobile ? '12px' : '20px 28px', display: 'flex', flexDirection: 'column', gap: isMobile ? 12 : 20 }}>

            {/* ── Main two-column grid ── */}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 360px', gap: isMobile ? 12 : 20, alignItems: 'start' }}>

              {/* Left: Top Artists */}
              <div className="panel">
                <div className="panel-hd"><span className="title">Top Artists by Runtime</span></div>
                <div style={{ padding: '8px 0' }}>
                  {stats.topArtists.map((a, i) => (
                    <Link key={a.name} to={artistLink(a.name)} className="plain dash-row" style={{
                      display: 'flex', alignItems: 'center', gap: 12,
                      padding: '7px 14px',
                      borderBottom: i < stats.topArtists.length - 1 ? '1px solid var(--line-soft)' : 'none',
                    }}>
                      <span aria-hidden="true" style={{ fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--ink-4)', width: 20, textAlign: 'right' }}>
                        {String(i + 1).padStart(2, '0')}
                      </span>
                      <ArtImg path={a.path} album={a.name} size={36} />
                      <span style={{ flex: 1, fontSize: 12, fontWeight: 600, color: 'var(--ink)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {a.name}
                      </span>
                      {!isMobile && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 180px' }}>
                          <div aria-hidden="true" style={{ flex: 1, height: 3, background: 'var(--bg-3)', position: 'relative' }}>
                            <div style={{
                              position: 'absolute', left: 0, top: 0, bottom: 0,
                              width: `${(a.secs / maxArtistSecs) * 100}%`,
                              background: i === 0 ? 'var(--pink)' : i === 1 ? 'var(--green)' : 'var(--cyan)',
                              transition: 'width 0.4s',
                            }} />
                          </div>
                          <span style={{ ...NUM, width: 56 }}>
                            {fmtDur(a.secs)}
                          </span>
                        </div>
                      )}
                      <span style={{ ...NUM, fontSize: isMobile ? 11 : 10, color: isMobile ? 'var(--ink-3)' : 'var(--ink-4)', whiteSpace: 'nowrap' }}>
                        {isMobile ? fmtDur(a.secs) : `${formatCount(a.count)} ${a.count === 1 ? 'track' : 'tracks'}`}
                      </span>
                    </Link>
                  ))}
                </div>
              </div>

              {/* Right column */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>

                {/* By Format */}
                <div className="panel">
                  <div className="panel-hd"><span className="title">By Format</span>
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)' }}>
                      {fmtCount} format{fmtCount !== 1 ? 's' : ''} in use
                    </span>
                  </div>
                  <FormatShare formats={stats.formats} />
                </div>

                {/* Genres: each opens the Grid filtered to it */}
                <div className="panel">
                  <div className="panel-hd"><span className="title">Genres</span>
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)' }}>Tracks</span>
                  </div>
                  <ul style={{ listStyle: 'none', margin: 0, padding: '8px 14px' }}>
                    {stats.topGenres.map(({ genre: name, count }, i) => (
                      <li key={name}>
                        <Link to={genreLink(name)} className="plain dash-row" style={LIST_ROW}>
                          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: GENRE_COLORS[i] }} />
                          <span style={{ color: 'var(--ink-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
                          <span style={NUM}>{formatCount(count)}</span>
                          <span style={NUM}>{sharePercent(count, stats.tracks)}</span>
                        </Link>
                      </li>
                    ))}
                    {otherGenreTracks > 0 && (
                      <li style={LIST_ROW}>
                        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--bg-3)' }} />
                        <span style={{ color: 'var(--ink-4)' }}>Other</span>
                        <span style={NUM}>{formatCount(otherGenreTracks)}</span>
                        <span style={NUM}>{sharePercent(otherGenreTracks, stats.tracks)}</span>
                      </li>
                    )}
                  </ul>
                </div>

              </div>
            </div>

            {/* ── Recently Added ── */}
            <div className="panel">
              <div className="panel-hd">
                <span className="title">Recently Added</span>
                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)' }}>
                  {stats.albums} of {stats.albums} albums
                </span>
              </div>
              <div style={{ padding: '14px', display: 'flex', gap: 14, overflowX: 'auto' }}>
                {stats.recentAlbums.map((t, i) => {
                  const year = t.date ? t.date.slice(0, 4) : null
                  return (
                    <Link key={i} className="plain" style={{ display: 'block', flexShrink: 0, width: isMobile ? 110 : 140 }} to={`/tree?artist=${encodeURIComponent(splitArtists(t.albumartist || t.artist)[0])}&album=${encodeURIComponent(t.album)}`}>
                      <div style={{ position: 'relative' }}>
                        <ArtImg path={t.path} album={t.album} size={isMobile ? 110 : 140} style={{ border: '1.5px solid var(--line)' }} />
                      </div>
                      <div style={{ marginTop: 8 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.album || 'Unknown Album'}
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--ink-3)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.albumartist || t.artist}
                        </div>
                        <div style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)', marginTop: 2 }}>
                          {year}{year ? ' · ' : ''}{fmtAge(t.first_seen)}
                        </div>
                      </div>
                    </Link>
                  )
                })}
              </div>
            </div>

            {/* ── Bottom row ── */}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: isMobile ? 12 : 20, alignItems: 'start' }}>

              {/* Catalog by Decade */}
              <div className="panel">
                <div className="panel-hd"><span className="title">Catalog by Decade</span>
                  <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--ink-4)' }}>Album release years</span>
                </div>
                <div style={{ padding: '16px 14px' }}>
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: isMobile ? 4 : 10, height: 80 }}>
                    {stats.decades.map(({ decade, count }) => (
                      <Link key={decade} to={decadeLink(decade)} className="plain dash-row"
                        aria-label={`${decade}s: ${formatCount(count)} tracks. Open in Grid`}
                        style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, height: '100%', justifyContent: 'flex-end' }}>
                        <span style={{ ...NUM, fontSize: 9, color: 'var(--ink-4)', textAlign: 'center' }}>{formatCount(count)}</span>
                        <div style={{
                          width: '100%',
                          height: `${(count / maxDecadeCount) * 56}px`,
                          minHeight: 2,
                          borderRadius: '4px 4px 0 0',
                          background: 'var(--green)',
                          opacity: 0.7 + (count / maxDecadeCount) * 0.3,
                        }} />
                        <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--ink-3)' }}>{decade}s</span>
                      </Link>
                    ))}
                  </div>
                </div>
              </div>

              {/* Health lives on its own page; this sums it up and links there */}
              <div className="panel">
                <div className="panel-hd"><span className="title">Library Health</span></div>
                <HealthCard health={health} healthError={healthError} />
              </div>

            </div>
          </div>
        )}

        {!loading && loadError && (
          <div role="alert" style={{ padding: 40, textAlign: 'center', color: 'var(--ink-3)' }}>
            <div style={{ fontFamily: 'var(--f-display)', fontSize: 24, marginBottom: 12, color: 'var(--pink)' }}>COULD NOT LOAD LIBRARY</div>
            <div style={{ fontSize: 13, marginBottom: 20 }}>{loadError}</div>
            <button className="btn primary" onClick={load}>Retry</button>
          </div>
        )}

        {!loading && !loadError && !stats && (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-3)' }}>
            <div style={{ fontFamily: 'var(--f-display)', fontSize: 24, marginBottom: 12 }}>LIBRARY EMPTY</div>
            <div style={{ fontSize: 13, marginBottom: 20 }}>Configure a library path in Settings, then scan.</div>
            <button className="btn primary" onClick={() => navigate('/settings')}>Open Settings</button>
          </div>
        )}
      </div>

      <StatusBar
        left={stats ? `${stats.artists} artists · ${stats.albums} albums · ${stats.tracks} tracks · ${fmtDur(stats.totalSecs)}` : loadError ? 'Library failed to load' : 'No library'}
        right={libraryPath || ''}
      />

    </div>
  )
}

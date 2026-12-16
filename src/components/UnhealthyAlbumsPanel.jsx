import React from 'react'
import BatchRefetchDialog from './BatchRefetchDialog.jsx'

const healthColor = score => score === 100 ? 'var(--green)' : score >= 71 ? 'var(--yellow)' : 'var(--pink)'
const albumKey = album => `${album.albumartist || ''}\u0000${album.album || ''}`

export default function UnhealthyAlbumsPanel() {
  const [albums, setAlbums] = React.useState([])
  const [tracks, setTracks] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState(null)
  const [dialogPaths, setDialogPaths] = React.useState(null)

  const refresh = React.useCallback(() => {
    setLoading(true)
    Promise.all([
      fetch('/api/library/albums?unhealthy=1').then(r => {
        if (!r.ok) throw new Error(`Albums request failed (${r.status})`)
        return r.json()
      }),
      fetch('/api/library/tracks').then(r => {
        if (!r.ok) throw new Error(`Tracks request failed (${r.status})`)
        return r.json()
      }),
    ]).then(([albumData, trackData]) => {
      setAlbums(albumData.albums ?? [])
      setTracks(trackData.tracks ?? [])
      setError(null)
    }).catch(e => setError(e.message)).finally(() => setLoading(false))
  }, [])

  React.useEffect(() => {
    refresh()
    const listener = () => refresh()
    window.addEventListener('gt:library-refresh', listener)
    return () => window.removeEventListener('gt:library-refresh', listener)
  }, [refresh])


  const pathsFor = album => tracks.filter(t =>
    (t.albumartist || t.artist || 'Unknown Artist') === (album.albumartist || 'Unknown Artist') &&
    (t.album || 'Unknown Album') === (album.album || 'Unknown Album')
  ).map(t => t.path).filter(Boolean)

  return (
    <>
      <div style={{ padding: '12px 18px', color: 'var(--ink-3)', fontSize: 12 }}>
        {loading ? 'Loading unhealthy albums…' : error ? error : `${albums.length} albums below full health`}
      </div>
      {!loading && !error && (
        <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
          <thead>
            <tr style={{ background: 'var(--bg-1)', position: 'sticky', top: 0 }}>
              {['Cover', 'Album', 'Artist', 'Year', 'Health', 'Tracks', 'Missing tags', ''].map(label =>
                <th key={label} style={{ textAlign: label === 'Health' || label === 'Tracks' ? 'center' : 'left', padding: '8px 10px', borderBottom: '1.5px solid var(--line)', fontSize: 10, color: 'var(--ink-3)', textTransform: 'uppercase' }}>{label}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {albums.map((album, i) => {
              const paths = pathsFor(album)
              const missing = [
                album.missing_cover > 0 && `cover ${album.missing_cover}`,
                album.missing_duration > 0 && `duration ${album.missing_duration}`,
                album.missing_genre > 0 && `genre ${album.missing_genre}`,
                album.missing_tracknumber > 0 && `track# ${album.missing_tracknumber}`,
                album.missing_discnumber > 0 && `disc# ${album.missing_discnumber}`,
              ].filter(Boolean)
              return (
                <tr key={albumKey(album)} style={{ background: i % 2 ? 'var(--bg-0)' : 'transparent' }}>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--line-soft)', width: 56 }}>
                    {paths[0] && album.missing_cover < album.n_tracks
                      ? <img src={`/api/art?path=${encodeURIComponent(paths[0])}`} alt="" style={{ width: 40, height: 40, objectFit: 'cover' }} />
                      : <span title="Cover art missing" style={{ color: 'var(--ink-4)', fontSize: 10 }}>No art</span>}
                  </td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)', fontWeight: 600 }}>{album.album || 'Unknown Album'}</td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)' }}>{album.albumartist || 'Unknown Artist'}</td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)', color: 'var(--ink-3)' }}>{album.date?.slice(0, 4) || '—'}</td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)', textAlign: 'center' }}>
                    <span style={{ color: healthColor(album.health_score), border: `1px solid ${healthColor(album.health_score)}`, padding: '1px 6px', fontFamily: 'var(--f-mono)', fontSize: 11 }}>{album.health_score}%</span>
                  </td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)', textAlign: 'center', fontFamily: 'var(--f-mono)' }}>{album.n_tracks}</td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)', color: missing.length ? 'var(--yellow)' : 'var(--ink-3)', fontSize: 10 }}>{missing.length ? missing.join(' · ') : '—'}</td>
                  <td style={{ padding: '6px 10px', borderBottom: '1px solid var(--line-soft)' }}>
                    <button className="btn sm" disabled={!paths.length} onClick={() => setDialogPaths(paths)}>↻ Refetch</button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {dialogPaths && <BatchRefetchDialog paths={dialogPaths} onClose={() => setDialogPaths(null)} onComplete={refresh} />}
    </>
  )
}

import React from 'react'

/**
 * An album's cover, read from one of its tracks (artPath), or a sprayed
 * placeholder with the album's name. `version` changes the URL after the
 * art is edited, so the new art shows.
 */
export default function AlbumArt({ artPath, name, size, version = 0, onOpen, label }) {
  const [loaded, setLoaded] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const url = artPath ? `/api/art?path=${encodeURIComponent(artPath)}${version ? `&v=${version}` : ''}` : null
  React.useEffect(() => { setLoaded(false); setFailed(false) }, [url])

  const box = {
    width: size, height: size, flex: 'none', boxSizing: 'border-box', position: 'relative', overflow: 'hidden',
    border: '1.5px solid var(--ink-2)', padding: 0,
    background: 'repeating-linear-gradient(135deg, oklch(0.32 0.11 330) 0 10px, oklch(0.26 0.09 330) 10px 20px)',
    cursor: onOpen ? 'pointer' : 'default',
  }
  const inner = (
    <>
      {url && !failed && (
        <img src={url} alt="" loading="lazy" onLoad={() => setLoaded(true)} onError={() => setFailed(true)}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: loaded ? 'block' : 'none' }} />
      )}
      {!loaded && (
        <span aria-hidden="true" style={{
          position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', padding: '8%', overflow: 'hidden',
          fontFamily: 'var(--f-marker)', fontSize: Math.max(10, Math.round(size / 6)), lineHeight: 1, color: 'var(--green)',
          transform: 'rotate(-6deg)', textAlign: 'left', overflowWrap: 'anywhere',
        }}>{name}</span>
      )}
    </>
  )
  if (!onOpen) return <div aria-hidden="true" style={box}>{inner}</div>
  return <button type="button" onClick={onOpen} aria-label={label} title={label} style={box}>{inner}</button>
}

import React from 'react'
import { sendJSON, errorMessage } from '../../lib/api.js'
import { Lightbox } from './ArtCard.jsx'
import { describeImage } from './coverArt.js'
import { artworkHeading, pictureKey, trackCountText, folderBadge, carrierNames, imageAlt, artworkOpen, rememberArtworkOpen } from './artwork.js'
import { ChevronIcon } from './icons.jsx'
import { plural } from './format.js'

/**
 * Every image an album (or one track) has, read only: the embedded
 * pictures, each with the tracks that carry it, and the images in the
 * folder. Collapsed under its heading (open or closed is remembered for the
 * session); read when opened, then the heading has the counts. A thumbnail opens the
 * image full size. `version` changes after the art is edited, to read again.
 * flush: the page is padded already.
 */
export default function ArtworkPanel({ trackPaths, tracks, version = 0, isMobile, flush = false }) {
  const [open, setOpenState] = React.useState(() => artworkOpen(globalThis.sessionStorage))
  const setOpen = o => { setOpenState(o); rememberArtworkOpen(globalThis.sessionStorage, o) }
  // What was read, and for which tracks and art version: read only once
  // opened (M4A pictures take a tool run per track), kept when closed
  const [result, setResult] = React.useState(null) // { for, data } | { for, error }
  const [shown, setShown] = React.useState(null)
  const [retry, setRetry] = React.useState(0)
  const key = trackPaths.join('\n')
  const readFor = `${key}\n${version}\n${retry}`
  const current = result?.for === readFor ? result : null
  const inventory = current?.data ?? null
  const error = current?.error ?? null
  const have = current !== null

  React.useEffect(() => {
    if (!open || !key || have) return
    let live = true
    sendJSON('/api/art/inventory', 'POST', { trackPaths: key.split('\n') })
      .then(data => { if (live) setResult({ for: readFor, data }) })
      .catch(e => { if (live) setResult({ for: readFor, error: errorMessage(e) }) })
    return () => { live = false }
  }, [open, key, readFor, have])

  const thumb = isMobile ? 64 : 72
  // On a phone page without its own padding, the panel keeps off the edges
  const pad = isMobile && !flush ? '0 16px' : 0
  return (
    <section aria-label="Artwork" style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
      <button type="button" className="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}
        style={{ alignSelf: isMobile ? 'stretch' : 'flex-start', justifyContent: 'flex-start', margin: pad, minHeight: 44 }}>
        <ChevronIcon open={open} /> <span style={{ overflowWrap: 'anywhere', textAlign: 'left' }}>{artworkHeading(inventory)}</span>
      </button>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: pad, minWidth: 0 }}>
          {error && (
            <p role="alert" style={{ margin: 0, color: 'var(--pink)', fontSize: 13 }}>
              Could not read the artwork: {error} <button className="btn sm" onClick={() => setRetry(r => r + 1)}>Retry</button>
            </p>
          )}
          {!inventory && !error && <p style={{ margin: 0, color: 'var(--ink-3)', fontSize: 13 }}>Reading the artwork…</p>}
          {inventory && (<>
            <ImageList title="Embedded" empty="No embedded pictures.">
              {inventory.embedded.map(e => (
                <EmbeddedRow key={e.key} image={e} total={inventory.total} tracks={tracks} thumb={thumb} onView={() => setShown(e)} />
              ))}
            </ImageList>
            {inventory.unreadable.length > 0 && (
              <div role="note" style={{ fontSize: 13, color: 'var(--yellow)', overflowWrap: 'anywhere' }}>
                {plural(inventory.unreadable.length, 'track')} not read:
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {inventory.unreadable.map(u => <li key={u.path}>{u.error}</li>)}
                </ul>
              </div>
            )}
            <ImageList title="Folder" empty="No images in the folder.">
              {inventory.folder.map(f => (
                <FolderRow key={f.filePath} image={f} countsAsCover={inventory.folderImageCountsAsCover} thumb={thumb} onView={() => setShown(f)} />
              ))}
            </ImageList>
          </>)}
        </div>
      )}
      {shown && <Lightbox url={shown.url} label={imageAlt(shown)} sublabel={describeImage(shown)} actions={[]} onClose={() => setShown(null)} />}
    </section>
  )
}

const ImageList = ({ title, empty, children }) => {
  const items = React.Children.toArray(children)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <h3 className="label" style={{ margin: 0 }}>{title}</h3>
      {items.length === 0
        ? <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-3)' }}>{empty}</p>
        : <ul aria-label={title} style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--line-soft)' }}>{items}</ul>}
    </div>
  )
}

const Thumb = ({ url, label, size, onView }) => (
  <button type="button" onClick={onView} aria-label={`View ${label} full size`} title="View full size"
    style={{ width: size, height: size, flex: 'none', padding: 0, border: '1px solid var(--line)', background: 'var(--bg-2)', cursor: 'zoom-in', overflow: 'hidden' }}>
    <img src={url} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }} />
  </button>
)

const rowStyle = { display: 'flex', gap: 12, alignItems: 'flex-start', padding: '8px 0', borderBottom: '1px solid var(--line-soft)', minWidth: 0 }
const nameStyle = { fontSize: 14, color: 'var(--ink)', overflowWrap: 'anywhere' }
const detailStyle = { fontSize: 12, color: 'var(--ink-3)' }

function EmbeddedRow({ image, total, tracks, thumb, onView }) {
  const [listOpen, setListOpen] = React.useState(false)
  const label = pictureKey(image)
  const count = trackCountText(image.count, total)
  return (
    <li style={rowStyle}>
      <Thumb url={image.url} label={label} size={thumb} onView={onView} />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
        <span style={nameStyle}>{label}</span>
        <span style={detailStyle}>{describeImage(image)}</span>
        {count && (
          <button type="button" className="text-btn" aria-expanded={listOpen} onClick={() => setListOpen(o => !o)}
            style={{ alignSelf: 'flex-start', fontSize: 12, color: image.count < total ? 'var(--yellow)' : 'var(--cyan)', minHeight: 32, padding: 0 }}>
            {count}
          </button>
        )}
        {listOpen && (
          <ul aria-label={`Tracks with ${label}`} style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--ink-2)', overflowWrap: 'anywhere' }}>
            {carrierNames(image.paths, tracks).map((name, i) => <li key={image.paths[i]}>{name}</li>)}
          </ul>
        )}
      </div>
    </li>
  )
}

function FolderRow({ image, countsAsCover, thumb, onView }) {
  const badge = folderBadge(image, countsAsCover)
  return (
    <li style={rowStyle}>
      <Thumb url={image.url} label={image.name} size={thumb} onView={onView} />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
        <span style={{ ...nameStyle, fontFamily: 'var(--f-mono)', fontSize: 13 }}>{image.name}</span>
        <span style={detailStyle}>{describeImage(image)}</span>
        {badge && (
          <span title={badge.title} style={{
            alignSelf: 'flex-start', fontSize: 11, padding: '2px 6px',
            border: `1px ${badge.muted ? 'dashed var(--line)' : 'solid var(--green)'}`, color: badge.muted ? 'var(--ink-3)' : 'var(--green)',
          }}>{badge.text}</span>
        )}
      </div>
    </li>
  )
}

import React from 'react'
import ArtStep from './ArtStep.jsx'

// The album's cover art: the art step (ArtStep) in a dialog. targets: the
// missing art types to offer (the Fix dialog passes them); the front cover
// otherwise. The dialog closes once nothing is left to add (the step says
// what was done in a toast), back to where it was opened from.
const ArtDialog = ({ albumObj, targets, onClose, onChanged }) => {
  const trackPaths = React.useMemo(() => albumObj?.tracks.map(t => t.path) ?? [], [albumObj])
  return (
    <div className="dialog-backdrop" style={{ zIndex: 120 }} onClick={e => { e.stopPropagation(); onClose() }}>
      <div onClick={e => e.stopPropagation()} className="dialog" role="dialog" aria-label="Cover art" style={{ width: 'min(94vw, 900px)', maxHeight: '88dvh' }}>
        <div className="dialog-bar" style={{ padding: '14px 20px', borderBottom: '1.5px solid var(--line)' }}>
          <span style={{ fontFamily: 'var(--f-display)', fontSize: 13, letterSpacing: '0.06em' }}>
            COVER ART — {albumObj?.name?.toUpperCase() ?? ''}
          </span>
          <span style={{ fontSize: 11, color: 'var(--ink-3)', whiteSpace: 'nowrap', flexShrink: 0 }}>{trackPaths.length} tracks</span>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" aria-label="Close" onClick={onClose} style={{ padding: '4px 10px', fontSize: 12 }}>✕</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 20 }}>
          {trackPaths.length > 0 && <ArtStep trackPaths={trackPaths} targets={targets} albumName={albumObj?.name} onChanged={onChanged} onComplete={onClose} />}
        </div>
      </div>
    </div>
  )
}

export default ArtDialog

// Helpers for identifying and labelling tracks in the library tree.

/**
 * Find the selected track in an album. Selections carry the file path, which
 * is unique; selections saved before paths were stored (old URLs and session
 * state) only have the track number, so fall back to that.
 */
export function findSelectedTrack(tracks, sel) {
  if (!tracks || !sel) return undefined
  if (sel.path) return tracks.find(t => t.path === sel.path)
  if (sel.n != null) return tracks.find(t => t.n === sel.n)
  return undefined
}

/** True when an album's tracks span more than one disc. */
export function isMultiDisc(tracks) {
  return (tracks ?? []).some(t => (t.disc ?? 1) !== (tracks[0].disc ?? 1))
}

/** "07" for single-disc albums, "2-07" for multi-disc ones. */
export function trackLabel(t, multiDisc) {
  const n = String(t.n).padStart(2, '0')
  return multiDisc ? `${t.disc ?? 1}-${n}` : n
}

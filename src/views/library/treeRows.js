// The Library tree as a flat list of rows, and the selection in the URL.
import { findSelectedTrack, isMultiDisc, trackLabel } from '../../components/libraryTracks.js'

/** The key of an album row (an artist or album name can hold "/"). */
export const albumKey = (artist, album) => `${artist}\n${album}`

/**
 * Rows for the tree: each artist, the albums of an open artist, the tracks
 * of an open album. albumsOf(artist) and tracksOf(artistName, album) give
 * what is loaded (undefined while loading); an open row with nothing loaded
 * yet is marked `loading`.
 */
export function treeRows(artists, { isOpen, albumsOf, tracksOf }) {
  const rows = []
  for (const a of artists ?? []) {
    const albums = albumsOf(a)
    const open = isOpen(a.artist, 'artist')
    rows.push({ kind: 'artist', key: a.artist, depth: 0, artist: a.artist, albumCount: a.albumCount, trackCount: a.trackCount, unhealthyAlbums: a.unhealthyAlbums, expanded: open, loading: open && !albums })
    if (!open || !albums) continue
    for (const al of albums) {
      const key = albumKey(a.artist, al.name)
      const tracks = tracksOf(a.artist, al)
      const albumOpen = isOpen(key, 'album')
      rows.push({ kind: 'album', key, depth: 1, artist: a.artist, album: al.name, year: al.year, trackCount: al.trackCount, unhealthy: !!al.unhealthy, artPath: al.artPath ?? null, expanded: albumOpen, loading: albumOpen && !tracks })
      if (!albumOpen || !tracks) continue
      const multiDisc = isMultiDisc(tracks)
      for (const t of tracks) {
        rows.push({ kind: 'track', key: t.path, depth: 2, artist: a.artist, album: al.name, path: t.path, n: t.n, disc: t.disc, title: t.title, dur: t.dur, label: trackLabel(t, multiDisc) })
      }
    }
  }
  return rows
}

/** Whether a row is the selected artist, album or track. */
export function isSelectedRow(row, sel) {
  if (!sel || sel.kind !== row.kind || sel.artist !== row.artist) return false
  if (row.kind === 'artist') return true
  if (sel.album !== row.album) return false
  if (row.kind === 'album') return true
  return findSelectedTrack([row], sel) === row
}

/** The selection as URL search params ("artist=…&album=…&track=<path>"). */
export function selectionToParams(sel) {
  const p = new URLSearchParams()
  if (!sel) return ''
  p.set('artist', sel.artist)
  if (sel.album != null) p.set('album', sel.album)
  if (sel.kind === 'track') p.set('track', sel.path ?? String(sel.n))
  return '?' + p.toString()
}

/** The selection a URL names; null when it names none. A track is a path, or a number in older links. */
export function selectionFromParams(search) {
  const p = new URLSearchParams(search)
  const artist = p.get('artist')
  if (!artist) return null
  const album = p.get('album')
  if (album == null) return { kind: 'artist', artist }
  const track = p.get('track')
  if (track == null) return { kind: 'album', artist, album }
  return /^\d+$/.test(track) ? { kind: 'track', artist, album, n: Number(track) } : { kind: 'track', artist, album, path: track }
}

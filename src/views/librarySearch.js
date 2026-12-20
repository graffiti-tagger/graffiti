// Search over the whole library tree (artist → album → track), not just the
// rows that happen to be expanded.

export const SEARCH_LIMIT = 200

// Lowercase and strip combining accents, so "ros" finds "Rós".
export const normalizeSearch = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// Normalize every name once per library load; searches then only compare strings.
export function buildSearchIndex(library) {
  return (library ?? []).map(a => ({
    artist: a,
    key: normalizeSearch(a.artist),
    albums: (a.albums ?? []).map(al => ({
      album: al,
      key: normalizeSearch(al.name),
      tracks: (al.tracks ?? []).map(tr => normalizeSearch(tr.title)),
    })),
  }))
}

// Returns null for a blank query. Otherwise returns a pruned copy of the
// library holding the matches and their parents, the artist/album keys to
// expand so every match is visible, the total match count, and whether the
// result was cut at `limit` matches.
//
// An artist match keeps all its albums (collapsed). An album match keeps all
// its tracks (collapsed). A track match keeps only the matching tracks and
// expands its artist and album.
export function searchLibrary(index, query, { limit = SEARCH_LIMIT } = {}) {
  const q = normalizeSearch(query).trim()
  if (!q) return null
  const out = []
  const open = {}
  let matches = 0
  let shown = 0
  const take = () => { matches++; if (shown < limit) { shown++; return true } return false }

  for (const a of index) {
    const artistHit = a.key.includes(q) && take()
    const albums = []
    for (const al of a.albums) {
      const albumHit = al.key.includes(q) && take()
      const tracks = []
      al.tracks.forEach((title, i) => { if (title.includes(q) && take()) tracks.push(al.album.tracks[i]) })
      if (albumHit || artistHit) {
        albums.push(tracks.length && !albumHit ? { ...al.album, tracks } : al.album)
      } else if (tracks.length) {
        albums.push({ ...al.album, tracks })
      } else {
        continue
      }
      const albumKey = `${a.artist.artist}/${al.album.name}`
      if (albumHit || tracks.length) open[a.artist.artist] = true
      if (tracks.length) open[albumKey] = true
    }
    if (artistHit || albums.length) out.push({ ...a.artist, albums })
  }
  return { library: out, open, matches, capped: matches > shown }
}

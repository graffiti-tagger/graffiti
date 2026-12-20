// Where an album is in the Library tree after a write: the tree names an
// album by album artist and album (backend/src/libraryTree.ts), so a write
// that changes either moves it.

const text = v => (v == null ? '' : String(v))

/** The album artists the tree files a track under ("A;B" is two; "A; B" is one). */
function artistsOf(track) {
  const who = text(track.albumartist) || text(track.artist) || 'Unknown Artist'
  const parts = who.split(/;(?! )/).map(s => s.trim()).filter(Boolean)
  return parts.length ? parts : ['Unknown Artist']
}

/**
 * Where the tree shows a track ({ albumartist, artist, album }): under
 * `preferArtist` when it is one of its album artists, else the first.
 */
export function trackPlace(track, preferArtist) {
  const artists = artistsOf(track)
  return {
    artist: artists.includes(preferArtist) ? preferArtist : artists[0],
    album: text(track.album) || 'Unknown Album',
  }
}

// The most common value of key(track); ties go to `current`, then the first seen
function mostCommon(tracks, key, current) {
  const counts = new Map()
  for (const t of tracks) {
    const k = key(t)
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  let best = null
  for (const [k, n] of counts) {
    if (best === null || n > counts.get(best) || (n === counts.get(best) && k === current)) best = k
  }
  return { best, count: counts.get(best), places: counts.size }
}

/**
 * Where the album { artist, album } is now, from its tracks' tags as the
 * index has them after a write: the place most tracks landed in, with how
 * many (count of total) and how many places they are spread over. Null when
 * none of the tracks is in the index any more.
 */
export function followAlbum(current, tracks) {
  if (!tracks?.length) return null
  const key = t => { const p = trackPlace(t, current.artist); return `${p.artist}\n${p.album}` }
  const { best, count, places } = mostCommon(tracks, key, `${current.artist}\n${current.album}`)
  const [artist, album] = [best.slice(0, best.indexOf('\n')), best.slice(best.indexOf('\n') + 1)]
  return { artist, album, moved: artist !== current.artist || album !== current.album, count, total: tracks.length, places }
}

/** Where the artist page should go after an artist edit of these files; null when none is in the index. */
export function followArtist(current, tracks) {
  if (!tracks?.length) return null
  const { best } = mostCommon(tracks, t => trackPlace(t, current).artist, current)
  return { artist: best, moved: best !== current }
}

/** What to tell the user when an album's tracks ended up in more than one place; null when they did not. */
export function splitNote({ album, count, total, places }) {
  if (places < 2) return null
  return `This album's tracks now sit under ${places} albums. Showing "${album}" (${count} of ${total} tracks).`
}

export const avgHealth = tracks => {
  const checked = tracks.filter(t => t.health !== null && t.health !== undefined)
  // Rounded down, so an album shows 100% only when every checked track is at 100%
  return checked.length > 0 ? Math.floor(checked.reduce((s, t) => s + t.health, 0) / checked.length) : null
}

export const albumsBelowFullHealth = library => library.flatMap(artist => {
  const albums = artist.albums.filter(album => {
    const health = avgHealth(album.tracks)
    return health !== null && health < 100
  })
  return albums.length ? [{ ...artist, albums }] : []
})

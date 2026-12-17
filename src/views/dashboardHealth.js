import { avgHealth } from './libraryHealth.js'

/** Albums below 100% health, worst first. */
export function unhealthyAlbums(tracks) {
  const albumHealthMap = {}
  tracks.forEach(t => {
    const key = `${t.albumartist || t.artist}__${t.album}`
    if (!albumHealthMap[key]) albumHealthMap[key] = { albumartist: t.albumartist || t.artist, album: t.album, path: t.path, tracks: [] }
    albumHealthMap[key].tracks.push(t)
  })
  return Object.values(albumHealthMap)
    .map(({ tracks: albumTracks, ...a }) => ({ ...a, avgHealth: avgHealth(albumTracks) }))
    .filter(a => a.avgHealth !== null && a.avgHealth < 100)
    .sort((a, b) => a.avgHealth - b.avgHealth)
}

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { unhealthyAlbums } from './dashboardHealth.js'

test('"Fix all" covers every album below 100%, not only the ten on screen', () => {
  const tracks = Array.from({ length: 12 }, (_, i) => ({
    albumartist: 'Artist', album: `Album ${i}`, path: `/m/${i}.flac`, health: 50 + i,
  }))
  tracks.push({ albumartist: 'Artist', album: 'Healthy', path: '/m/ok.flac', health: 100 })
  const albums = unhealthyAlbums(tracks)
  assert.equal(albums.length, 12)
  assert.equal(albums[0].album, 'Album 0', 'worst first')
})

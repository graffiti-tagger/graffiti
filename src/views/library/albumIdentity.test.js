import { test } from 'node:test'
import assert from 'node:assert/strict'
import { trackPlace, followAlbum, followArtist, splitNote } from './albumIdentity.js'

const t = (album, albumartist, artist = 'Someone') => ({ path: `/m/${album}/${Math.random()}`, album, albumartist, artist })

test('a track sits under its album artist and album, as the tree groups it', () => {
  assert.deepEqual(trackPlace(t('Demos', 'Dov')), { artist: 'Dov', album: 'Demos' })
  assert.deepEqual(trackPlace(t('', '', '')), { artist: 'Unknown Artist', album: 'Unknown Album' })
  assert.deepEqual(trackPlace({ album: 'Demos', albumartist: null, artist: 'Juno' }), { artist: 'Juno', album: 'Demos' })
})

test('several album artists: the current one if still there, else the first', () => {
  assert.deepEqual(trackPlace(t('Demos', 'Dov;Juno'), 'Juno'), { artist: 'Juno', album: 'Demos' })
  assert.deepEqual(trackPlace(t('Demos', 'Dov;Juno'), 'Ada'), { artist: 'Dov', album: 'Demos' })
  // "; " is part of a name, not a split
  assert.deepEqual(trackPlace(t('Demos', 'Dov; Juno')), { artist: 'Dov; Juno', album: 'Demos' })
})

test('an album renamed on every track follows the new name', () => {
  const r = followAlbum({ artist: 'Dov', album: 'Demos' }, [t('Demos (Deluxe)', 'Dov'), t('Demos (Deluxe)', 'Dov')])
  assert.deepEqual(r, { artist: 'Dov', album: 'Demos (Deluxe)', moved: true, count: 2, total: 2, places: 1 })
})

test('a new album artist moves the album too', () => {
  const r = followAlbum({ artist: 'Dov', album: 'Demos' }, [t('Demos', 'Dov Band')])
  assert.equal(r.artist, 'Dov Band')
  assert.equal(r.moved, true)
})

test('nothing renamed: stays, not moved', () => {
  const r = followAlbum({ artist: 'Dov', album: 'Demos' }, [t('Demos', 'Dov'), t('Demos', 'Dov;Juno')])
  assert.deepEqual(r, { artist: 'Dov', album: 'Demos', moved: false, count: 2, total: 2, places: 1 })
})

test('split: goes where most tracks landed', () => {
  const r = followAlbum({ artist: 'Dov', album: 'Demos' }, [t('Demos', 'Dov'), t('Live', 'Dov'), t('Live', 'Dov')])
  assert.deepEqual(r, { artist: 'Dov', album: 'Live', moved: true, count: 2, total: 3, places: 2 })
})

test('split evenly: stays on the current album when it still has a share', () => {
  const r = followAlbum({ artist: 'Dov', album: 'Demos' }, [t('Live', 'Dov'), t('Demos', 'Dov')])
  assert.equal(r.album, 'Demos')
  assert.equal(r.moved, false)
})

test('no tracks found (moved away or deleted): null', () => {
  assert.equal(followAlbum({ artist: 'Dov', album: 'Demos' }, []), null)
  assert.equal(followAlbum({ artist: 'Dov', album: 'Demos' }, undefined), null)
})

test('an artist follows where most of the written files now sit', () => {
  assert.deepEqual(followArtist('Dov', [t('A', 'Dov Band'), t('B', 'Dov Band'), t('C', 'Juno')]), { artist: 'Dov Band', moved: true })
  assert.deepEqual(followArtist('Dov', [t('A', 'Dov;Juno')]), { artist: 'Dov', moved: false })
  assert.deepEqual(followArtist('Dov', [{ album: 'A', albumartist: '', artist: 'Dov Smith' }]), { artist: 'Dov Smith', moved: true })
  assert.equal(followArtist('Dov', []), null)
})

test('split note names where the rest went', () => {
  assert.equal(splitNote({ artist: 'Dov', album: 'Live', count: 2, total: 3, places: 2 }),
    'This album\'s tracks now sit under 2 albums. Showing "Live" (2 of 3 tracks).')
  assert.equal(splitNote({ artist: 'Dov', album: 'Live', count: 3, total: 3, places: 1 }), null)
})

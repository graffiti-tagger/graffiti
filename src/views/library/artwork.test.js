import { test } from 'node:test'
import assert from 'node:assert/strict'
import { artworkHeading, pictureKey, trackCountText, folderBadge, carrierNames, imageAlt, artworkOpen, rememberArtworkOpen } from './artwork.js'

const inv = (embedded, folder, unreadable = []) => ({ total: 10, embedded, folder, unreadable, folderImageCountsAsCover: false })

test('the heading counts embedded pictures and folder files', () => {
  assert.equal(artworkHeading(null), 'Artwork')
  assert.equal(artworkHeading(inv([{}, {}], [{}, {}, {}])), 'Artwork · 2 embedded · 3 folder files')
  assert.equal(artworkHeading(inv([{}], [{}])), 'Artwork · 1 embedded · 1 folder file')
  assert.equal(artworkHeading(inv([], [])), 'Artwork · none')
  assert.equal(artworkHeading(inv([{}], [], [{ path: '/a', error: 'x' }])), 'Artwork · 1 embedded · 0 folder files · 1 unreadable')
})

test('the tag key: picture type, then the description when there is one', () => {
  assert.equal(pictureKey({ pictureTypeLabel: 'Front cover', description: '' }), 'Front cover')
  assert.equal(pictureKey({ pictureTypeLabel: 'Back cover', description: 'Inlay' }), 'Back cover · Inlay')
  assert.equal(pictureKey({ pictureTypeLabel: 'Other', description: '  scan2 ' }), 'Other · scan2')
})

test('how many of the tracks carry a picture', () => {
  assert.equal(trackCountText(10, 10), '10 of 10 tracks')
  assert.equal(trackCountText(3, 10), '3 of 10 tracks')
  assert.equal(trackCountText(1, 2), '1 of 2 tracks')
  // One track (the track editor): nothing to count
  assert.equal(trackCountText(1, 1), null)
})

test('the folder cover badge follows the setting', () => {
  assert.equal(folderBadge({ isCover: false }, true), null)
  assert.deepEqual(folderBadge({ isCover: true }, true), { text: 'Counts as cover', muted: false, title: 'The folder\'s cover image; it counts as the front cover in health.' })
  assert.deepEqual(folderBadge({ isCover: true }, false), { text: 'Folder cover', muted: true, title: 'The folder\'s cover image. It does not count as the front cover in health: turn on "A folder image counts as front cover" in Settings.' })
})

test('the tracks that carry a picture, by title; the file name when the title is unknown', () => {
  const tracks = [{ path: '/m/A/01 One.flac', title: 'One' }, { path: '/m/A/02 Two.flac', title: '' }]
  assert.deepEqual(carrierNames(['/m/A/01 One.flac', '/m/A/02 Two.flac', '/m/A/03 Three.flac'], tracks), ['One', '02 Two.flac', '03 Three.flac'])
})

test('the full-size view is labelled with the key or the file name', () => {
  assert.equal(imageAlt({ pictureTypeLabel: 'Back cover', description: 'Inlay' }), 'Back cover · Inlay')
  assert.equal(imageAlt({ name: 'Scans/booklet 1.png' }), 'Scans/booklet 1.png')
})

test('open or closed is remembered for the session; closed by default', () => {
  const store = new Map()
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  assert.equal(artworkOpen(storage), false)
  rememberArtworkOpen(storage, true)
  assert.equal(artworkOpen(storage), true)
  rememberArtworkOpen(storage, false)
  assert.equal(artworkOpen(storage), false)
  // Storage that can't be used (private mode, none): closed, and no error
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
  assert.equal(artworkOpen(broken), false)
  assert.doesNotThrow(() => rememberArtworkOpen(broken, true))
  assert.equal(artworkOpen(undefined), false)
})

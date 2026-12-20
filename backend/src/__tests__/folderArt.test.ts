// Folder image conventions: which image files in an album folder are its cover.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { folderCoverRank, findFolderCover, listFolderImages } from '../art.js'

const dirs: string[] = []
after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))))

async function folder(names: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gt-folderart-'))
  dirs.push(dir)
  for (const n of names) await writeFile(join(dir, n), 'x')
  return dir
}

test('the usual cover names count, in any case and image format', () => {
  for (const name of ['folder.jpg', 'Folder.PNG', 'cover.jpeg', 'COVER.webp', 'front.gif', 'Album.bmp',
    'AlbumArt_{3F2504E0-4F89-11D3-9A0C-0305E82C3301}_Large.jpg', 'AlbumArtSmall.jpg', 'albumartsmall.jpg',
    'cover-front.jpg', 'Front Cover.png', 'cover_front.jpg']) {
    assert.notEqual(folderCoverRank(name), null, name)
  }
  for (const name of ['back.jpg', 'cover-back.jpg', 'booklet-01.jpg', 'cover.txt', 'folder.flac', 'scan.png', 'discover.jpg']) {
    assert.equal(folderCoverRank(name), null, name)
  }
})

test('an image named after the album counts, ignoring case and punctuation', () => {
  assert.notEqual(folderCoverRank('Abbey Road.jpg', 'Abbey Road'), null)
  assert.notEqual(folderCoverRank('ac_dc live.JPG', 'AC/DC: Live'), null)
  assert.equal(folderCoverRank('Abbey Road.jpg', 'Revolver'), null)
  assert.equal(folderCoverRank('Abbey Road.jpg'), null)
})

test('cover beats folder, which beats front, album, the album name and AlbumArt; large AlbumArt beats small', () => {
  const order = ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg', 'Revolver.jpg', 'AlbumArt_{x}_Large.jpg', 'AlbumArtSmall.jpg']
  const ranks = order.map(n => folderCoverRank(n, 'Revolver')!)
  assert.deepEqual([...ranks].sort((a, b) => a - b), ranks)
  assert.equal(new Set(ranks).size, ranks.length)
})

test('findFolderCover picks the best match; listFolderImages marks the covers', async () => {
  const dir = await folder(['AlbumArtSmall.jpg', 'Folder.JPG', 'back.jpg', 'Revolver.png', '01.flac'])
  assert.equal((await findFolderCover(dir, 'Revolver'))?.filePath, join(dir, 'Folder.JPG'))
  const images = await listFolderImages(dir, 'Revolver')
  assert.deepEqual(images.map(i => [i.name, i.cover]), [
    ['AlbumArtSmall.jpg', true], ['back.jpg', false], ['Folder.JPG', true], ['Revolver.png', true],
  ])
  assert.equal(await findFolderCover(await folder(['back.jpg'])), null)
})

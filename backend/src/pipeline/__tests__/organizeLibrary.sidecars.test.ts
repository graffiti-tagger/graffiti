import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getDb } from '../../db.js'
import { readConfig } from '../../config.js'
import { organizeLibrary, reviewLibraryPaths } from '../organizeLibrary.js'

const exists = (p: string) => access(p).then(() => true, () => false)

const dataDir = await mkdtemp(join(tmpdir(), 'gt-organize-sidecars-db-'))
process.env.GT_DATA_DIR = dataDir
process.env.GT_CONFIG_DIR = dataDir
const db = getDb()
after(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }) })

test('organize moves sidecar files with their album, removes emptied folders and reports what it left', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-sidecars-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  await mkdir(root)
  const config = { ...await readConfig(), libraryPath: root, pathTemplate: '%artist%/%album%/%title%.%extension%' }
  const insert = db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)")
  const add = async (rel: string, tags: Record<string, string>) => {
    const file = join(root, rel)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `audio ${rel}`)
    insert.run(file, JSON.stringify(tags))
    return file
  }
  const side = async (rel: string, text = rel) => { await mkdir(dirname(join(root, rel)), { recursive: true }); await writeFile(join(root, rel), text) }
  const apply = async () => organizeLibrary(reviewLibraryPaths(config).filter(r => r.destination).map(r => ({ path: r.path, destination: r.destination! })), config)

  // Whole album moves together: sidecars follow, old folders go
  await add('old/Album/01.flac', { artist: 'Artist', album: 'Album', title: 'One' })
  await add('old/Album/02.flac', { artist: 'Artist', album: 'Album', title: 'Two' })
  for (const name of ['cover.jpg', 'album.cue', 'rip.log', 'playlist.m3u']) await side(`old/Album/${name}`)
  // Second disc folder of the same album: its cover clashes with the first one's
  await add('old/Disc 2/03.flac', { artist: 'Artist', album: 'Album', title: 'Three' })
  await side('old/Disc 2/cover.jpg', 'disc 2 cover')
  await side('old/Disc 2/booklet.pdf')
  // Audio split across two albums: sidecars stay
  await add('mixed/a.flac', { artist: 'Artist', album: 'X', title: 'A' })
  await add('mixed/b.flac', { artist: 'Artist', album: 'Y', title: 'B' })
  await side('mixed/folder.jpg')
  // A track at the library root: the root's own files are not sidecars
  await add('loose.flac', { artist: 'Artist', album: 'Loose', title: 'Loose' })
  await side('notes.txt')

  const { results, folders } = await apply()
  assert.equal(results.filter(r => r.error).length, 0)

  const albumDir = join(root, 'Artist', 'Album')
  for (const name of ['cover.jpg', 'album.cue', 'rip.log', 'playlist.m3u']) {
    assert.equal(await readFile(join(albumDir, name), 'utf8'), `old/Album/${name}`)
  }
  assert.equal(await readFile(join(albumDir, 'booklet.pdf'), 'utf8'), 'old/Disc 2/booklet.pdf')
  assert.equal(await exists(join(root, 'old', 'Album')), false)
  // The clashing cover is left, so Disc 2 and its parent stay
  assert.deepEqual(await readdir(join(root, 'old', 'Disc 2')), ['cover.jpg'])
  assert.equal(await readFile(join(root, 'old', 'Disc 2', 'cover.jpg'), 'utf8'), 'disc 2 cover')

  assert.deepEqual((await readdir(join(root, 'mixed'))).sort(), ['folder.jpg'])
  assert.equal(await exists(join(root, 'notes.txt')), true)
  assert.equal(await exists(join(root, 'Artist', 'Loose', 'notes.txt')), false)

  const report = (folder: string) => folders.find(f => f.folder === join(root, folder))
  assert.deepEqual(report('old/Album'), {
    folder: join(root, 'old', 'Album'), destination: albumDir,
    moved: ['album.cue', 'cover.jpg', 'playlist.m3u', 'rip.log'], left: [], removed: true,
  })
  const disc2 = report('old/Disc 2')!
  assert.deepEqual(disc2.moved, ['booklet.pdf'])
  assert.equal(disc2.left.length, 1)
  assert.equal(disc2.left[0].name, 'cover.jpg')
  assert.match(disc2.left[0].reason, /already exists/)
  assert.equal(disc2.removed, false)
  const mixed = report('mixed')!
  assert.deepEqual(mixed.moved, [])
  assert.deepEqual(mixed.left.map(l => l.name), ['folder.jpg'])
  assert.match(mixed.left[0].reason, /split across/)
  assert.equal(mixed.removed, false)
  assert.equal(report(''), undefined)
  assert.equal(await exists(root), true)
})

test('organize leaves sidecars when some of the folder\'s audio stays behind', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-sidecars-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  await mkdir(join(root, 'old'), { recursive: true })
  const config = { ...await readConfig(), libraryPath: root, pathTemplate: '%artist%/%title%.%extension%' }
  const moved = join(root, 'old', '1.flac')
  await writeFile(moved, 'audio')
  await writeFile(join(root, 'old', '2.flac'), 'audio not selected')
  await writeFile(join(root, 'old', 'cover.jpg'), 'cover')
  db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)").run(moved, JSON.stringify({ artist: 'A', title: 'One' }))
  const { folders } = await organizeLibrary([{ path: moved, destination: join(root, 'A', 'One.flac') }], config)
  assert.deepEqual((await readdir(join(root, 'old'))).sort(), ['2.flac', 'cover.jpg'])
  assert.match(folders[0].left[0].reason, /audio files stay/)
})

test('work files left by an interrupted write or move are not sidecars', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-work-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  await mkdir(join(root, 'old'), { recursive: true })
  const config = { ...await readConfig(), libraryPath: root, pathTemplate: '%artist%/%title%.%extension%' }
  const file = join(root, 'old', '01.flac')
  await writeFile(file, 'audio')
  db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)").run(file, JSON.stringify({ artist: 'Work', title: 'One' }))
  await writeFile(join(root, 'old', 'cover.jpg'), 'cover')
  await writeFile(join(root, 'old', '.01.flac.gt-work-abc'), 'tag write')
  await writeFile(join(root, 'old', '.x.flac.gt-move-def'), 'move')
  const moves = reviewLibraryPaths(config).filter(r => r.path === file).map(r => ({ path: r.path, destination: r.destination! }))
  const { folders } = await organizeLibrary(moves, config)
  assert.deepEqual(folders[0].moved, ['cover.jpg'])
  assert.deepEqual(await readdir(join(root, 'Work')), ['One.flac', 'cover.jpg'])
})

test('every folder image convention moves with its album, with its name kept', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-art-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  await mkdir(join(root, 'old'), { recursive: true })
  const config = { ...await readConfig(), libraryPath: root, pathTemplate: '%artist%/%album%/%title%.%extension%' }
  const file = join(root, 'old', '01.flac')
  await writeFile(file, 'audio')
  db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)").run(file, JSON.stringify({ artist: 'Art', album: 'Revolver', title: 'One' }))
  const images = ['AlbumArtSmall.jpg', 'AlbumArt_{X}_Large.jpg', 'Folder.JPG', 'Revolver.png', 'cover.webp', 'front.png', 'back.jpg']
  for (const name of images) await writeFile(join(root, 'old', name), name)
  const moves = reviewLibraryPaths(config).filter(r => r.path === file).map(r => ({ path: r.path, destination: r.destination! }))
  const { folders } = await organizeLibrary(moves, config)
  assert.deepEqual(folders[0].moved, [...images].sort())
  assert.deepEqual((await readdir(join(root, 'Art', 'Revolver'))).sort(), ['One.flac', ...images].sort())
  assert.equal(await exists(join(root, 'old')), false)
})

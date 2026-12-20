import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readConfig } from '../../config.js'
import { extractYear, libraryDestination } from '../promote.js'

test('extractYear returns only the year', () => {
  for (const [input, expected] of [['2021', '2021'], ['2021-05-03', '2021'], ['03/05/2021', '2021'], ['May 3, 2021', '2021'], ['', ''], ['abc', '']]) {
    assert.equal(extractYear(input), expected)
  }
})

test('library destinations honor track number padding and embedded totals', async () => {
  const config = { ...await readConfig(), libraryPath: '/music', pathTemplate: '%tracknumber% - %title%.%extension%', lowercaseExtension: true }
  for (const [tracknumber, expected] of [
    ['3', '03'], ['03', '03'], ['10', '10'], ['123', '123'],
    ['3/11', '03'], ['A4', 'A4'], ['', 'Unknown'],
  ]) {
    assert.equal(libraryDestination('song.flac', { tracknumber, title: 'Song' }, { ...config, padTrackNumber: true }), `/music/${expected} - Song.flac`)
  }
  assert.equal(libraryDestination('song.flac', { tracknumber: ['3/11'], title: 'Song' }, { ...config, padTrackNumber: false }), '/music/3 - Song.flac')
})

test('library destinations keep tag slashes inside path components and preserve extension case when requested', async () => {
  const config = {
    ...await readConfig(), libraryPath: '/music',
    pathTemplate: '%artist%/%tracknumber% - %title%.%extension%',
    lowercaseExtension: false, padTrackNumber: true,
  }
  const tags = { artist: 'AC/DC', tracknumber: '2/11', title: 'Citizen/Soldier' }
  assert.equal(libraryDestination('song.flac', tags, config), '/music/AC+DC/02 - Citizen+Soldier.flac')
  assert.equal(libraryDestination('song.FLAC', tags, config), '/music/AC+DC/02 - Citizen+Soldier.FLAC')
  assert.equal(libraryDestination('song.FLAC', tags, { ...config, lowercaseExtension: true }), '/music/AC+DC/02 - Citizen+Soldier.flac')
  assert.equal(libraryDestination('song.flac', { ...tags, title: '../%artist%\\test' }, config), '/music/AC+DC/02 - ..+%artist%_test.flac')
})

// ── promoteFiles never overwrites a library file ─────────────────────────────

import { after } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile, access, lstat, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, hasBin, makeSilentFlac } from '../../__tests__/helpers.js'
import { TagDrivers, initDrivers } from '../../drivers/index.js'
import { getDb } from '../../db.js'
import { promoteFiles } from '../promote.js'

after(() => getDb().close())

const exists = (p: string) => access(p).then(() => true, () => false)

async function promoteFixture(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'gt-promote-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  const inbox = join(dir, 'inbox')
  const library = join(dir, 'music')
  await mkdir(inbox)
  await mkdir(library)
  getDb() // one cached connection for the whole file; closed in after() below
  const config = {
    ...await readConfig(), libraryPath: library, inboxPath: inbox,
    pathTemplate: '%artist%/%title%.%extension%', lowercaseExtension: true, padTrackNumber: true,
  }
  initDrivers({ metaflac: BINS.metaflac })
  const driver = new TagDrivers({ metaflac: BINS.metaflac })
  const inboxFlac = async (name: string, title: string) => {
    const file = join(inbox, name)
    await makeSilentFlac(file)
    await driver.writeTags(file, { artist: 'Artist', title })
    return file
  }
  return { library, config, inboxFlac }
}

test('promote refuses to replace a file already in the library', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, config, inboxFlac } = await promoteFixture(t)
  const existing = join(library, 'Artist', 'Song.flac')
  await mkdir(join(library, 'Artist'))
  await writeFile(existing, 'the library copy')
  const incoming = await inboxFlac('incoming.flac', 'Song')

  const result = await promoteFiles([incoming], config)

  assert.deepEqual(result.promoted, [])
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].error, /already exists/i)
  assert.equal(await readFile(existing, 'utf8'), 'the library copy', 'library file must be untouched')
  assert.ok(await exists(incoming), 'inbox file must stay in the inbox')
})

test('promote moves none of the files that would share a path, and says why', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, config, inboxFlac } = await promoteFixture(t)
  const first = await inboxFlac('first.flac', 'Song')
  const second = await inboxFlac('second.flac', 'Song')
  const other = await inboxFlac('other.flac', 'Other')

  const result = await promoteFiles([first, second, other], config)

  // Before: the first file was moved and the second failed, leaving the
  // album half-promoted with nothing to say which tracks collided.
  assert.deepEqual(result.promoted, [join(library, 'Artist', 'Other.flac')], 'files with a path of their own still move')
  assert.deepEqual(result.errors.map(e => e.path).sort(), [first, second].sort())
  for (const e of result.errors) {
    assert.match(e.error, /2 files in this batch would be saved as .*Song\.flac/)
    assert.match(e.error, /%disc%/, 'the message points at the fix')
  }
  assert.ok(await exists(first), 'both stay in the inbox')
  assert.ok(await exists(second), 'both stay in the inbox')
  assert.ok(!(await exists(join(library, 'Artist', 'Song.flac'))))
})

test('moving across filesystems never replaces an existing file', async t => {
  const { stat } = await import('node:fs/promises')
  const { moveFile } = await import('../../fileMove.js')
  const otherFs = '/dev/shm'
  const here = await mkdtemp(join(tmpdir(), 'gt-move-'))
  t.after(() => rm(here, { recursive: true, force: true }))
  if (!(await exists(otherFs)) || (await stat(otherFs)).dev === (await stat(here)).dev) {
    return t.skip('needs a second filesystem at /dev/shm')
  }
  const there = await mkdtemp(join(otherFs, 'gt-move-'))
  t.after(() => rm(there, { recursive: true, force: true }))

  const source = join(here, 'incoming.flac')
  const taken = join(there, 'taken.flac')
  const free = join(there, 'free.flac')
  await writeFile(source, 'incoming')
  await writeFile(taken, 'the library copy')

  await assert.rejects(moveFile(source, taken), /already exists/)
  assert.equal(await readFile(taken, 'utf8'), 'the library copy')
  assert.ok(await exists(source))

  await moveFile(source, free)
  assert.equal(await readFile(free, 'utf8'), 'incoming')
  assert.ok(!(await exists(source)))
})

test('promote keeps per-file tag preferences and pending AcoustID submissions', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, config, inboxFlac } = await promoteFixture(t)
  const incoming = await inboxFlac('kept.flac', 'Kept')
  const db = getDb()
  db.prepare('INSERT INTO track_tag_prefs (path, tag_key) VALUES (?, ?)').run(incoming, 'date')
  db.prepare('INSERT INTO acoustid_submission_queue (submission_id, path, submitted_at) VALUES (?, ?, unixepoch())').run(4242, incoming)

  const result = await promoteFiles([incoming], config)

  const dest = join(library, 'Artist', 'Kept.flac')
  assert.deepEqual(result.promoted, [dest])
  assert.deepEqual(db.prepare('SELECT tag_key FROM track_tag_prefs WHERE path = ?').all(dest), [{ tag_key: 'date' }],
    'the "keep my date" preference follows the file into the library')
  assert.deepEqual(db.prepare('SELECT submission_id FROM acoustid_submission_queue WHERE path = ?').all(dest), [{ submission_id: 4242 }])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM track_tag_prefs WHERE path = ?').get(incoming)?.n ?? 0, 0)
})

test('a move whose original cannot be removed still puts the file in the library, and says so', async t => {
  const fsp = (await import('node:fs/promises')).default
  const { moveFile } = await import('../../fileMove.js')
  const here = await mkdtemp(join(tmpdir(), 'gt-move-'))
  t.after(() => rm(here, { recursive: true, force: true }))
  const source = join(here, 'incoming.flac')
  const destination = join(here, 'library.flac')
  await writeFile(source, 'incoming')
  // The inbox folder is not writable by the app user: the library copy is
  // made, removing the original is refused
  t.mock.method(fsp, 'unlink', async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) })

  const result = await moveFile(source, destination)
  t.mock.restoreAll()
  assert.equal(await readFile(destination, 'utf8'), 'incoming', 'the file is in the library')
  assert.ok(await exists(source), 'the original is still in the inbox')
  assert.match(result.sourceNotRemoved ?? '', /EACCES/)
})

test('a copy leaves the original in place as a separate file', async t => {
  const { stat } = await import('node:fs/promises')
  const { moveFile } = await import('../../fileMove.js')
  const here = await mkdtemp(join(tmpdir(), 'gt-copy-'))
  t.after(() => rm(here, { recursive: true, force: true }))
  const source = join(here, 'incoming.flac')
  const destination = join(here, 'library.flac')
  await writeFile(source, 'incoming')

  const result = await moveFile(source, destination, { copy: true })
  assert.equal(result.sourceNotRemoved, undefined)
  assert.equal(await readFile(source, 'utf8'), 'incoming')
  assert.equal(await readFile(destination, 'utf8'), 'incoming')
  // Not a hard link: editing tags in the library must not change the original
  assert.notEqual((await stat(source)).ino, (await stat(destination)).ino)
  await assert.rejects(moveFile(source, destination, { copy: true }), /already exists/)
})

test('promote indexes a file whose original could not be removed, with a warning', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const fsp = (await import('node:fs/promises')).default
  const { library, config, inboxFlac } = await promoteFixture(t)
  const incoming = await inboxFlac('stuck.flac', 'Stuck')
  const realUnlink = fsp.unlink
  t.mock.method(fsp, 'unlink', async (p: string) => {
    if (p === incoming) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    return realUnlink(p)
  })

  const result = await promoteFiles([incoming], config)
  t.mock.restoreAll()
  const dest = join(library, 'Artist', 'Stuck.flac')
  assert.deepEqual(result.promoted, [dest], 'a partial success is a success')
  assert.deepEqual(result.errors, [])
  assert.equal(result.warnings.length, 1)
  assert.equal(result.warnings[0].path, incoming)
  assert.match(result.warnings[0].warning, /could not be removed.*EACCES/i)
  assert.ok(getDb().prepare('SELECT 1 FROM tracks WHERE path = ?').get(dest), 'the library copy is indexed')
  const { queryEvents } = await import('../../eventLog.js')
  const note = queryEvents(getDb(), { source: 'promote', limit: 50 }).events.find(e => e.path === incoming)
  assert.equal(note?.level, 'warn', 'the original left behind is a warning in the event log')
  assert.match(note?.message ?? '', /could not be removed from the inbox.*EACCES/)
})

test('promote can copy chosen files and leave their originals', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, config, inboxFlac } = await promoteFixture(t)
  const kept = await inboxFlac('kept-original.flac', 'Kept Original')
  const moved = await inboxFlac('moved-original.flac', 'Moved Original')

  const result = await promoteFiles([kept, moved], config, { copy: [kept] })

  assert.deepEqual(result.promoted.sort(), [join(library, 'Artist', 'Kept Original.flac'), join(library, 'Artist', 'Moved Original.flac')].sort())
  assert.deepEqual(result.warnings, [], 'a copy that keeps its original is not worth a warning')
  assert.ok(await exists(kept), 'the copied file stays in the inbox')
  assert.ok(!(await exists(moved)), 'the moved file left the inbox')
})

test('promote records each file it moved or left behind in the event log', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { queryEvents } = await import('../../eventLog.js')
  const { library, config, inboxFlac } = await promoteFixture(t)
  const existing = join(library, 'Artist', 'Taken.flac')
  await mkdir(join(library, 'Artist'), { recursive: true })
  await writeFile(existing, 'the library copy')
  const moved = await inboxFlac('log-moved.flac', 'Logged')
  const refused = await inboxFlac('log-refused.flac', 'Taken')
  const before = queryEvents(getDb(), { limit: 1 }).events[0]?.id ?? 0

  await promoteFiles([moved, refused], config)

  const events = queryEvents(getDb(), { source: 'promote', limit: 50 }).events.filter(e => e.id > before)
  const left = events.find(e => e.path === refused)
  assert.ok(left, 'the file left in the inbox is in the log')
  assert.equal(left.level, 'error')
  assert.match(left.message, /not moved/i)
  assert.match(String(left.details?.error), /already exists/)
  const done = events.find(e => e.path === join(library, 'Artist', 'Logged.flac'))
  assert.equal(done?.level, 'info')
  assert.equal(done?.details?.from, moved)
  assert.ok(events.some(e => e.level === 'warn' && /1 of 2 files promoted/.test(e.message)), 'a summary when some files failed')
})

// ── Symlinked inbox files: refused ───────────────────────────────────────────

async function symlinkedInboxFlac(t: import('node:test').TestContext, fixture: Awaited<ReturnType<typeof promoteFixture>>) {
  const outside = await mkdtemp(join(tmpdir(), 'gt-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const real = await fixture.inboxFlac('real.flac', 'Linked')
  const target = join(outside, 'real.flac')
  await rename(real, target)
  const linked = join(fixture.config.inboxPath, 'linked.flac')
  await symlink(target, linked)
  return { target, linked }
}

for (const mode of ['move', 'copy'] as const) {
  test(`a symlinked inbox file is not promoted (${mode})`, async t => {
    if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
    const fixture = await promoteFixture(t)
    const { target, linked } = await symlinkedInboxFlac(t, fixture)
    const before = await readFile(target)

    const result = await promoteFiles([linked], fixture.config, mode === 'copy' ? { copy: [linked] } : {})

    assert.deepEqual(result.promoted, [])
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0].error, /Symlinks that point outside the library and inbox are not supported/)
    assert.ok(!(await exists(join(fixture.library, 'Artist', 'Linked.flac'))))
    assert.ok((await lstat(linked)).isSymbolicLink(), 'the link stays in the inbox')
    assert.deepEqual(await readFile(target), before, 'the original is unchanged')
  })
}

test('processing refuses a symlinked inbox file instead of writing tags to it', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const fixture = await promoteFixture(t)
  const { target, linked } = await symlinkedInboxFlac(t, fixture)
  const before = await readFile(target)
  const { processFiles } = await import('../process.js')
  const events: import('../process.js').ProcessEvent[] = []

  await processFiles([linked], fixture.config, e => { events.push(e) })

  const last = events.at(-1)
  assert.ok(last && 'phase' in last && last.phase === 'error', JSON.stringify(events))
  assert.match(String((last as { error?: string }).error), /Symlinks that point outside the library and inbox are not supported/)
  assert.ok(!events.some(e => 'step' in e), 'no pipeline step ran')
  assert.deepEqual(await readFile(target), before, 'the original is unchanged')
})

// ── Folder images follow the album into the library ─────────────────────────

async function albumInInbox(t: import('node:test').TestContext, names: string[]) {
  const fx = await promoteFixture(t)
  const folder = join(fx.config.inboxPath, 'Some Album')
  await mkdir(folder)
  const driver = new TagDrivers({ metaflac: BINS.metaflac })
  const tracks: string[] = []
  for (const name of names) {
    const file = join(folder, `${name}.flac`)
    await makeSilentFlac(file)
    await driver.writeTags(file, { artist: 'Artist', album: 'Some Album', title: name })
    tracks.push(file)
  }
  return { ...fx, folder, tracks }
}

test('promote carries the album folder images into the library', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, folder, tracks, config } = await albumInInbox(t, ['One', 'Two'])
  await writeFile(join(folder, 'Folder.JPG'), 'folder image')
  await writeFile(join(folder, 'cover.png'), 'cover image')
  await writeFile(join(folder, 'AlbumArtSmall.jpg'), 'small image')
  await writeFile(join(folder, 'holiday.jpg'), 'not a folder image')

  const result = await promoteFiles(tracks, config)

  const dest = join(library, 'Artist')
  assert.equal(result.promoted.length, 2)
  assert.deepEqual(result.folderImages.moved.sort(), ['AlbumArtSmall.jpg', 'Folder.JPG', 'cover.png'].map(n => join(dest, n)).sort())
  assert.deepEqual(result.folderImages.left, [])
  assert.equal(await readFile(join(dest, 'Folder.JPG'), 'utf8'), 'folder image')
  assert.equal(await readFile(join(dest, 'cover.png'), 'utf8'), 'cover image')
  assert.ok(!(await exists(join(folder, 'cover.png'))), 'moved, not copied')
  assert.ok(await exists(join(folder, 'holiday.jpg')), 'images outside the conventions stay in the inbox')
  assert.ok(!(await exists(join(dest, 'holiday.jpg'))))
})

test('promote never replaces a folder image already in the library, and says so', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, folder, tracks, config } = await albumInInbox(t, ['One'])
  await mkdir(join(library, 'Artist'))
  await writeFile(join(library, 'Artist', 'cover.jpg'), 'the library cover')
  await writeFile(join(folder, 'cover.jpg'), 'the inbox cover')
  await writeFile(join(folder, 'front.jpg'), 'the inbox front')

  const result = await promoteFiles(tracks, config)

  assert.equal(result.promoted.length, 1)
  assert.equal(await readFile(join(library, 'Artist', 'cover.jpg'), 'utf8'), 'the library cover')
  assert.equal(await readFile(join(folder, 'cover.jpg'), 'utf8'), 'the inbox cover', 'the inbox copy stays')
  assert.deepEqual(result.folderImages.moved, [join(library, 'Artist', 'front.jpg')])
  assert.equal(result.folderImages.left.length, 1)
  assert.equal(result.folderImages.left[0].path, join(folder, 'cover.jpg'))
  assert.match(result.folderImages.left[0].reason, /already exists/i)
})

test('promote leaves folder images while some of the album stays in the inbox', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { folder, tracks, config } = await albumInInbox(t, ['One', 'Two'])
  await writeFile(join(folder, 'folder.jpg'), 'folder image')

  const result = await promoteFiles([tracks[0]], config)

  assert.equal(result.promoted.length, 1)
  assert.deepEqual(result.folderImages.moved, [])
  assert.equal(result.folderImages.left[0].path, join(folder, 'folder.jpg'))
  assert.match(result.folderImages.left[0].reason, /still in the inbox/i)
  assert.ok(await exists(join(folder, 'folder.jpg')))
})

test('promote copies folder images when the album is copied', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const { library, folder, tracks, config } = await albumInInbox(t, ['One'])
  await writeFile(join(folder, 'folder.jpg'), 'folder image')

  const result = await promoteFiles(tracks, config, { copy: tracks })

  assert.deepEqual(result.folderImages.moved, [join(library, 'Artist', 'folder.jpg')])
  assert.equal(await readFile(join(library, 'Artist', 'folder.jpg'), 'utf8'), 'folder image')
  assert.ok(await exists(join(folder, 'folder.jpg')), 'the original stays with the copied album')
})

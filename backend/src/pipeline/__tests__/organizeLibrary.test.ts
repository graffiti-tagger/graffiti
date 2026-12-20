import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb } from '../../db.js'
import { readConfig } from '../../config.js'
import { organizeLibrary, reviewLibraryPaths } from '../organizeLibrary.js'

test('path review moves only approved destinations without overwriting and preserves database references', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  const root = join(dir, 'music')
  await mkdir(root)
  const config = { ...await readConfig(), libraryPath: root, pathTemplate: '%artist%/%title%.%extension%' }
  const db = getDb()
  t.after(() => db.close())
  const insert = db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)")
  const add = async (name: string, title: string) => {
    const file = join(root, name)
    await writeFile(file, `contents ${name}`)
    insert.run(file, JSON.stringify({ artist: 'Artist', title }))
    return file
  }
  const a = await add('a.flac', 'First')
  const b = await add('b.flac', 'Taken')
  const c = await add('c.flac', 'Changed')
  db.prepare('INSERT INTO track_tag_prefs (path, tag_key) VALUES (?, ?)').run(a, 'title')
  db.prepare('INSERT INTO acoustid_submission_queue (submission_id, path, submitted_at) VALUES (1, ?, 1)').run(a)
  const reviews = reviewLibraryPaths(config)
  assert.equal(reviews.length, 3)
  const first = reviews.find(r => r.path === a)!
  const taken = reviews.find(r => r.path === b)!
  const changed = reviews.find(r => r.path === c)!
  await mkdir(join(root, 'Artist'))
  await writeFile(taken.destination!, 'existing')
  const { results } = await organizeLibrary([
    { path: a, destination: first.destination! },
    { path: b, destination: taken.destination! },
    { path: c, destination: changed.destination! + '.stale' },
  ], config)
  assert.equal(results[0].destination, first.destination)
  // Before: the raw "EEXIST: file already exists, link ..." text
  assert.match(results[1].error!, /A file already exists at .*Taken\.flac/)
  assert.match(results[2].error!, /changed since review/)
  assert.equal(await readFile(first.destination!, 'utf8'), 'contents a.flac')
  assert.equal(await readFile(taken.destination!, 'utf8'), 'existing')
  assert.equal(await readFile(b, 'utf8'), 'contents b.flac')
  assert.equal((db.prepare('SELECT path FROM track_tag_prefs').get() as { path: string }).path, first.destination)
  assert.equal((db.prepare('SELECT path FROM acoustid_submission_queue').get() as { path: string }).path, first.destination)

  const outside = join(dir, 'outside')
  await mkdir(outside)
  await symlink(outside, join(root, 'Linked'))
  const d = await add('d.flac', 'Song')
  db.prepare('UPDATE tracks SET tags_json = ? WHERE path = ?').run(JSON.stringify({ artist: 'Linked', title: 'Song' }), d)
  const linked = reviewLibraryPaths(config).find(r => r.path === d)!
  const { results: rejected } = await organizeLibrary([{ path: d, destination: linked.destination! }], config)
  assert.match(rejected[0].error!, /symlink or non-directory/)
  assert.equal(await readFile(d, 'utf8'), 'contents d.flac')

  const unpadded = await add('3 - Track.flac', 'Track')
  const padded = await add('03 - Other.flac', 'Other')
  db.prepare('UPDATE tracks SET tags_json = ? WHERE path = ?').run(JSON.stringify({ tracknumber: '3/11', title: 'Track' }), unpadded)
  db.prepare('UPDATE tracks SET tags_json = ? WHERE path = ?').run(JSON.stringify({ tracknumber: '3', title: 'Other' }), padded)
  const numberedConfig = { ...config, pathTemplate: '%tracknumber% - %title%.%extension%', padTrackNumber: true }
  const numberedReviews = reviewLibraryPaths(numberedConfig)
  const numbered = numberedReviews.find(r => r.path === unpadded)!
  assert.equal(numbered.destination, join(root, '03 - Track.flac'))
  assert.equal(numberedReviews.some(r => r.path === padded), false)
  assert.equal((await organizeLibrary([{ path: unpadded, destination: numbered.destination! }], numberedConfig)).results[0].destination, numbered.destination)
  assert.equal(reviewLibraryPaths(numberedConfig).some(r => r.path === numbered.destination), false)
  const unpaddedReviews = reviewLibraryPaths({ ...numberedConfig, padTrackNumber: false })
  assert.equal(unpaddedReviews.find(r => r.path === padded)?.destination, join(root, '3 - Other.flac'))

  const slash = await add('02 - Citizen+Soldier.flac', 'Citizen/Soldier')
  const unchanged = await add('04 - Let Me Be Myself.flac', 'Let Me Be Myself')
  const apostrophe = await add('03 - It’s Not My Time.flac', "It's Not My Time")
  for (const [file, number, title] of [
    [slash, '2', 'Citizen/Soldier'],
    [unchanged, '4', 'Let Me Be Myself'],
    [apostrophe, '3', "It's Not My Time"],
  ]) db.prepare('UPDATE tracks SET tags_json = ? WHERE path = ?').run(JSON.stringify({ tracknumber: number, title }), file)
  const casePreservingConfig = { ...numberedConfig, lowercaseExtension: false }
  const finalReviews = reviewLibraryPaths(casePreservingConfig)
  assert.equal(finalReviews.some(r => r.path === slash || r.path === unchanged), false)
  const apostropheReview = finalReviews.find(r => r.path === apostrophe)!
  assert.equal(apostropheReview.destination, join(root, "03 - It's Not My Time.flac"))
  assert.equal((await organizeLibrary([{ path: apostrophe, destination: apostropheReview.destination! }], casePreservingConfig)).results[0].destination, apostropheReview.destination)
  assert.equal(reviewLibraryPaths(casePreservingConfig).some(r => r.path === apostropheReview.destination), false)
})

test('a move the database cannot follow is undone; one whose source stays is reported', async t => {
  const fsp = (await import('node:fs/promises')).default
  const { makeTestDb } = await import('../../__tests__/helpers.js')
  const { getTrackByPath } = await import('../../db.js')
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-undo-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  await mkdir(root)
  const config = { ...await readConfig(), libraryPath: root, pathTemplate: '%artist%/%title%.%extension%' }
  const db = makeTestDb()
  const file = join(root, 'a.flac')
  await writeFile(file, 'audio')
  db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)").run(file, JSON.stringify({ artist: 'Artist', title: 'Song' }))
  const destination = join(root, 'Artist', 'Song.flac')

  db.exec("CREATE TRIGGER hold BEFORE UPDATE OF path ON tracks BEGIN SELECT RAISE(ABORT, 'database is busy'); END")
  const undone = await organizeLibrary([{ path: file, destination }], config, db)
  assert.deepEqual(undone.results, [{ path: file, error: 'database is busy' }])
  assert.equal(await readFile(file, 'utf8'), 'audio')
  await assert.rejects(readFile(destination), /ENOENT/)
  assert.ok(getTrackByPath(db, file))

  db.exec('DROP TRIGGER hold')
  t.mock.method(fsp, 'unlink', async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) })
  const kept = await organizeLibrary([{ path: file, destination }], config, db)
  t.mock.restoreAll()
  assert.deepEqual(kept.results, [{ path: file, error: 'Moved in database, but source could not be removed: EACCES: permission denied' }])
  assert.equal(await readFile(destination, 'utf8'), 'audio')
  assert.ok(getTrackByPath(db, destination))
})

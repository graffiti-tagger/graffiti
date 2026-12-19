import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeTestDb } from './helpers.js'
import { deleteLibraryFiles } from '../libraryDelete.js'

test('delete drops database rows only for files that are gone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-delete-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const library = join(dir, 'music')
  const album = join(library, 'Artist', 'Album')
  await mkdir(album, { recursive: true })

  const deletable = join(album, '01 - Gone.flac')
  await writeFile(deletable, 'x')
  const undeletable = join(album, '02 - Stays.flac')
  await mkdir(undeletable) // unlink of a directory always fails, even as root
  const missing = join(album, '03 - Already gone.flac')
  const outside = join(dir, 'elsewhere', '04 - Outside.flac')

  const db = makeTestDb()
  const insert = db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', '{}')")
  for (const p of [deletable, undeletable, missing, outside]) insert.run(p)

  const config = { libraryPath: library, inboxPath: join(dir, 'inbox') }
  const result = await deleteLibraryFiles([deletable, undeletable, missing, outside], config, db)

  assert.deepEqual(result.deleted, [deletable])
  assert.deepEqual(result.errors.map(e => e.path).sort(), [missing, outside, undeletable].sort())
  const remaining = (db.prepare('SELECT path FROM tracks ORDER BY path').all() as { path: string }[]).map(r => r.path)
  assert.deepEqual(remaining, [outside, undeletable].sort(),
    'a file that failed to delete, or was refused, must stay in the library index')
})

test('the old backup folder is not a place delete may touch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-delete-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const trash = join(dir, 'trash')
  await mkdir(trash)
  const file = join(trash, 'old.flac')
  await writeFile(file, 'x')
  // A config read from an old config.json may still carry backupPath
  const config = { libraryPath: join(dir, 'music'), inboxPath: join(dir, 'inbox'), backupPath: trash }
  const result = await deleteLibraryFiles([file], config, makeTestDb())
  assert.deepEqual(result.deleted, [])
  assert.match(result.errors[0].error, /outside/)
})

test('delete refuses a symlink in the library that points outside', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-delete-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const library = join(dir, 'music')
  const elsewhere = join(dir, 'elsewhere')
  await mkdir(library, { recursive: true })
  await mkdir(elsewhere, { recursive: true })
  await writeFile(join(elsewhere, 'keep.flac'), 'x')
  await symlink(elsewhere, join(library, 'linked'))

  const target = join(library, 'linked', 'keep.flac')
  const config = { libraryPath: library, inboxPath: join(dir, 'inbox') }
  const result = await deleteLibraryFiles([target], config, makeTestDb())

  assert.deepEqual(result.deleted, [])
  assert.equal(result.errors[0]?.refused, true)
  await access(join(elsewhere, 'keep.flac'))
})

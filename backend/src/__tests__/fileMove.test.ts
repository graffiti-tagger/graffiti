import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp, { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moveFile, MoveRollbackError } from '../fileMove.js'
import { withPathLock } from '../pathLock.js'

async function dir(t: { after: (fn: () => Promise<void>) => void }) {
  const d = await mkdtemp(join(tmpdir(), 'gt-filemove-'))
  t.after(() => rm(d, { recursive: true, force: true }))
  return d
}
const exists = (p: string) => stat(p).then(() => true, () => false)
const workFiles = async (d: string) => (await readdir(d)).filter(n => n.includes('.gt-work-'))
const errno = (code: string) => Object.assign(new Error(`${code}: refused`), { code })

test('a move on one filesystem links the file into place and removes the source', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  const before = (await stat(source)).ino
  assert.deepEqual(await moveFile(source, destination), {})
  assert.equal(await readFile(destination, 'utf8'), 'audio')
  assert.equal((await stat(destination)).ino, before, 'the same file, not a copy')
  assert.ok(!(await exists(source)))
})

test('never replaces a file, moved or copied', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'new')
  await writeFile(destination, 'kept')
  await assert.rejects(moveFile(source, destination), /already exists/)
  await assert.rejects(moveFile(source, destination, { copy: true }), /already exists/)
  assert.equal(await readFile(destination, 'utf8'), 'kept')
  assert.equal(await readFile(source, 'utf8'), 'new')
  assert.deepEqual(await workFiles(d), [])
})

test('across filesystems the file is copied through a work file, then the source removed', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  const link = fsp.link
  // Another filesystem: the source can't be linked; the work file beside the destination can
  t.mock.method(fsp, 'link', async (from: string, to: string) => {
    if (from === source) throw errno('EXDEV')
    assert.match(from, /\.b\.flac\.gt-work-/)
    return link(from, to)
  })
  assert.deepEqual(await moveFile(source, destination), {})
  t.mock.restoreAll()
  assert.equal(await readFile(destination, 'utf8'), 'audio')
  assert.ok(!(await exists(source)))
  assert.deepEqual(await workFiles(d), [])
})

test('across filesystems, a file that appears at the destination meanwhile is kept', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  const link = fsp.link
  t.mock.method(fsp, 'link', async (from: string, to: string) => {
    if (from === source) throw errno('EXDEV')
    await writeFile(destination, 'someone else')
    return link(from, to)
  })
  await assert.rejects(moveFile(source, destination), /already exists/)
  t.mock.restoreAll()
  assert.equal(await readFile(destination, 'utf8'), 'someone else')
  assert.equal(await readFile(source, 'utf8'), 'audio')
  assert.deepEqual(await workFiles(d), [])
})

test('on a filesystem without hard links the copy is renamed over a held name, never over a file', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac'), taken = join(d, 'c.flac')
  await writeFile(source, 'audio')
  await writeFile(taken, 'kept')
  t.mock.method(fsp, 'link', async () => { throw errno('EPERM') })
  await assert.rejects(moveFile(source, taken), /already exists/)
  assert.equal(await readFile(taken, 'utf8'), 'kept')
  assert.deepEqual(await moveFile(source, destination), {})
  t.mock.restoreAll()
  assert.equal(await readFile(destination, 'utf8'), 'audio')
  assert.ok(!(await exists(source)))
  assert.deepEqual(await workFiles(d), [])
})

test('an incomplete copy is not put in place and the source is kept', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'the whole file')
  t.mock.method(fsp, 'link', async () => { throw errno('EXDEV') })
  // A copy cut short (a full disk that did not report it, a dropped mount)
  t.mock.method(fsp, 'copyFile', async (_from: string, to: string) => { await writeFile(to, 'the wh') })
  await assert.rejects(moveFile(source, destination), /incomplete: 6 of 14 bytes/)
  t.mock.restoreAll()
  assert.ok(!(await exists(destination)))
  assert.equal(await readFile(source, 'utf8'), 'the whole file')
  assert.deepEqual(await workFiles(d), [])
})

test('a copy is a file of its own and the source stays', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  assert.deepEqual(await moveFile(source, destination, { copy: true }), {})
  assert.equal(await readFile(source, 'utf8'), 'audio')
  assert.equal(await readFile(destination, 'utf8'), 'audio')
  assert.notEqual((await stat(source)).ino, (await stat(destination)).ino)
})

test('a source that cannot be removed is reported; the destination stays', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  t.mock.method(fsp, 'unlink', async () => { throw errno('EACCES') })
  const result = await moveFile(source, destination)
  t.mock.restoreAll()
  assert.match(result.sourceNotRemoved ?? '', /EACCES/)
  assert.equal(await readFile(destination, 'utf8'), 'audio')
  assert.ok(await exists(source))
})

test('when the step before removing the source fails, the destination is removed again', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  await assert.rejects(moveFile(source, destination, { beforeRemovingSource: () => { throw new Error('Track changed during move') } }), /^Error: Track changed during move$/)
  assert.ok(!(await exists(destination)))
  assert.equal(await readFile(source, 'utf8'), 'audio')

  // And if that fails too, both reasons are given
  t.mock.method(fsp, 'unlink', async () => { throw errno('EACCES') })
  const err = await moveFile(source, destination, { beforeRemovingSource: () => { throw new Error('Track changed during move') } }).catch(e => e)
  t.mock.restoreAll()
  assert.ok(err instanceof MoveRollbackError)
  assert.equal(err.error.message, 'Track changed during move')
  assert.match(err.message, /Track changed during move; could not remove destination: EACCES/)
})

test('a move waits for work already running on the same file', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'old tags')
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  // A tag write in progress: it replaces the file when it finishes
  const write = withPathLock(source, async () => { await held; await writeFile(source, 'new tags') })
  const move = moveFile(source, destination)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(!(await exists(destination)), 'the move has not started')
  release()
  await Promise.all([write, move])
  assert.equal(await readFile(destination, 'utf8'), 'new tags', 'the moved file has the write')
})

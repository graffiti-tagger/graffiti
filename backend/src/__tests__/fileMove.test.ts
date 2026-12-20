import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp, { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { getSystemErrorName } from 'node:util'
import { moveFile, MoveRollbackError } from '../fileMove.js'
import { withPathLock } from '../pathLock.js'

async function dir(t: { after: (fn: () => Promise<void>) => void }) {
  const d = await mkdtemp(join(tmpdir(), 'gt-filemove-'))
  t.after(() => rm(d, { recursive: true, force: true }))
  return d
}
const exists = (p: string) => stat(p).then(() => true, () => false)
const workFiles = async (d: string) => (await readdir(d)).filter(n => n.includes('.gt-move-'))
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
    assert.match(from, /\.b\.flac\.gt-move-/)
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

const require = createRequire(import.meta.url)
// What Node really reports for an errno, e.g. 95 (EOPNOTSUPP) arrives as ENOTSUP
const realErr = (errno: number) => {
  const code = getSystemErrorName(-errno)
  return Object.assign(new Error(`${code}: operation not supported, link`), { code, errno: -errno, syscall: 'link' })
}

test('a link refused with errno 95 (Node code ENOTSUP) falls back to a copy', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  t.mock.method(fsp, 'link', async () => { throw realErr(95) })
  const r = await moveFile(source, destination).catch(e => e)
  t.mock.restoreAll()
  assert.ok(!(r instanceof Error), `move failed: ${(r as Error)?.message}`)
  assert.equal(await readFile(destination, 'utf8'), 'audio')
})

test('a crash while placing the copy on a filesystem without hard links is recovered by the next move', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'the whole file')
  // Killed half way through writing the destination
  const script = `
    import fsp from 'node:fs/promises'
    const { moveFile } = await import(${JSON.stringify(new URL('../fileMove.ts', import.meta.url).href)})
    fsp.link = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
    const copyFile = fsp.copyFile
    fsp.copyFile = async (from, to, mode) => {
      if (to === ${JSON.stringify(destination)}) { await fsp.writeFile(to, 'the wh'); process.exit(9) }
      return copyFile(from, to, mode)
    }
    await moveFile(${JSON.stringify(source)}, ${JSON.stringify(destination)})`
  const res = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', script], { cwd: new URL('../..', import.meta.url).pathname })
  assert.equal(res.status, 9, res.stderr.toString())
  assert.equal(await readFile(source, 'utf8'), 'the whole file', 'source intact')
  // The retry sees its own leftover work file, so the partial file is its own and is replaced
  t.mock.method(fsp, 'link', async () => { throw realErr(1) })
  const retry = await moveFile(source, destination).catch(e => e as Error)
  t.mock.restoreAll()
  assert.ok(!(retry instanceof Error), `retry failed: ${(retry as Error)?.message}`)
  assert.equal(await readFile(destination, 'utf8'), 'the whole file')
  assert.ok(!(await exists(source)))
  assert.deepEqual(await workFiles(d), [])
})

test('a file at the destination with no leftover copy of ours is never reclaimed, even if empty', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  await writeFile(destination, '')
  t.mock.method(fsp, 'link', async () => { throw realErr(1) })
  await assert.rejects(moveFile(source, destination), /already exists/)
  // A leftover copy of something else is no claim on it either
  await writeFile(join(d, '.b.flac.gt-move-old'), 'different')
  await writeFile(destination, 'real file')
  await assert.rejects(moveFile(source, destination), /already exists/)
  t.mock.restoreAll()
  assert.equal(await readFile(destination, 'utf8'), 'real file')
})

test('the cross-filesystem copy is flushed to disk before the source is removed', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  const events: string[] = []
  const fh = await fsp.open(source, 'r'); const FH = Object.getPrototypeOf(fh); await fh.close()
  for (const m of ['sync', 'datasync'] as const) {
    const orig = FH[m]; FH[m] = function (this: unknown) { events.push('sync'); return orig.call(this) }
    t.after(() => { FH[m] = orig })
  }
  const fsCb = require('node:fs') as Record<string, (...a: unknown[]) => unknown>
  for (const m of ['fsync', 'fdatasync', 'fsyncSync', 'fdatasyncSync']) {
    const orig = fsCb[m]; fsCb[m] = (...a: unknown[]) => { events.push('sync'); return orig(...a) }
    t.after(() => { fsCb[m] = orig })
  }
  const link = fsp.link, unlink = fsp.unlink
  t.mock.method(fsp, 'link', async (from: string, to: string) => { if (from === source) throw errno('EXDEV'); return link(from, to) })
  t.mock.method(fsp, 'unlink', async (p: string) => { if (p === source) events.push('unlink source'); return unlink(p) })
  await moveFile(source, destination)
  t.mock.restoreAll()
  assert.ok(events.indexOf('sync') !== -1 && events.indexOf('sync') < events.indexOf('unlink source'), `order: ${events.join(', ')}`)
})

test('old leftover copies in the destination folder are removed by the next move there', async t => {
  const d = await dir(t)
  const source = join(d, 'a.flac'), destination = join(d, 'b.flac')
  await writeFile(source, 'audio')
  const stale = join(d, '.other.flac.gt-move-x'), fresh = join(d, '.third.flac.gt-move-y')
  await writeFile(stale, 'left by a crash')
  await writeFile(fresh, 'maybe another process at work')
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(stale, old, old)
  // A tag write's work file is not a move's: left alone
  const tagWork = join(d, '.c.flac.gt-work-z')
  await writeFile(tagWork, 'tag write')
  await moveFile(source, destination)
  assert.ok(!(await exists(stale)))
  assert.ok(await exists(fresh))
  assert.ok(await exists(tagWork))
})

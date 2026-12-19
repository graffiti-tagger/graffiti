import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertWithinRoots, assertAllWithinRoots, configRoots, PathAccessError } from '../pathGuard.js'

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'gt-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const library = join(dir, 'library')
  const inbox = join(dir, 'inbox')
  const outside = join(dir, 'outside')
  await mkdir(join(library, 'Artist', 'Album'), { recursive: true })
  await mkdir(inbox, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(library, 'Artist', 'Album', '01.flac'), 'x')
  await writeFile(join(outside, 'secret.txt'), 'x')
  return { dir, library, inbox, outside, roots: [library, inbox] }
}

async function refused(p: unknown, roots: string[], status: number) {
  await assert.rejects(assertWithinRoots(p, roots), (err: unknown) => {
    assert.ok(err instanceof PathAccessError, `expected PathAccessError, got ${err}`)
    assert.equal(err.statusCode, status)
    return true
  })
}

test('allows existing and not-yet-existing paths inside a root', async t => {
  const { library, inbox, roots } = await setup(t)
  await assertWithinRoots(join(library, 'Artist', 'Album', '01.flac'), roots)
  await assertWithinRoots(join(library, 'Artist', 'Album'), roots)
  await assertWithinRoots(library, roots)
  await assertWithinRoots(join(inbox, 'new', 'deeper', 'track.mp3'), roots)
})

test('refuses paths outside every root with 403', async t => {
  const { outside, library, roots } = await setup(t)
  await refused(join(outside, 'secret.txt'), roots, 403)
  await refused('/etc/passwd', roots, 403)
  await refused(join(library, '..', 'outside', 'secret.txt'), roots, 403)
  await refused(library + '-sibling/x.flac', roots, 403)
})

test('refuses a symlink inside a root that points outside', async t => {
  const { library, outside, roots } = await setup(t)
  await symlink(join(outside, 'secret.txt'), join(library, 'link.flac'))
  await symlink(outside, join(library, 'linkdir'))
  await refused(join(library, 'link.flac'), roots, 403)
  await refused(join(library, 'linkdir', 'secret.txt'), roots, 403)
  // a new file under a symlinked directory is outside too
  await refused(join(library, 'linkdir', 'new.flac'), roots, 403)
})

test('follows a symlinked root to its real location', async t => {
  const { dir, library } = await setup(t)
  const alias = join(dir, 'alias')
  await symlink(library, alias)
  await assertWithinRoots(join(library, 'Artist', 'Album', '01.flac'), [alias])
  await assertWithinRoots(join(alias, 'Artist', 'Album', '01.flac'), [library])
})

test('rejects bad input with 400', async t => {
  const { roots } = await setup(t)
  await refused('', roots, 400)
  await refused(undefined, roots, 400)
  await refused(42, roots, 400)
  await refused('relative/path.flac', roots, 400)
  await refused('/tmp/a\0b', roots, 400)
})

test('no configured roots allows nothing', async t => {
  const { library } = await setup(t)
  await refused(join(library, 'Artist'), [], 403)
  await refused(join(library, 'Artist'), ['', ''], 403)
})

test('assertAllWithinRoots checks every path and needs an array', async t => {
  const { library, outside, roots } = await setup(t)
  await assertAllWithinRoots([join(library, 'a.flac'), join(library, 'b.flac')], roots)
  await assert.rejects(assertAllWithinRoots([join(library, 'a.flac'), join(outside, 'secret.txt')], roots), PathAccessError)
  await assert.rejects(assertAllWithinRoots('not an array', roots), (e: unknown) => e instanceof PathAccessError && e.statusCode === 400)
})

test('configRoots uses library, inbox and backup folders that are set', () => {
  assert.deepEqual(configRoots({ libraryPath: '/m', inboxPath: '/m/_inbox', backupPath: '' }), ['/m', '/m/_inbox'])
  assert.deepEqual(configRoots({ libraryPath: '/m', inboxPath: '/i', backupPath: '/b' }), ['/m', '/i', '/b'])
})

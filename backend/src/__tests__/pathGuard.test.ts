import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertWithinRoots, assertAllWithinRoots, configRoots, isSymlinkedOut, PathAccessError, SYMLINK_OUTSIDE } from '../pathGuard.js'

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

test('configRoots uses the library and inbox folders that are set', () => {
  assert.deepEqual(configRoots({ libraryPath: '/m', inboxPath: '/m/_inbox' }), ['/m', '/m/_inbox'])
  assert.deepEqual(configRoots({ libraryPath: '/m', inboxPath: '' }), ['/m'])
  // an old config.json may still carry backupPath; it is not a root
  assert.deepEqual(configRoots({ libraryPath: '/m', inboxPath: '/i', backupPath: '/b' } as { libraryPath: string; inboxPath: string }), ['/m', '/i'])
})

// Symlinks that point outside the roots are refused everywhere, inbox included.
async function symlinkedInbox(t: { after: (fn: () => Promise<void>) => void }) {
  const s = await setup(t)
  await writeFile(join(s.outside, 'track.flac'), 'x')
  await symlink(join(s.outside, 'track.flac'), join(s.inbox, 'linked.flac'))
  await symlink(s.outside, join(s.inbox, 'linkeddir'))
  return { ...s, linkedFile: join(s.inbox, 'linked.flac'), underLinkedDir: join(s.inbox, 'linkeddir', 'track.flac') }
}

async function refusedAsSymlink(p: string, roots: string[]) {
  await assert.rejects(assertWithinRoots(p, roots), (err: unknown) => {
    assert.ok(err instanceof PathAccessError, `expected PathAccessError, got ${err}`)
    assert.equal(err.statusCode, 403)
    assert.equal(err.message, SYMLINK_OUTSIDE)
    return true
  })
}

test('a symlink in the inbox that points outside is refused', async t => {
  const { inbox, roots, linkedFile, underLinkedDir } = await symlinkedInbox(t)
  await refusedAsSymlink(linkedFile, roots)
  await refusedAsSymlink(underLinkedDir, roots)
  await refusedAsSymlink(join(inbox, 'linkeddir'), roots)
  await refusedAsSymlink(join(inbox, 'linkeddir', 'new.flac'), roots)
})

test('a symlink in the library that points outside gets the same message', async t => {
  const { library, outside, roots } = await setup(t)
  await symlink(join(outside, 'secret.txt'), join(library, 'link.flac'))
  await refusedAsSymlink(join(library, 'link.flac'), roots)
  await assert.rejects(assertWithinRoots(join(outside, 'secret.txt'), roots),
    (e: unknown) => e instanceof PathAccessError && e.statusCode === 403 && e.message !== SYMLINK_OUTSIDE)
})

test('a symlink in the inbox that points into the library is allowed', async t => {
  const { library, inbox, roots } = await setup(t)
  await symlink(join(library, 'Artist', 'Album', '01.flac'), join(inbox, 'fromlib.flac'))
  await assertWithinRoots(join(inbox, 'fromlib.flac'), roots)
  assert.equal(await isSymlinkedOut(join(inbox, 'fromlib.flac'), roots), false)
})

test('paths with .. segments are rejected, since symlinks make them ambiguous', async t => {
  const { inbox, roots } = await symlinkedInbox(t)
  // linkeddir/.. is the parent of the outside folder to the OS, but the inbox when read as text
  await refused(`${inbox}/linkeddir/../outside/secret.txt`, roots, 400)
})

test('isSymlinkedOut tells which files in the roots are symlinks to elsewhere', async t => {
  const { library, outside, roots, linkedFile, underLinkedDir } = await symlinkedInbox(t)
  assert.equal(await isSymlinkedOut(linkedFile, roots), true)
  assert.equal(await isSymlinkedOut(underLinkedDir, roots), true)
  assert.equal(await isSymlinkedOut(join(library, 'Artist', 'Album', '01.flac'), roots), false)
  assert.equal(await isSymlinkedOut(join(outside, 'track.flac'), roots), false, 'not in a root at all')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listInbox, newlySymlinked } from '../inboxList.js'

test('the inbox listing leaves out symlinks that point outside the library and inbox', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-inboxlist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const library = join(dir, 'library')
  const inbox = join(dir, 'inbox')
  const outside = join(dir, 'outside')
  for (const d of [library, join(inbox, 'Album'), join(inbox, 'OnlyLinks'), outside]) await mkdir(d, { recursive: true })
  await writeFile(join(outside, 'x.flac'), 'x')
  await writeFile(join(library, 'lib.flac'), 'x')
  await writeFile(join(inbox, 'Album', '01.flac'), 'x')
  await symlink(join(outside, 'x.flac'), join(inbox, 'Album', '02.flac'))
  await symlink(join(outside, 'x.flac'), join(inbox, 'OnlyLinks', '01.flac'))
  await symlink(join(library, 'lib.flac'), join(inbox, 'fromlib.flac'))

  const { entries, symlinked } = await listInbox(inbox, [library, inbox])

  assert.deepEqual(entries.map(e => e.name), ['Album', 'fromlib.flac'], 'a folder of only such links is left out')
  assert.deepEqual(entries[0].children?.map(e => e.name), ['01.flac'])
  assert.deepEqual(symlinked.sort(), [join(inbox, 'Album', '02.flac'), join(inbox, 'OnlyLinks', '01.flac')])
})

test('newlySymlinked reports each file once while it stays in the inbox', () => {
  assert.deepEqual(newlySymlinked(['/i/a.flac']), ['/i/a.flac'])
  assert.deepEqual(newlySymlinked(['/i/a.flac', '/i/b.flac']), ['/i/b.flac'])
  assert.deepEqual(newlySymlinked([]), [])
  assert.deepEqual(newlySymlinked(['/i/a.flac']), ['/i/a.flac'], 'reported again after it was gone')
})

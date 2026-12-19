import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { folderProblems } from '../folderAccess.js'

test('reports a missing folder, a file in place of a folder, and nothing for a usable folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-folders-'))
  const file = join(dir, 'not-a-folder')
  await writeFile(file, '')
  const problems = await folderProblems({ libraryPath: dir, inboxPath: join(dir, 'missing'), backupPath: file })
  assert.equal(problems.length, 2)
  assert.deepEqual(problems.map(p => p.folder).sort(), ['backup', 'inbox'])
  assert.match(problems.find(p => p.folder === 'inbox')!.problem, /does not exist/)
  assert.match(problems.find(p => p.folder === 'backup')!.problem, /not a folder/)
})

test('an unwritable folder names what will fail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-folders-'))
  // Tests run as root, which can write anywhere: simulate the app user's view
  const denied = async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) }
  const problems = await folderProblems({ libraryPath: '', inboxPath: dir, backupPath: '' }, denied)
  assert.equal(problems.length, 1)
  assert.match(problems[0].problem, /not writable by this app \(uid \d+/)
  assert.match(problems[0].problem, /promote cannot remove files/)
})

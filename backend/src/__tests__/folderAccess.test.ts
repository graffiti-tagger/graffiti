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
  assert.deepEqual(await folderProblems({ libraryPath: dir, inboxPath: dir }), [])
  const problems = await folderProblems({ libraryPath: file, inboxPath: join(dir, 'missing') })
  assert.equal(problems.length, 2)
  assert.match(problems.find(p => p.folder === 'inbox')!.problem, /does not exist/)
  assert.match(problems.find(p => p.folder === 'library')!.problem, /not a folder/)
})

test('only the library and inbox folders are checked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-folders-'))
  // A config read from an old config.json may still carry backupPath
  const problems = await folderProblems({ libraryPath: dir, inboxPath: dir, backupPath: join(dir, 'missing') } as Parameters<typeof folderProblems>[0])
  assert.deepEqual(problems, [])
})

test('an unwritable folder names what will fail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-folders-'))
  // Tests run as root, which can write anywhere: simulate the app user's view
  const denied = async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) }
  const problems = await folderProblems({ libraryPath: '', inboxPath: dir }, denied)
  assert.equal(problems.length, 1)
  assert.match(problems[0].problem, /not writable by this app \(uid \d+/)
  assert.match(problems[0].problem, /promote cannot remove files/)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeStaleWorkFiles } from '../workFile.js'

test('stale work files left by a crash are removed at start: only names of the pattern, only older than an hour', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gt-workfiles-'))
  const dir = join(root, 'Artist', 'Album')
  await mkdir(dir, { recursive: true })
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const old = new Date(Date.now() - 2 * 3600_000)
  const files = {
    stale: `.track.flac.gt-work-${uuid}`,
    staleStream: `.track.flac.gt-work-${uuid}.stream`,
    recent: `.other.flac.gt-work-${uuid}`,
    lookalike: `.track.flac.gt-work-not-a-uuid`,
    music: 'track.flac',
  }
  for (const name of Object.values(files)) await writeFile(join(dir, name), 'x')
  for (const name of [files.stale, files.staleStream, files.lookalike, files.music]) await utimes(join(dir, name), old, old)
  // A link out of the library is not followed
  const outside = await mkdtemp(join(tmpdir(), 'gt-workfiles-out-'))
  await writeFile(join(outside, files.stale), 'x')
  await utimes(join(outside, files.stale), old, old)
  await symlink(outside, join(root, 'link'))
  const removed = await removeStaleWorkFiles(root, 3600_000)
  assert.deepEqual(removed.sort(), [join(dir, files.stale), join(dir, files.staleStream)].sort())
  assert.deepEqual((await readdir(dir)).sort(), [files.lookalike, files.recent, files.music].sort())
  assert.deepEqual(await readdir(outside), [files.stale])
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, utimes, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeStaleWorkFiles } from '../workFile.js'

test('removeStaleWorkFiles removes old work files by their exact name, and nothing else', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gt-workfiles-'))
  const outside = await mkdtemp(join(tmpdir(), 'gt-workfiles-out-'))
  try {
    const album = join(root, 'Artist', 'Album')
    await mkdir(album, { recursive: true })
    const uuid = '0b3c2f9e-1d2a-4e5f-8a6b-7c8d9e0f1a2b'
    const old = Date.now() / 1000 - 2 * 3600
    const files = {
      stale: join(album, `.01 Song.flac.gt-work-${uuid}.flac`),
      staleNoExt: join(album, `.01 Song.mp3.gt-work-${uuid}`),
      fresh: join(album, `.02 Song.flac.gt-work-${uuid}.flac`),
      song: join(album, '01 Song.flac'),
      lookalike: join(album, `.01 Song.flac.gt-work-notauuid.flac`),
      unhidden: join(album, `01 Song.flac.gt-work-${uuid}.flac`),
    }
    for (const f of Object.values(files)) await writeFile(f, 'x')
    for (const f of [files.stale, files.staleNoExt, files.song, files.lookalike, files.unhidden]) await utimes(f, old, old)
    // A symlinked folder is not followed
    const away = join(outside, `.x.flac.gt-work-${uuid}.flac`)
    await writeFile(away, 'x'); await utimes(away, old, old)
    await symlink(outside, join(root, 'link'))

    const removed = await removeStaleWorkFiles([root], 3600_000)
    assert.deepEqual(removed.sort(), [files.stale, files.staleNoExt].sort())
    assert.deepEqual((await readdir(album)).sort(), [
      '.01 Song.flac.gt-work-notauuid.flac', `.02 Song.flac.gt-work-${uuid}.flac`, '01 Song.flac', `01 Song.flac.gt-work-${uuid}.flac`,
    ].sort())
    assert.deepEqual(await readdir(outside), [`.x.flac.gt-work-${uuid}.flac`])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

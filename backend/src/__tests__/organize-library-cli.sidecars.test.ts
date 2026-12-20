import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { getDb } from '../db.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../organize-library-cli.ts', import.meta.url))

test('CLI moves an album\'s other files with it and removes the emptied folder', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-cli-sidecars-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  const old = join(root, 'old album')
  await mkdir(old, { recursive: true })
  await writeFile(join(dir, 'config.json'), JSON.stringify({ libraryPath: root, pathTemplate: '%album%/%title%.%extension%' }))
  process.env.GT_DATA_DIR = dir
  const db = getDb()
  const insert = db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)")
  // Unchanged rows between the album's tracks (no album tag: "Unknown")
  for (const [name, title] of [['1.flac', 'One'], ['2.flac', 'Two']]) {
    await writeFile(join(old, name), name)
    insert.run(join(old, name), JSON.stringify({ album: 'Album', title }))
    insert.run(join(root, 'Unknown', `${title}-elsewhere.flac`), JSON.stringify({ title: `${title}-elsewhere` }))
  }
  db.close()
  await writeFile(join(old, 'cover.jpg'), 'cover')
  const env = { ...process.env, GT_CONFIG_DIR: dir, GT_DATA_DIR: dir }
  const { stdout } = await exec(process.execPath, ['--import', 'tsx/esm', cli, '--apply'], { env })
  assert.match(stdout, /moved: 2; errors: 0/)
  assert.match(stdout, /MOVED .*cover\.jpg.*Album.*cover\.jpg/)
  assert.match(stdout, /REMOVED EMPTY FOLDER .*old album/)
  assert.equal(await readFile(join(root, 'Album', 'cover.jpg'), 'utf8'), 'cover')
  await assert.rejects(access(old))
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { getDb } from '../db.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../organize-library-cli.ts', import.meta.url))

test('CLI reviews large libraries read-only and applies moves without overwriting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'music')
  await mkdir(root)
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    libraryPath: root, pathTemplate: '%title%.%extension%',
  }))
  process.env.GT_DATA_DIR = dir
  const db = getDb()
  const insert = db.prepare("INSERT INTO tracks (path, format, tags_json) VALUES (?, 'flac', ?)")
  for (let i = 0; i < 501; i++) {
    insert.run(join(root, `unchanged${i}.flac`), JSON.stringify({ title: `unchanged${i}` }))
  }
  const source = join(root, 'old.flac')
  const collision = join(root, 'collision.flac')
  const bad = join(root, 'bad.flac')
  await writeFile(source, 'source')
  await writeFile(collision, 'collision')
  await writeFile(join(root, 'taken.flac'), 'existing')
  insert.run(source, JSON.stringify({ title: 'renamed' }))
  insert.run(collision, JSON.stringify({ title: 'taken' }))
  insert.run(bad, '{')
  db.prepare('INSERT INTO track_tag_prefs (path, tag_key) VALUES (?, ?)').run(source, 'title')
  db.close()
  const env = { ...process.env, GT_CONFIG_DIR: dir, GT_DATA_DIR: dir }
  const run = (arg: string) => exec(process.execPath, ['--import', 'tsx/esm', cli, arg], { env })

  await assert.rejects(run('--dry-run'), (error: Error & { stdout: string; stderr: string }) => {
    assert.match(error.stdout, /Scanned: 504; unchanged: 501; proposed: 2; errors: 1/)
    assert.match(error.stdout, /WOULD MOVE .*old\.flac.*renamed\.flac/)
    assert.match(error.stderr, /bad\.flac/)
    return true
  })
  assert.equal(await readFile(source, 'utf8'), 'source')
  const checkDb = new (await import('better-sqlite3')).default(join(dir, 'library.db'))
  assert.ok(checkDb.prepare('SELECT path FROM tracks WHERE path = ?').get(source))
  checkDb.prepare('DELETE FROM tracks WHERE path = ?').run(bad)
  checkDb.close()

  await assert.rejects(run('--apply'), (error: Error & { stdout: string; stderr: string }) => {
    assert.match(error.stdout, /Scanned: 503; unchanged: 501; moved: 1; errors: 1/)
    assert.match(error.stderr, /A file already exists at/)
    return true
  })
  assert.equal(await readFile(join(root, 'renamed.flac'), 'utf8'), 'source')
  assert.equal(await readFile(join(root, 'taken.flac'), 'utf8'), 'existing')
  assert.equal(await readFile(collision, 'utf8'), 'collision')
  const resultDb = new (await import('better-sqlite3')).default(join(dir, 'library.db'), { readonly: true })
  assert.ok(resultDb.prepare('SELECT path FROM tracks WHERE path = ?').get(join(root, 'renamed.flac')))
  assert.ok(resultDb.prepare('SELECT path FROM track_tag_prefs WHERE path = ?').get(join(root, 'renamed.flac')))
  resultDb.close()
  await rm(join(root, 'taken.flac'))
  const applied = await run('--apply')
  assert.match(applied.stdout, /Scanned: 503; unchanged: 502; moved: 1; errors: 0/)
  const reviewed = await run('--dry-run')
  assert.match(reviewed.stdout, /Scanned: 503; unchanged: 503; proposed: 0; errors: 0/)
  await assert.rejects(run('--unknown'), /Usage:/)
})

test('CLI fails rather than creating a database or ignoring invalid config', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-organize-cli-empty-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { ...process.env, GT_CONFIG_DIR: dir, GT_DATA_DIR: dir }
  const run = () => exec(process.execPath, ['--import', 'tsx/esm', cli, '--dry-run'], { env })
  await assert.rejects(run())
  await assert.rejects(readFile(join(dir, 'library.db')), { code: 'ENOENT' })
  await writeFile(join(dir, 'config.json'), '{')
  await assert.rejects(run(), /JSON/)
})

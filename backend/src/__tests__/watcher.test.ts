import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { startInboxWatcher, intervalMsFor, type WatchTimers } from '../watcher.js'

// A fake clock for the watcher's polls. advance() runs each poll that falls
// due and waits for it to finish (a poll does real file I/O), so the tests
// don't depend on how long a scan takes.
function fakeClock() {
  let now = 0
  type Pending = { at: number; fn: () => Promise<void> }
  const pending = new Set<Pending>()
  const timers: WatchTimers = {
    setTimeout: (fn, ms) => { const t = { at: now + ms, fn }; pending.add(t); return t },
    clearTimeout: t => { pending.delete(t as Pending) },
  }
  async function advance(ms: number) {
    const target = now + ms
    for (;;) {
      const due = [...pending].filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      pending.delete(due)
      now = due.at
      await due.fn()
    }
    now = target
  }
  return { timers, advance }
}

interface Callbacks {
  process?: (paths: string[]) => Promise<unknown>
  warn?: (msg: string, err: string, path?: string) => void
  onUnsupported?: (paths: string[]) => void
  onWatching?: (watching: boolean, inboxPath: string) => void
  onSymlinked?: (paths: string[]) => void
}

/** Starts a watcher on a fake clock and runs its first poll. */
async function watch(cfg: object, cb: Callbacks = {}) {
  const clock = fakeClock()
  const stop = startInboxWatcher(
    async () => cfg as never,
    (cb.process ?? (async () => {})) as never,
    cb.warn ?? (() => {}),
    () => {},
    cb.onUnsupported,
    cb.onWatching,
    cb.onSymlinked,
    clock.timers,
  )
  await clock.advance(0)
  return { step: clock.advance, stop }
}

const tempDir = (prefix = 'gt-inbox-') => fs.mkdtemp(path.join(os.tmpdir(), prefix))

test('intervalMsFor clamps and defaults', () => {
  assert.equal(intervalMsFor({ watchIntervalSec: 30 }), 30_000)
  assert.equal(intervalMsFor({ watchIntervalSec: 1 }), 5_000)
  assert.equal(intervalMsFor({ watchIntervalSec: 99999 }), 3_600_000)
  assert.equal(intervalMsFor({} as never), 15_000)
})

test('processes nested inbox files once, honouring configured interval', async t => {
  const dir = await tempDir()
  t.after(() => fs.rm(dir, { recursive: true }))
  await fs.mkdir(path.join(dir, 'a', 'b'), { recursive: true })
  const file = path.join(dir, 'a', 'b', 't.flac')
  await fs.writeFile(file, 'x')
  const proc = mock.fn(async (_paths: string[]) => {})
  const w = await watch({ watchFolders: true, inboxPath: dir, watchIntervalSec: 10 }, { process: proc })
  await w.step(9_000)
  assert.equal(proc.mock.callCount(), 0)
  await w.step(1_500)
  await w.step(10_000)
  w.stop()
  assert.equal(proc.mock.callCount(), 1)
  assert.deepEqual(proc.mock.calls[0].arguments[0], [file])
})

test('does nothing when disabled', async () => {
  const proc = mock.fn(async () => {})
  const w = await watch({ watchFolders: false, inboxPath: '/tmp' }, { process: proc })
  await w.step(60_000)
  w.stop()
  assert.equal(proc.mock.callCount(), 0)
})

test('a file is not processed again because processing changed it', async t => {
  const dir = await tempDir()
  t.after(() => fs.rm(dir, { recursive: true }))
  const file = path.join(dir, 't.flac')
  await fs.writeFile(file, 'x')
  // Processing writes tags, which changes size and mtime (left in the inbox: needs review).
  const proc = mock.fn(async () => { await fs.appendFile(file, 'tags') })
  const w = await watch({ watchFolders: true, inboxPath: dir, watchIntervalSec: 10 }, { process: proc })
  for (let i = 0; i < 6; i++) await w.step(10_000)
  w.stop()
  assert.equal(proc.mock.callCount(), 1)
})

test('an album folder is handed over only when none of its files is still changing', async t => {
  const dir = await tempDir()
  t.after(() => fs.rm(dir, { recursive: true }))
  const album = path.join(dir, 'Album')
  await fs.mkdir(album)
  const done = path.join(album, '01.flac')
  const copying = path.join(album, '02.flac')
  await fs.writeFile(done, 'x')
  await fs.writeFile(copying, 'x')
  const proc = mock.fn(async (_paths: string[]) => {})
  const w = await watch({ watchFolders: true, inboxPath: dir, watchIntervalSec: 10 }, { process: proc })
  for (let i = 0; i < 3; i++) {
    await fs.appendFile(copying, 'more') // still being copied
    await w.step(10_000)
  }
  assert.equal(proc.mock.callCount(), 0)
  await w.step(10_000)
  await w.step(10_000)
  w.stop()
  assert.equal(proc.mock.callCount(), 1)
  assert.deepEqual([...proc.mock.calls[0].arguments[0]].sort(), [done, copying])
})

test('a WAV file is not handed over, and is reported once', async t => {
  const dir = await tempDir()
  t.after(() => fs.rm(dir, { recursive: true }))
  const wav = path.join(dir, 't.wav')
  await fs.writeFile(wav, 'x')
  const proc = mock.fn(async () => {})
  const unsupported = mock.fn((_paths: string[]) => {})
  const w = await watch({ watchFolders: true, inboxPath: dir, watchIntervalSec: 10 }, { process: proc, onUnsupported: unsupported })
  for (let i = 0; i < 3; i++) await w.step(10_000)
  w.stop()
  assert.equal(proc.mock.callCount(), 0)
  assert.equal(unsupported.mock.callCount(), 1)
  assert.deepEqual(unsupported.mock.calls[0].arguments, [[wav]])
})

test('an unreadable inbox is reported once, not treated as empty in silence', async () => {
  const missing = path.join(os.tmpdir(), `gt-no-inbox-${Date.now()}`)
  const warn = mock.fn((_msg: string, _err: string, _path?: string) => {})
  const w = await watch({ watchFolders: true, inboxPath: missing, watchIntervalSec: 5 }, { warn })
  for (let i = 0; i < 2; i++) await w.step(5_000)
  w.stop()
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[1], /ENOENT/)
  assert.equal(warn.mock.calls[0].arguments[2], missing)
})

test('reports when watching starts and stops', async t => {
  const dir = await tempDir()
  t.after(() => fs.rm(dir, { recursive: true }))
  const cfg = { watchFolders: true, inboxPath: dir, watchIntervalSec: 5 }
  const onWatching = mock.fn((_watching: boolean, _inboxPath: string) => {})
  const w = await watch(cfg, { onWatching })
  const calls = () => onWatching.mock.calls.map(c => c.arguments)
  assert.deepEqual(calls(), [[true, dir]])
  cfg.watchFolders = false
  await w.step(5_000)
  assert.deepEqual(calls(), [[true, dir], [false, dir]])
  cfg.watchFolders = true
  await w.step(15_000)
  w.stop()
  assert.deepEqual(calls(), [[true, dir], [false, dir], [true, dir], [false, dir]])
})

test('a symlink pointing outside the library and inbox is not handed over, and is reported once', async t => {
  const dir = await tempDir()
  const outside = await tempDir('gt-outside-')
  t.after(async () => {
    await fs.rm(dir, { recursive: true })
    await fs.rm(outside, { recursive: true })
  })
  const target = path.join(outside, 't.flac')
  await fs.writeFile(target, 'x')
  const linked = path.join(dir, 'linked.flac')
  await fs.symlink(target, linked)
  const real = path.join(dir, 'real.flac')
  await fs.writeFile(real, 'x')
  const proc = mock.fn(async (_paths: string[]) => {})
  const symlinked = mock.fn((_paths: string[]) => {})
  const w = await watch({ watchFolders: true, inboxPath: dir, libraryPath: '', watchIntervalSec: 10 }, { process: proc, onSymlinked: symlinked })
  for (let i = 0; i < 3; i++) await w.step(10_000)
  w.stop()
  assert.equal(proc.mock.callCount(), 1)
  assert.deepEqual(proc.mock.calls[0].arguments[0], [real])
  assert.equal(symlinked.mock.callCount(), 1)
  assert.deepEqual(symlinked.mock.calls[0].arguments, [[linked]])
})

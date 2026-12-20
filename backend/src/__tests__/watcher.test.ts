import { test, expect, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { startInboxWatcher, intervalMsFor } from '../watcher.js'

// Wait until a watcher scan that a timer started has finished. A scan does real
// file I/O, which fake timers don't wait for; when it ends the watcher schedules
// its next scan, so a pending timer means the watcher is idle again. A fixed
// number of setImmediate turns was not always enough on a busy CI runner.
async function settle() {
  const deadline = Date.now() + 5_000
  do await new Promise(r => setImmediate(r))
  while (vi.getTimerCount() === 0 && Date.now() < deadline)
}

test('intervalMsFor clamps and defaults', () => {
  expect(intervalMsFor({ watchIntervalSec: 30 })).toBe(30_000)
  expect(intervalMsFor({ watchIntervalSec: 1 })).toBe(5_000)
  expect(intervalMsFor({ watchIntervalSec: 99999 })).toBe(3_600_000)
  expect(intervalMsFor({} as never)).toBe(15_000)
})

test('processes nested inbox files once, honouring configured interval', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-inbox-'))
  await fs.mkdir(path.join(dir, 'a', 'b'), { recursive: true })
  const file = path.join(dir, 'a', 'b', 't.flac')
  await fs.writeFile(file, 'x')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const proc = vi.fn(async () => {})
  const cfg = { watchFolders: true, inboxPath: dir, watchIntervalSec: 10 } as never
  const stop = startInboxWatcher(async () => cfg, proc, () => {})
  const step = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }
  await step(0)
  await step(9_000)
  expect(proc).not.toHaveBeenCalled()
  await step(1_500)
  await step(10_000)
  stop()
  vi.useRealTimers()
  expect(proc).toHaveBeenCalledTimes(1)
  expect((proc.mock.calls[0] as unknown[])[0]).toEqual([file])
  await fs.rm(dir, { recursive: true })
})

test('does nothing when disabled', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const proc = vi.fn(async () => {})
  const stop = startInboxWatcher(async () => ({ watchFolders: false, inboxPath: '/tmp' }) as never, proc, () => {})
  await vi.advanceTimersByTimeAsync(60_000)
  stop()
  vi.useRealTimers()
  expect(proc).not.toHaveBeenCalled()
})

async function watch(cfg: object, proc: (paths: string[]) => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const stop = startInboxWatcher(async () => cfg as never, proc as never, () => {})
  const step = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }
  await step(0)
  return { step, stop: () => { stop(); vi.useRealTimers() } }
}

test('a file is not processed again because processing changed it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-inbox-'))
  const file = path.join(dir, 't.flac')
  await fs.writeFile(file, 'x')
  // Processing writes tags, which changes size and mtime (left in the inbox: needs review).
  const proc = vi.fn(async () => { await fs.appendFile(file, 'tags') })
  const w = await watch({ watchFolders: true, inboxPath: dir, watchIntervalSec: 10 }, proc)
  for (let i = 0; i < 6; i++) await w.step(10_000)
  w.stop()
  expect(proc).toHaveBeenCalledTimes(1)
  await fs.rm(dir, { recursive: true })
})

test('an album folder is handed over only when none of its files is still changing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-inbox-'))
  const album = path.join(dir, 'Album')
  await fs.mkdir(album)
  const done = path.join(album, '01.flac')
  const copying = path.join(album, '02.flac')
  await fs.writeFile(done, 'x')
  await fs.writeFile(copying, 'x')
  const proc = vi.fn(async () => {})
  const w = await watch({ watchFolders: true, inboxPath: dir, watchIntervalSec: 10 }, proc)
  for (let i = 0; i < 3; i++) {
    await fs.appendFile(copying, 'more') // still being copied
    await w.step(10_000)
  }
  expect(proc).not.toHaveBeenCalled()
  await w.step(10_000)
  await w.step(10_000)
  w.stop()
  expect(proc).toHaveBeenCalledTimes(1)
  expect(((proc.mock.calls[0] as unknown[])[0] as string[]).sort()).toEqual([done, copying])
  await fs.rm(dir, { recursive: true })
})

test('a WAV file is not handed over, and is reported once', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-inbox-'))
  const wav = path.join(dir, 't.wav')
  await fs.writeFile(wav, 'x')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const proc = vi.fn(async () => {})
  const unsupported = vi.fn()
  const cfg = { watchFolders: true, inboxPath: dir, watchIntervalSec: 10 } as never
  const stop = startInboxWatcher(async () => cfg, proc, () => {}, () => {}, unsupported)
  for (const ms of [0, 10_000, 10_000, 10_000]) {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }
  stop()
  vi.useRealTimers()
  expect(proc).not.toHaveBeenCalled()
  expect(unsupported).toHaveBeenCalledTimes(1)
  expect(unsupported).toHaveBeenCalledWith([wav])
})

test('an unreadable inbox is reported once, not treated as empty in silence', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const missing = path.join(os.tmpdir(), `gt-no-inbox-${Date.now()}`)
  const warn = vi.fn()
  const stop = startInboxWatcher(async () => ({ watchFolders: true, inboxPath: missing, watchIntervalSec: 5 }) as never, async () => {}, warn)
  for (let i = 0; i < 3; i++) { await vi.advanceTimersByTimeAsync(i ? 5_000 : 0); await settle() }
  stop()
  vi.useRealTimers()
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls[0][1]).toMatch(/ENOENT/)
  expect(warn.mock.calls[0][2]).toBe(missing)
})

test('reports when watching starts and stops', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-inbox-'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const cfg = { watchFolders: true, inboxPath: dir, watchIntervalSec: 5 }
  const onWatching = vi.fn()
  const stop = startInboxWatcher(async () => cfg as never, async () => {}, () => {}, () => {}, () => {}, onWatching)
  await vi.advanceTimersByTimeAsync(0); await settle()
  expect(onWatching.mock.calls).toEqual([[true, dir]])
  cfg.watchFolders = false
  await vi.advanceTimersByTimeAsync(5_000); await settle()
  expect(onWatching.mock.calls).toEqual([[true, dir], [false, dir]])
  cfg.watchFolders = true
  await vi.advanceTimersByTimeAsync(15_000); await settle()
  stop()
  vi.useRealTimers()
  expect(onWatching.mock.calls).toEqual([[true, dir], [false, dir], [true, dir], [false, dir]])
  await fs.rm(dir, { recursive: true })
})

test('a symlink pointing outside the library and inbox is not handed over, and is reported once', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-inbox-'))
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-outside-'))
  const target = path.join(outside, 't.flac')
  await fs.writeFile(target, 'x')
  const linked = path.join(dir, 'linked.flac')
  await fs.symlink(target, linked)
  const real = path.join(dir, 'real.flac')
  await fs.writeFile(real, 'x')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const proc = vi.fn(async () => {})
  const symlinked = vi.fn()
  const cfg = { watchFolders: true, inboxPath: dir, libraryPath: '', watchIntervalSec: 10 } as never
  const stop = startInboxWatcher(async () => cfg, proc, () => {}, () => {}, () => {}, () => {}, symlinked)
  for (const ms of [0, 10_000, 10_000, 10_000]) {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }
  stop()
  vi.useRealTimers()
  expect(proc).toHaveBeenCalledTimes(1)
  expect((proc.mock.calls[0] as unknown[])[0]).toEqual([real])
  expect(symlinked).toHaveBeenCalledTimes(1)
  expect(symlinked).toHaveBeenCalledWith([linked])
  await fs.rm(dir, { recursive: true })
  await fs.rm(outside, { recursive: true })
})

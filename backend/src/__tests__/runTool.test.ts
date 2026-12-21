import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readdirSync, readlinkSync } from 'node:fs'
import { runTool, spawnTool, timeoutForFiles, ToolTimeoutError } from '../runTool.js'
import { getDb } from '../db.js'

let dir: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-runtool-'))
  process.env.GT_DATA_DIR = dir // timeouts are written to the event log
})
after(async () => { await rm(dir, { recursive: true, force: true }) })

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

test('returns stdout and stderr when the tool finishes in time', async () => {
  const r = await runTool(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'], { timeoutMs: 5000 })
  assert.deepEqual(r, { stdout: 'out', stderr: 'err' })
})

test('passes input on stdin', async () => {
  const r = await runTool(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { timeoutMs: 5000, input: 'héllo' })
  assert.equal(r.stdout, 'héllo')
})

test('a failing tool rejects with execFile\'s error, not a timeout', async () => {
  await assert.rejects(runTool(process.execPath, ['-e', 'console.error("bad"); process.exit(3)'], { timeoutMs: 5000 }),
    (err: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.ok(!(err instanceof ToolTimeoutError))
      assert.equal(err.code, 3)
      assert.match(err.stderr ?? '', /bad/)
      return true
    })
  await assert.rejects(runTool('/no/such/tool', [], { timeoutMs: 5000 }), { code: 'ENOENT' })
})

test('kills a tool that runs past the limit and names the tool and file', async () => {
  const started = Date.now()
  const p = runTool(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 200, file: '/music/a.flac', killGraceMs: 200 })
  await assert.rejects(p, (err: Error) => {
    assert.ok(err instanceof ToolTimeoutError)
    assert.equal(err.message, `${process.execPath.split('/').pop()} timed out after 0.2s on /music/a.flac`)
    return true
  })
  assert.ok(Date.now() - started < 5000)
  const events = getDb().prepare("SELECT message, path FROM events WHERE source = 'tools'").all() as { message: string; path: string }[]
  assert.ok(events.some(e => e.path === '/music/a.flac' && /timed out after 0.2s/.test(e.message)))
})

test('SIGKILLs a tool that ignores SIGTERM', async () => {
  // A short timeout would race Node's start-up: a SIGTERM that comes before
  // the handler is in place kills the tool at once, before the grace period.
  // So the tool says when its handler is ready, and the test then stops it
  // through the signal, which takes the same SIGTERM-then-SIGKILL path.
  const ready = join(dir, 'ready')
  const script = `const fs = require('fs')
    process.on('SIGTERM', () => {})
    fs.writeFileSync(${JSON.stringify(ready + '.tmp')}, String(process.pid))
    fs.renameSync(${JSON.stringify(ready + '.tmp')}, ${JSON.stringify(ready)})
    setInterval(() => {}, 60000)`
  const { readFile } = await import('node:fs/promises')
  const { CancelledError } = await import('../cancel.js')
  const ctrl = new AbortController()
  const p = runTool(process.execPath, ['-e', script], { timeoutMs: 60_000, killGraceMs: 200, logTimeout: false, signal: ctrl.signal })
  let pid = 0
  while (!pid) {
    pid = Number(await readFile(ready, 'utf8').catch(() => '0'))
    if (!pid) await new Promise(r => setImmediate(r))
  }
  const stopped = Date.now()
  ctrl.abort()
  await assert.rejects(p, CancelledError)
  // SIGTERM is handled, so only SIGKILL ends it, and not before the grace
  // period (a lower bound only: a busy machine makes it later, never earlier).
  assert.equal(alive(pid), false)
  assert.ok(Date.now() - stopped >= 190, 'waits out the grace period')
})

test('timeoutForFiles grows with file size and ignores missing files', async () => {
  const f = join(dir, 'two-mb.bin')
  await writeFile(f, Buffer.alloc(2 * 1024 * 1024))
  assert.equal(await timeoutForFiles([f, join(dir, 'missing')], 1000, 500), 2000)
})

test('a signal kills the tool and rejects with CancelledError; an aborted signal never starts it', async () => {
  const { CancelledError } = await import('../cancel.js')
  const marker = join(dir, 'pid-cancel')
  const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 60000)`
  const ctrl = new AbortController()
  const p = runTool(process.execPath, ['-e', script], { timeoutMs: 60_000, killGraceMs: 200, signal: ctrl.signal, file: '/music/a.flac' })
  const { readFile } = await import('node:fs/promises')
  let pid = 0
  for (let i = 0; i < 200 && !pid; i++) { pid = Number(await readFile(marker, 'utf8').catch(() => '0')); if (!pid) await new Promise(r => setTimeout(r, 20)) }
  assert.ok(alive(pid))
  const started = Date.now()
  ctrl.abort()
  await assert.rejects(p, (err: Error) => err instanceof CancelledError && /stopped: cancelled on \/music\/a.flac/.test(err.message))
  assert.ok(Date.now() - started < 3000)
  assert.equal(alive(pid), false)
  await assert.rejects(runTool(process.execPath, ['-e', ''], { timeoutMs: 5000, signal: ctrl.signal }), CancelledError)
})

test('spawnTool with stdinRange: the file is closed when the tool exits without reading it all', async t => {
  if (!existsSync('/proc/self/fd')) return t.skip('no /proc/self/fd')
  const fdDir = await mkdtemp(join(tmpdir(), 'gt-runtool-fd-'))
  try {
    const big = join(fdDir, 'big.bin')
    await writeFile(big, Buffer.alloc(16 << 20))
    const opened = () => readdirSync('/proc/self/fd').filter(fd => { try { return readlinkSync(`/proc/self/fd/${fd}`) === big } catch { return false } }).length
    for (let i = 0; i < 10; i++) {
      await spawnTool('head', ['-c', '1'], { timeoutMs: 10_000, allowFailure: true, signal: null, stdinRange: { file: big, start: 0, end: 16 << 20 } })
    }
    await new Promise(r => setTimeout(r, 100))
    assert.equal(opened(), 0)
  } finally { await rm(fdDir, { recursive: true, force: true }) }
})

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startJob, getJob, listJobs, cancelJob, JobConflictError, heldPaths, latestJob,
  emitJobEvent, jobEvents, onJobMessage, type JobMessage,
} from '../jobs.js'
import { runTool } from '../runTool.js'
import { uncancellable, CancelledError, currentSignal } from '../cancel.js'
import { getDb } from '../db.js'

let dir: string
let sleeper: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-jobs-'))
  process.env.GT_DATA_DIR = dir
  // A stub tool that writes its pid, then sleeps
  sleeper = join(dir, 'sleeper.sh')
  await writeFile(sleeper, '#!/bin/sh\necho $$ > "$1"\nexec sleep 30\n')
  await chmod(sleeper, 0o755)
})
after(async () => { await rm(dir, { recursive: true, force: true }) })

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms))
async function until(cond: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await tick()
  }
}
const pidFrom = async (file: string) => { await until(() => readFile(file, 'utf8').then(s => s.trim() !== '', () => false)); return Number((await readFile(file, 'utf8')).trim()) }

test('a job is listed with its kind, label, paths and progress, and ends done', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const { job, done } = startJob({ kind: 'process', label: 'Processing 2 files', paths: ['/inbox/a.flac', '/inbox/b.flac'], unit: 'files' }, async h => {
    h.progress(1, 2)
    await gate
    h.progress(2)
    return { ok: true }
  })
  assert.equal(job.status, 'running')
  assert.equal(getJob(job.id)?.done, 1)
  assert.equal(getJob(job.id)?.total, 2)
  assert.ok(listJobs().some(j => j.id === job.id))
  release()
  await done
  const finished = getJob(job.id)!
  assert.equal(finished.status, 'done')
  assert.equal(finished.done, 2)
  assert.deepEqual(finished.result, { ok: true })
  assert.ok(finished.finishedAt)
})

test('a job that throws ends failed with the error', async () => {
  const { job, done } = startJob({ kind: 'scan', label: 'Scan', paths: [] }, async () => { throw new Error('disk gone') })
  await done
  assert.equal(getJob(job.id)?.status, 'failed')
  assert.equal(getJob(job.id)?.error, 'disk gone')
})

test('a job can end done with a warning, which the event log keeps', async () => {
  const { job, done } = startJob({ kind: 'replaygain', label: 'ReplayGain: Warned', paths: [] }, async h => { h.warn('album gain still differs') })
  await done
  assert.equal(getJob(job.id)?.status, 'done')
  assert.equal(getJob(job.id)?.warning, 'album gain still differs')
  // level 30: warn
  const events = getDb().prepare("SELECT level, message FROM events WHERE source = 'replaygain'").all() as { level: number; message: string }[]
  assert.ok(events.some(e => e.level === 30 && e.message === 'ReplayGain: Warned: album gain still differs'), JSON.stringify(events))
})

test('cancel: the job sees its signal, is cancelling until it stops, then cancelled with its counts, and the event log says so', async () => {
  let sawAbort = false
  const { job, done } = startJob({ kind: 'fix', label: 'Fix', paths: ['/music/A/1.flac'], unit: 'files' }, async h => {
    h.progress(0, 5)
    for (let i = 0; i < 5; i++) {
      if (h.signal.aborted) { sawAbort = true; break }
      await tick(20)
      h.progress(i + 1)
      if (i === 1) cancelJob(job.id)
    }
    // still running after the cancel request: cancelling
    assert.equal(getJob(job.id)?.status, 'cancelling')
  })
  await done
  assert.ok(sawAbort)
  const j = getJob(job.id)!
  assert.equal(j.status, 'cancelled')
  assert.equal(j.done, 2)
  assert.equal(j.total, 5)
  const events = getDb().prepare("SELECT message, details FROM events WHERE source = 'fix'").all() as { message: string; details: string }[]
  assert.ok(events.some(e => e.message === 'Fix cancelled after 2 of 5 files' && JSON.parse(e.details).job === job.id), JSON.stringify(events))
})

test('a job that stops by throwing CancelledError ends cancelled, not failed', async () => {
  const { job, done } = startJob({ kind: 'refetch', label: 'Refetch', paths: [] }, async h => {
    cancelJob(h.id)
    throw new CancelledError()
  })
  await done
  assert.equal(getJob(job.id)?.status, 'cancelled')
  assert.equal(getJob(job.id)?.error, undefined)
})

test('cancelling a finished or unknown job does nothing', async () => {
  const { job, done } = startJob({ kind: 'scan', label: 'Scan', paths: [] }, async () => {})
  await done
  assert.equal(cancelJob(job.id), 'finished')
  assert.equal(cancelJob('nope'), 'not-found')
  assert.equal(getJob(job.id)?.status, 'done')
})

test('runTool inside a job is killed on cancel; the job ends cancelled', async () => {
  const pidFile = join(dir, 'pid1')
  const { job, done } = startJob({ kind: 'process', label: 'Processing', paths: [] }, async () => {
    await runTool(sleeper, [pidFile], { timeoutMs: 60_000, killGraceMs: 200 })
  })
  const pid = await pidFrom(pidFile)
  assert.ok(alive(pid))
  const started = Date.now()
  cancelJob(job.id)
  await done
  assert.ok(Date.now() - started < 5000)
  assert.equal(getJob(job.id)?.status, 'cancelled')
  await until(() => !alive(pid))
})

test('runTool inside uncancellable() is not killed on cancel (a write finishes)', async () => {
  const script = join(dir, 'short.sh')
  await writeFile(script, '#!/bin/sh\necho $$ > "$1"\nsleep 0.5\necho finished\n')
  await chmod(script, 0o755)
  const pidFile = join(dir, 'pid2')
  let out = ''
  const { job, done } = startJob({ kind: 'fix', label: 'Fix', paths: [] }, async () => {
    out = (await uncancellable(() => runTool(script, [pidFile], { timeoutMs: 10_000 }))).stdout
    assert.equal(currentSignal()?.aborted, true, 'the job is still cancelled afterwards')
  })
  await pidFrom(pidFile)
  cancelJob(job.id)
  await done
  assert.equal(out.trim(), 'finished')
  assert.equal(getJob(job.id)?.status, 'cancelled')
})

test('a write job is refused while another job writes the same file or a folder holding it', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const first = startJob({ kind: 'fix', label: 'Fix Album', paths: ['/music/Artist/Album/01.flac'] }, () => gate)
  assert.throws(() => startJob({ kind: 'refetch', label: 'Refetch', paths: ['/music/Artist/Album/01.flac'] }, async () => {}),
    (err: unknown) => err instanceof JobConflictError && /Fix Album/.test(err.message) && err.conflict.id === first.job.id)
  assert.throws(() => startJob({ kind: 'replaygain', label: 'RG', paths: ['/music/Artist'] }, async () => {}), JobConflictError)
  // A read job over the same files is refused too: the files are being written
  assert.throws(() => startJob({ kind: 'refetch', label: 'Preview', paths: ['/music'], access: 'read' }, async () => {}), JobConflictError)
  // Other files are fine
  const other = startJob({ kind: 'fix', label: 'Fix other', paths: ['/music/Artist/Album2/01.flac', '/music/Artist/Album10/01.flac'] }, async () => {})
  await other.done
  assert.deepEqual(heldPaths(['/music/Artist/Album/01.flac', '/music/Artist/Album/02.flac']), ['/music/Artist/Album/01.flac'])
  release()
  await first.done
  assert.deepEqual(heldPaths(['/music/Artist/Album/01.flac']), [])
  const again = startJob({ kind: 'refetch', label: 'Refetch', paths: ['/music/Artist/Album/01.flac'] }, async () => {})
  await again.done
})

test('two read jobs over the same files can run together', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const a = startJob({ kind: 'refetch', label: 'Preview A', paths: ['/music/X'], access: 'read' }, () => gate)
  const b = startJob({ kind: 'refetch', label: 'Preview B', paths: ['/music/X/1.flac'], access: 'read' }, async () => {})
  await b.done
  release()
  await a.done
})

test('only one job of a group runs at a time', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const a = startJob({ kind: 'rebuild', label: 'Rebuild', paths: [], access: 'read', group: 'library-index' }, () => gate)
  assert.throws(() => startJob({ kind: 'scan', label: 'Scan', paths: [], access: 'read', group: 'library-index' }, async () => {}),
    (err: unknown) => err instanceof JobConflictError && /Rebuild is already running/.test(err.message))
  assert.equal(latestJob('rebuild')?.id, a.job.id)
  release()
  await a.done
})

test('a job keeps the events it emits, numbered, for GET /api/jobs/:id/events', async () => {
  let release!: () => void
  const { job, done } = startJob({ kind: 'fix', label: 'Fix', paths: ['/lib/events/a.flac'] }, async h => {
    h.emit({ path: '/lib/events/a.flac', phase: 'tagging' })
    h.emit({ path: '/lib/events/a.flac', phase: 'done' })
    await new Promise<void>(r => { release = r })
  })
  emitJobEvent(job.id, { note: 'from outside' })
  assert.deepEqual(jobEvents(job.id)?.map(e => e.seq), [1, 2, 3])
  assert.deepEqual(jobEvents(job.id, 2)?.map(e => e.event), [{ note: 'from outside' }])
  assert.equal(jobEvents('nope'), undefined)
  release()
  await done
})

test('listeners hear about jobs starting, changing, emitting and finishing', async () => {
  const heard: JobMessage[] = []
  const stop = onJobMessage(m => heard.push(m))
  let release!: () => void
  const { job, done } = startJob({ kind: 'replaygain', label: 'RG', paths: ['/lib/heard'] }, async h => {
    h.progress(1, 3)
    h.emit({ hello: 1 })
    await new Promise<void>(r => { release = r })
  })
  release()
  await done
  stop()
  const mine = heard.filter(m => (m.type === 'job' ? m.job.id : m.jobId) === job.id)
  assert.equal(mine[0].type, 'job')
  assert.ok(mine.some(m => m.type === 'event' && m.seq === 1))
  const last = mine.at(-1)!
  assert.equal(last.type, 'job')
  assert.equal(last.type === 'job' && last.job.status, 'done')
  assert.equal(last.type === 'job' && last.job.done, 1)
  // Nothing after stop()
  const before = heard.length
  startJob({ kind: 'replaygain', label: 'RG2', paths: ['/lib/heard2'] }, async () => {})
  assert.equal(heard.length, before)
})

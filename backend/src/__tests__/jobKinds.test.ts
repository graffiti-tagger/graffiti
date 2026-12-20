// Cancelling each kind of job, with stub tools that sleep (and are killed),
// and real FLAC files for the jobs that write, to show a cancel never
// leaves a half-written file.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac } from './helpers.js'
import { getDb, getTrackByPath } from '../db.js'
import { readConfig, type Config } from '../config.js'
import { initDrivers, driverFor, FlacDriver, BUILT_IN_KEY_TABLES } from '../drivers/index.js'
import { rescanFile } from '../scanner.js'
import { cancelJob, getJob } from '../jobs.js'
import { startProcessRun, startRefetchRun, startLibraryReplayGain, startScan, startRemoveIgnoredTags } from '../jobKinds.js'
import { startBatchJob, waitForBatchJob } from '../batch.js'
import type { ProcessEvent } from '../pipeline/process.js'
import type { RefetchEvent } from '../pipeline/refetchAlbums.js'

const dir = await mkdtemp(join(tmpdir(), 'gt-job-cancel-'))
process.env.GT_DATA_DIR = dir
process.env.GT_CONFIG_DIR = dir
const db = getDb()
after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

const haveTools = async () => await hasBin(BINS.metaflac) && await hasBin(BINS.ffmpeg)
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms))
async function until(cond: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await tick()
  }
}
const sha = async (p: string) => createHash('sha256').update(await readFile(p)).digest('hex')
let n = 0
const fresh = async (name: string) => { const d = join(dir, `${name}-${++n}`); await mkdir(d, { recursive: true }); return d }

/** An executable shell script. */
async function script(name: string, body: string): Promise<string> {
  const p = join(dir, `${name}-${++n}.sh`)
  await writeFile(p, `#!/bin/sh\n${body}\n`)
  await chmod(p, 0o755)
  return p
}

/** A stub tool that records each run's pid in `pids`, then sleeps. */
async function sleeper(pids: string): Promise<string> {
  await mkdir(pids, { recursive: true })
  return script('sleeper', `echo $$ > "${pids}/$$"\nexec sleep 30`)
}
const pidsIn = async (d: string) => (await readdir(d).catch(() => [] as string[])).map(Number)

/** A metaflac that marks each write in `marks`, takes a while over it, then runs the real metaflac. */
async function slowWritingMetaflac(marks: string): Promise<string> {
  await mkdir(marks, { recursive: true })
  return script('metaflac', [
    'case "$*" in',
    `  *--import-tags-from*|*--remove-tag*) touch "${marks}/$$"; sleep 1 ;;`,
    'esac',
    `exec "${BINS.metaflac}" "$@"`,
  ].join('\n'))
}

/** The file decodes without errors, and metaflac reads its tags. */
async function assertWholeFlac(p: string) {
  const { stderr } = await execFileP(BINS.ffmpeg, ['-v', 'error', '-i', p, '-f', 'null', '-'])
  assert.equal(stderr.trim(), '', `${p} decodes cleanly`)
  await execFileP(BINS.metaflac, ['--list', '--block-type=VORBIS_COMMENT', p])
}

async function noWorkFiles(folder: string) {
  assert.deepEqual((await readdir(folder)).filter(f => f.includes('.gt-work-')), [], 'no work files left behind')
}

async function configWith(bins: Partial<Config['bins']>, extra: Partial<Config> = {}): Promise<Config> {
  const base = await readConfig()
  return { ...base, ...extra, bins: { ...base.bins, ...bins } }
}

async function flacs(folder: string, count: number, tags: (i: number) => Record<string, string> = () => ({})): Promise<string[]> {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const p = join(folder, `${String(i + 1).padStart(2, '0')}.flac`)
    await makeSilentFlac(p)
    const extra = tags(i)
    if (Object.keys(extra).length) await new FlacDriver(BUILT_IN_KEY_TABLES.vorbis, BINS.metaflac).writeTags(p, extra)
    out.push(p)
  }
  return out
}

const eventMessages = (source: string) =>
  (db.prepare('SELECT message FROM events WHERE source = ?').all(source) as { message: string }[]).map(e => e.message)

test('processing: cancel kills the running tools, leaves files not started alone, and reports 0 of 7', async t => {
  if (!(await haveTools())) return t.skip('needs metaflac and ffmpeg')
  const inbox = await fresh('inbox')
  const paths = await flacs(inbox, 7)
  const before = await Promise.all(paths.map(sha))
  const pids = join(dir, `pids-${++n}`)
  const config = await configWith({ ffmpeg: await sleeper(pids) }, { inboxPath: inbox })
  const events: ProcessEvent[] = []

  const { job, done } = startProcessRun('process', paths, config, e => events.push(e))
  await until(async () => (await pidsIn(pids)).length === 5) // five files at a time
  const running = await pidsIn(pids)
  assert.ok(running.every(alive))
  assert.equal(cancelJob(job.id), 'cancelling')
  await done

  const info = getJob(job.id)!
  assert.equal(info.status, 'cancelled')
  assert.equal(info.done, 0)
  assert.equal(info.total, 7)
  await until(() => running.every(pid => !alive(pid)))
  assert.equal((await pidsIn(pids)).length, 5, 'the last two files were never started')
  const cancelled = events.filter(e => 'phase' in e && e.phase === 'cancelled').map(e => e.path)
  assert.equal(cancelled.length, 5)
  assert.ok(!events.some(e => 'phase' in e && e.phase === 'error'), 'a cancel is not a failure')
  assert.deepEqual(await Promise.all(paths.map(sha)), before, 'no file changed')
  assert.ok(eventMessages('process').includes('Processing 7 files cancelled after 0 of 7 files'))
})

test('batch: cancel stops processing, promotes nothing and leaves the files in the inbox', async t => {
  if (!(await haveTools())) return t.skip('needs metaflac and ffmpeg')
  const inbox = await fresh('batch-inbox')
  const paths = await flacs(inbox, 2)
  const pids = join(dir, `pids-${++n}`)
  const config = await configWith({ ffmpeg: await sleeper(pids) }, { inboxPath: inbox, libraryPath: await fresh('batch-music') })

  const job = startBatchJob(paths, config, { replaygain: true, promote: true })
  await until(async () => (await pidsIn(pids)).length === 2)
  cancelJob(job.id)
  await waitForBatchJob(job.id)

  assert.equal(job.stage, 'cancelled')
  assert.equal(job.promoted, 0)
  assert.equal(job.failed.length, 0)
  assert.equal(getJob(job.id)?.status, 'cancelled')
  for (const p of paths) await assertWholeFlac(p)
  // The files are free for the next job
  const again = startBatchJob(paths, { ...config, bins: { ...config.bins, ffmpeg: BINS.ffmpeg } }, { replaygain: false, promote: false })
  assert.deepEqual(again.skipped, [])
  cancelJob(again.id)
  await waitForBatchJob(again.id)
})

test('refetch: the album being written finishes whole; the next album is not touched', async t => {
  if (!(await haveTools())) return t.skip('needs metaflac and ffmpeg')
  const library = await fresh('refetch-music')
  const albumA = join(library, 'A'); await mkdir(albumA)
  const albumB = join(library, 'B'); await mkdir(albumB)
  const a = await flacs(albumA, 2, i => ({ artist: 'Artist', albumartist: 'Artist', album: 'Old A', title: `A${i}`, musicbrainz_releaseid: 'rel-a' }))
  const b = await flacs(albumB, 2, i => ({ artist: 'Artist', albumartist: 'Artist', album: 'Old B', title: `B${i}`, musicbrainz_releaseid: 'rel-b' }))
  initDrivers({ metaflac: BINS.metaflac })
  for (const p of [...a, ...b]) await rescanFile(p, driverFor(p))
  const bBefore = await Promise.all(b.map(sha))

  const marks = join(dir, `marks-${++n}`)
  const metaflac = await slowWritingMetaflac(marks)
  initDrivers({ metaflac })
  t.after(() => initDrivers({ metaflac: BINS.metaflac }))
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = String(input)
    const id = url.match(/\/release\/(rel-[ab])\?/)?.[1]
    if (id) return Response.json({ id, title: id === 'rel-a' ? 'New A' : 'New B', date: '2001', 'artist-credit': [{ artist: { name: 'Artist' } }] })
    if (url.includes('coverartarchive.org')) return new Response(null, { status: 404 })
    throw new Error(`Unexpected request: ${url}`)
  })
  const config = await configWith({ metaflac }, { libraryPath: library })
  const events: RefetchEvent[] = []

  const { job, done } = startRefetchRun([...a, ...b], config, e => events.push(e), false)
  // Cancel while the first file's tags are being written
  await until(async () => (await readdir(marks)).length > 0)
  cancelJob(job.id)
  await done

  const info = getJob(job.id)!
  assert.equal(info.status, 'cancelled')
  assert.equal(info.done, 1)
  assert.equal(info.total, 2)
  for (const p of a) {
    await assertWholeFlac(p)
    assert.equal((await driverFor(p).readTags(p)).album, 'New A', 'the album being written was finished')
  }
  await noWorkFiles(albumA)
  assert.deepEqual(await Promise.all(b.map(sha)), bBefore, 'the next album was not touched')
  assert.equal(getTrackByPath(db, b[0])?.album, 'Old B')
  assert.ok(!events.some(e => 'phase' in e && e.phase === 'album' && e.path === b[0]), 'the next album never started')
  assert.ok(eventMessages('refetch').includes('Refetch (4 tracks) cancelled after 1 of 2 albums'))
})

test('refetch: a cancel during the MusicBrainz lookup aborts it, and nothing is written', async t => {
  if (!(await haveTools())) return t.skip('needs metaflac and ffmpeg')
  const library = await fresh('refetch-lookup')
  const paths = await flacs(library, 1, () => ({ artist: 'Artist', albumartist: 'Artist', album: 'Old', title: 'T', musicbrainz_releaseid: 'rel-x' }))
  initDrivers({ metaflac: BINS.metaflac })
  await rescanFile(paths[0], driverFor(paths[0]))
  const before = await sha(paths[0])
  let aborted = false
  let fetching = false
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => new Promise((_, reject) => {
    fetching = true
    init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal!.reason) })
  }))
  const events: RefetchEvent[] = []
  const { job, done } = startRefetchRun(paths, await configWith({}, { libraryPath: library }), e => events.push(e), false)
  await until(() => events.some(e => 'step' in e && e.step === 'resolve'))
  await until(() => fetching) // the lookup is in flight
  cancelJob(job.id)
  await done
  assert.ok(aborted, 'the request was aborted')
  assert.equal(getJob(job.id)?.status, 'cancelled')
  assert.equal(await sha(paths[0]), before)
  const albumEvent = events.find(e => 'phase' in e && e.phase === 'album' && e.status !== 'running')
  assert.equal(albumEvent && 'status' in albumEvent ? albumEvent.status : undefined, 'cancelled')
})

test('remove ignored tags: the file being written finishes; the rest are left alone', async t => {
  if (!(await haveTools())) return t.skip('needs metaflac and ffmpeg')
  const folder = await fresh('ignored')
  const paths = await flacs(folder, 3, i => ({ title: `T${i}`, comment: 'remove me' }))
  initDrivers({ metaflac: BINS.metaflac })
  for (const p of paths) await rescanFile(p, driverFor(p))
  const restBefore = await Promise.all(paths.slice(1).map(sha))
  const marks = join(dir, `marks-${++n}`)
  initDrivers({ metaflac: await slowWritingMetaflac(marks) })
  t.after(() => initDrivers({ metaflac: BINS.metaflac }))

  const { job, done } = startRemoveIgnoredTags(paths, ['comment'], () => {})
  await until(async () => (await readdir(marks)).length > 0)
  cancelJob(job.id)
  await done

  assert.equal(getJob(job.id)?.status, 'cancelled')
  assert.equal(getJob(job.id)?.done, 1)
  await assertWholeFlac(paths[0])
  const tags = await driverFor(paths[0]).readTags(paths[0])
  assert.equal(tags.comment, undefined, 'the write in progress finished')
  assert.equal(tags.title, 'T0')
  await noWorkFiles(folder)
  assert.deepEqual(await Promise.all(paths.slice(1).map(sha)), restBefore)
})

test('library ReplayGain: rsgain is not killed (it writes the files); the next folder is not started', async t => {
  const library = await fresh('rg-music')
  const folders = [join(library, 'A'), join(library, 'B')]
  db.prepare('DELETE FROM tracks').run()
  const rows = db.prepare('INSERT OR REPLACE INTO tracks (path, format, tags_json) VALUES (?, ?, ?)')
  for (const f of folders) { await mkdir(f); rows.run(join(f, '01.flac'), 'flac', '{}') }
  t.after(() => { for (const f of folders) db.prepare('DELETE FROM tracks WHERE path = ?').run(join(f, '01.flac')) })
  const runs = join(dir, `rg-runs-${++n}`)
  await mkdir(runs)
  // Writes a mark when it starts and another when it has finished
  const rsgain = await script('rsgain', `echo start > "${runs}/$$.start"\nsleep 1\necho done > "${runs}/$$.done"`)

  const started = startLibraryReplayGain('missing', await configWith({ rsgain }))!
  assert.equal(started.total, 2)
  await until(async () => (await readdir(runs)).some(f => f.endsWith('.start')))
  cancelJob(started.job.id)
  await started.done

  const files = await readdir(runs)
  assert.equal(files.filter(f => f.endsWith('.start')).length, 1, 'the second folder was not started')
  assert.equal(files.filter(f => f.endsWith('.done')).length, 1, 'the running rsgain finished')
  assert.equal(getJob(started.job.id)?.status, 'cancelled')
})

test('scan: cancel kills the tag reads, keeps existing rows and removes none', async t => {
  if (!(await haveTools())) return t.skip('needs metaflac and ffmpeg')
  const library = await fresh('scan-music')
  for (const name of ['A', 'B']) { await mkdir(join(library, name)); await flacs(join(library, name), 1) }
  // A row for a file that is gone: a finished scan would remove it
  const gone = join(library, 'Gone', '01.flac')
  db.prepare('INSERT INTO tracks (path, format, tags_json) VALUES (?, ?, ?)').run(gone, 'flac', '{}')
  const pids = join(dir, `pids-${++n}`)
  const config = await configWith({ metaflac: await sleeper(pids) }, { libraryPath: library })

  const { job, done } = startScan(false, config)
  await until(async () => (await pidsIn(pids)).length > 0)
  const running = await pidsIn(pids)
  cancelJob(job.id)
  await done

  assert.equal(getJob(job.id)?.status, 'cancelled')
  await until(() => running.every(pid => !alive(pid)))
  assert.ok(getTrackByPath(db, gone), 'no rows removed')
  assert.ok(eventMessages('scan').some(m => /^Library scan cancelled after 0 of 2 files$/.test(m)))
  assert.ok(!eventMessages('scan').some(m => /Scan failed/.test(m)))
})

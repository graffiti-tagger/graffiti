// One place for the long-running operations (batch jobs, processing, Fix,
// refetch, ReplayGain, scans): what is running, how far it got, and a way to
// cancel it.
//
// Cancelling is cooperative. Each job gets an AbortSignal; the job's code
// stops between files, and runTool and the fetch helpers kill a running tool
// or abort a request when the signal fires (see cancel.ts). Tag and art
// writes run uncancellable, so a file being written is always finished.
//
// Two jobs that would touch the same files don't run at once: starting the
// second one is refused with a JobConflictError (HTTP 409).
import { randomUUID } from 'crypto'
import path from 'path'
import { withSignal, isCancelled } from './cancel.js'
import { errorDetails, log } from './eventLog.js'

export type JobKind =
  | 'batch' | 'process' | 'fix' | 'refetch' | 'replaygain' | 'scan' | 'rebuild'
  | 'remove-ignored-tags' | 'acoustid' | 'integrity' | 'audit' | 'organize' | 'recheck' | 'lookup' | 'tag-formats' | 'repair' | 'art'
export type JobStatus = 'running' | 'cancelling' | 'cancelled' | 'done' | 'failed'
/** 'read' jobs only read the files; a 'write' job conflicts with any job on the same files. */
export type JobAccess = 'read' | 'write'

export interface JobSpec {
  kind: JobKind
  /** Shown in the UI and the event log ("Fix", "Refetch 3 albums"). */
  label: string
  /** Files or folders the job touches; a folder covers everything under it. */
  paths: string[]
  access?: JobAccess
  /** Only one job of a group runs at a time, whatever its paths. */
  group?: string
  /** What `done` and `total` count ("files", "albums"). */
  unit?: string
  /** What the job works on, for pages to recognise it ("replaygain:/music/A/B"). */
  key?: string
}

export interface JobInfo {
  id: string
  kind: JobKind
  label: string
  access: JobAccess
  group?: string
  unit: string
  key?: string
  /** How many paths the job holds (the list itself can be long; see GET /api/jobs/:id). */
  pathCount: number
  status: JobStatus
  done: number
  total: number
  startedAt: number
  finishedAt: number | null
  cancelRequestedAt: number | null
  error?: string
  /** A job that finished but did not fully do what it was for says why here (its status stays "done"). */
  warning?: string
  /** What the job returned, or extra state it reports while running. */
  result?: unknown
}

export interface JobHandle {
  readonly id: string
  readonly signal: AbortSignal
  /** Sets how many items are done, and optionally the total. */
  progress(done: number, total?: number): void
  /** Extra state to report (snapshots include it as `result` until the job returns). */
  report(result: unknown): void
  /** Sets the job's warning (see JobInfo.warning). */
  warn(message: string): void
  /** An event for whoever follows the job (GET /api/jobs/stream, GET /api/jobs/:id/events). */
  emit(event: unknown): void
}

/** A job event, numbered from 1 within its job. */
export interface JobEvent { seq: number; event: unknown }

/** What GET /api/jobs/stream sends: a job's new state, or one of its events. */
export type JobMessage =
  | { type: 'job'; job: JobInfo }
  | { type: 'event'; jobId: string; seq: number; event: unknown }

export class JobConflictError extends Error {
  readonly statusCode = 409
  constructor(message: string, readonly conflict: JobInfo) {
    super(message)
    this.name = 'JobConflictError'
  }
}

interface Entry {
  info: JobInfo
  paths: string[]
  /** The job's paths, and every folder above them, for overlap checks. */
  pathSet: Set<string>
  ancestors: Set<string>
  controller: AbortController
  done: Promise<void>
  events: JobEvent[]
  seq: number
}

const jobs = new Map<string, Entry>()
/** Finished jobs kept for GET /api/jobs. */
const KEEP_FINISHED = 50

const isActive = (s: JobStatus) => s === 'running' || s === 'cancelling'
const norm = (p: string) => path.resolve(p)

function ancestorsOf(p: string): string[] {
  const out: string[] = []
  let cur = path.dirname(p)
  while (cur !== path.dirname(cur)) { out.push(cur); cur = path.dirname(cur) }
  out.push(cur)
  return out
}

function overlaps(entry: Entry, p: string): boolean {
  return entry.pathSet.has(p) || entry.ancestors.has(p) || ancestorsOf(p).some(a => entry.pathSet.has(a))
}

const snapshot = (e: Entry): JobInfo => ({ ...e.info })

// Listeners (the shared event stream). Progress is sent at most every
// PROGRESS_MS per job; starting and finishing are sent at once.
const listeners = new Set<(m: JobMessage) => void>()
const PROGRESS_MS = 250
/** Events kept per job; the oldest go first. */
const MAX_EVENTS = 20000
const dirty = new Set<Entry>()
let flushTimer: NodeJS.Timeout | null = null

function broadcast(m: JobMessage): void {
  for (const l of listeners) {
    try { l(m) } catch { /* a listener's failure is its own */ }
  }
}

function changed(e: Entry, now = false): void {
  if (!listeners.size) return
  if (now) {
    dirty.delete(e)
    broadcast({ type: 'job', job: snapshot(e) })
    return
  }
  dirty.add(e)
  flushTimer ??= setTimeout(() => {
    flushTimer = null
    const list = [...dirty]
    dirty.clear()
    for (const d of list) broadcast({ type: 'job', job: snapshot(d) })
  }, PROGRESS_MS)
  flushTimer.unref?.()
}

/** Calls `listener` for every job change and job event. Returns a function that stops it. */
export function onJobMessage(listener: (m: JobMessage) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function emitTo(e: Entry, event: unknown): void {
  const item = { seq: ++e.seq, event }
  e.events.push(item)
  if (e.events.length > MAX_EVENTS) e.events.splice(0, e.events.length - MAX_EVENTS)
  // A change waiting to be sent goes first, so followers see events in order with progress
  if (dirty.has(e)) changed(e, true)
  broadcast({ type: 'event', jobId: e.info.id, ...item })
}

/** Adds an event to a job (for code that started the job and holds only its id). */
export function emitJobEvent(id: string, event: unknown): void {
  const e = jobs.get(id)
  if (e) emitTo(e, event)
}

/** A job's events after `after` (a seq), or undefined for an unknown job. */
export function jobEvents(id: string, after = 0): JobEvent[] | undefined {
  const e = jobs.get(id)
  return e?.events.filter(x => x.seq > after)
}

function conflictFor(spec: JobSpec, paths: string[]): JobConflictError | null {
  const access = spec.access ?? 'write'
  for (const e of jobs.values()) {
    if (!isActive(e.info.status)) continue
    if (spec.group && e.info.group === spec.group) {
      return new JobConflictError(`${e.info.label} is already running. Wait for it to finish or cancel it.`, snapshot(e))
    }
    if (access === 'read' && e.info.access === 'read') continue
    const hit = paths.find(p => overlaps(e, p))
    if (hit) {
      return new JobConflictError(
        `${e.info.label} is already working on ${hit}. Wait for it to finish or cancel it.`, snapshot(e))
    }
  }
  return null
}

/**
 * The paths (of these) that a running job holds, or that are under a folder
 * it holds: the ones a new write job would conflict on.
 */
export function heldPaths(paths: string[]): string[] {
  const active = [...jobs.values()].filter(e => isActive(e.info.status))
  return paths.filter(p => active.some(e => overlaps(e, norm(p))))
}

function prune(): void {
  const finished = [...jobs.values()].filter(e => !isActive(e.info.status))
    .sort((a, b) => (a.info.finishedAt ?? 0) - (b.info.finishedAt ?? 0))
  for (const e of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) jobs.delete(e.info.id)
}

/**
 * Registers a job and starts `body` in the background. Throws
 * JobConflictError when another running job holds the same files (or runs
 * in the same group). `done` resolves when the job has finished, whatever
 * the outcome; it never rejects.
 */
export function startJob<T>(spec: JobSpec, body: (job: JobHandle) => Promise<T>): { job: JobInfo; done: Promise<void> } {
  const paths = [...new Set(spec.paths.map(norm))]
  const conflict = conflictFor(spec, paths)
  if (conflict) throw conflict
  const controller = new AbortController()
  const info: JobInfo = {
    id: randomUUID(), kind: spec.kind, label: spec.label, access: spec.access ?? 'write',
    ...(spec.group ? { group: spec.group } : {}), unit: spec.unit ?? 'items', ...(spec.key ? { key: spec.key } : {}), pathCount: paths.length,
    status: 'running', done: 0, total: 0, startedAt: Date.now(), finishedAt: null, cancelRequestedAt: null,
  }
  const entry: Entry = {
    info, paths, controller, done: Promise.resolve(), events: [], seq: 0,
    pathSet: new Set(paths), ancestors: new Set(paths.flatMap(ancestorsOf)),
  }
  const handle: JobHandle = {
    id: info.id,
    signal: controller.signal,
    progress(done, total) {
      info.done = done
      if (total !== undefined) info.total = total
      changed(entry)
    },
    report(result) { info.result = result; changed(entry) },
    warn(message) { info.warning = message; changed(entry) },
    emit(event) { emitTo(entry, event) },
  }
  jobs.set(info.id, entry)
  changed(entry, true)
  entry.done = withSignal(controller.signal, async () => {
    try {
      const result = await body(handle)
      if (result !== undefined) info.result = result
      info.status = controller.signal.aborted ? 'cancelled' : 'done'
    } catch (err) {
      if (controller.signal.aborted || isCancelled(err)) {
        info.status = 'cancelled'
      } else {
        info.status = 'failed'
        info.error = (err as Error).message
        log.error(spec.kind, `${info.label} failed: ${info.error}`, { details: { job: info.id, ...errorDetails(err) } })
      }
    } finally {
      info.finishedAt = Date.now()
      if (info.status === 'cancelled') {
        const unit = info.unit === 'items' ? '' : ` ${info.unit}`
        log.warn(spec.kind, `${info.label} cancelled after ${info.done} of ${info.total}${unit}`, { details: { job: info.id, done: info.done, total: info.total } })
      }
      if (info.status === 'done' && info.warning) log.warn(spec.kind, `${info.label}: ${info.warning}`, { details: { job: info.id } })
      changed(entry, true)
      prune()
    }
  })
  return { job: snapshot(entry), done: entry.done }
}

export const getJob = (id: string): JobInfo | undefined => {
  const e = jobs.get(id)
  return e && snapshot(e)
}

/** The paths a job holds. */
export const jobPaths = (id: string): string[] | undefined => jobs.get(id)?.paths

/** Newest first. */
export const listJobs = (): JobInfo[] => [...jobs.values()].map(snapshot).sort((a, b) => b.startedAt - a.startedAt)

/** The newest job of this kind (and matching `where`), running or not. */
export const latestJob = (kind: JobKind, where: (job: JobInfo) => boolean = () => true): JobInfo | undefined =>
  listJobs().find(j => j.kind === kind && where(j))

/** Resolves when the job has finished (at once for an unknown job). */
export const waitForJob = (id: string): Promise<void> => jobs.get(id)?.done ?? Promise.resolve()

/** Asks a running job to stop. */
export function cancelJob(id: string): 'cancelling' | 'finished' | 'not-found' {
  const e = jobs.get(id)
  if (!e) return 'not-found'
  if (!isActive(e.info.status)) return 'finished'
  if (e.info.status === 'running') {
    e.info.status = 'cancelling'
    e.info.cancelRequestedAt = Date.now()
    log.info(e.info.kind, `Cancel requested: ${e.info.label}`, { details: { job: id, done: e.info.done, total: e.info.total } })
    changed(e, true)
    e.controller.abort()
  }
  return 'cancelling'
}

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
import type { FastifyInstance } from 'fastify'
import { withSignal, isCancelled } from './cancel.js'
import { errorDetails, log } from './eventLog.js'

export type JobKind =
  | 'batch' | 'process' | 'fix' | 'refetch' | 'replaygain' | 'scan' | 'rebuild'
  | 'remove-ignored-tags' | 'acoustid'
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
}

export interface JobInfo {
  id: string
  kind: JobKind
  label: string
  access: JobAccess
  group?: string
  unit: string
  /** How many paths the job holds (the list itself can be long; see GET /api/jobs/:id). */
  pathCount: number
  status: JobStatus
  done: number
  total: number
  startedAt: number
  finishedAt: number | null
  cancelRequestedAt: number | null
  error?: string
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
}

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
    ...(spec.group ? { group: spec.group } : {}), unit: spec.unit ?? 'items', pathCount: paths.length,
    status: 'running', done: 0, total: 0, startedAt: Date.now(), finishedAt: null, cancelRequestedAt: null,
  }
  const entry: Entry = {
    info, paths, controller, done: Promise.resolve(),
    pathSet: new Set(paths), ancestors: new Set(paths.flatMap(ancestorsOf)),
  }
  const handle: JobHandle = {
    id: info.id,
    signal: controller.signal,
    progress(done, total) {
      info.done = done
      if (total !== undefined) info.total = total
    },
    report(result) { info.result = result },
  }
  jobs.set(info.id, entry)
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

/** The newest job of this kind, running or not. */
export const latestJob = (kind: JobKind): JobInfo | undefined => listJobs().find(j => j.kind === kind)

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
    e.controller.abort()
  }
  return 'cancelling'
}

export function registerJobRoutes(app: FastifyInstance): void {
  app.get('/api/jobs', async () => listJobs())

  app.get<{ Params: { id: string } }>('/api/jobs/:id', async (req, reply) => {
    const job = getJob(req.params.id)
    if (!job) { reply.code(404); return { error: 'job not found' } }
    return { ...job, paths: jobPaths(job.id) }
  })

  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', async (req, reply) => {
    const outcome = cancelJob(req.params.id)
    if (outcome === 'not-found') { reply.code(404); return { error: 'job not found' } }
    if (outcome === 'finished') { reply.code(409); return { error: 'The job has already finished', job: getJob(req.params.id) } }
    reply.code(202)
    return getJob(req.params.id)
  })
}

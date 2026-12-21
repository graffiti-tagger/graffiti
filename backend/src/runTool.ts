// Runs the external tools (metaflac, ffmpeg, fpcalc, rsgain…) with a time
// limit, so a hung process can't stall a batch job forever. The limits are
// generous on purpose: the aim is "never forever", not "fast".
import { execFile, spawn } from 'child_process'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import path from 'path'
// From node:timers, not the global: some tests replace globalThis.setTimeout.
import { setTimeout, clearTimeout } from 'node:timers'
import { log } from './eventLog.js'
import { CancelledError, currentSignal } from './cancel.js'

/** Tag reads and writes on one file (metaflac, vorbiscomment, AtomicParsley). */
export const TAG_TOOL_TIMEOUT_MS = 30_000
/** Extra time per file when one metaflac call reads or writes a whole folder. */
export const TAG_TOOL_PER_FILE_MS = 5_000
/**
 * Tag writes may rewrite the whole file (vorbiscomment always does; metaflac
 * and AtomicParsley when the tags outgrow the padding), so they also get time
 * per MB.
 */
export const TAG_WRITE_MS_PER_MB = 1_000
/** `--version` checks on the tools status page. */
export const VERSION_TIMEOUT_MS = 10_000
/** ffprobe reads headers only. */
export const PROBE_TIMEOUT_MS = 60_000
/** fpcalc decodes only the first two minutes of audio. */
export const FPCALC_TIMEOUT_MS = 120_000
/**
 * Full decodes (ffmpeg integrity and lossless checks): a base plus time per MB
 * of input. ffmpeg decodes FLAC far faster than 1 MB/s even on a slow NAS.
 */
export const DECODE_BASE_MS = 120_000
export const DECODE_MS_PER_MB = 1_000
/** rsgain scans a whole album folder in one call: base plus time per MB of all its files. */
export const REPLAYGAIN_BASE_MS = 300_000
export const REPLAYGAIN_MS_PER_MB = 2_000
/** After SIGTERM, how long a tool gets to exit before SIGKILL. */
export const KILL_GRACE_MS = 5_000

/** A time limit that grows with the total size of `files` (missing files count as 0). */
export async function timeoutForFiles(files: string[], baseMs: number, msPerMB: number): Promise<number> {
  const sizes = await Promise.all(files.map(f => stat(f).then(s => s.size, () => 0)))
  const mb = sizes.reduce((a, b) => a + b, 0) / (1024 * 1024)
  return Math.round(baseMs + mb * msPerMB)
}

/** Time limit for a tag write on `files` in one call. */
export async function tagWriteTimeout(files: string[]): Promise<number> {
  const base = TAG_TOOL_TIMEOUT_MS + Math.max(files.length - 1, 0) * TAG_TOOL_PER_FILE_MS
  return timeoutForFiles(files, base, TAG_WRITE_MS_PER_MB)
}

export interface RunToolOptions {
  timeoutMs: number
  maxBuffer?: number
  env?: NodeJS.ProcessEnv
  /** Written to the tool's stdin, which is then closed. */
  input?: string
  /** The file (or folder) the call is about, for the error message and event log. */
  file?: string
  /** Log a timeout to the event log. Turn off where the caller already logs the error. */
  logTimeout?: boolean
  /** Event log source for a timeout. */
  source?: string
  killGraceMs?: number
  /**
   * Kills the tool (SIGTERM, then SIGKILL) when it fires, and rejects with
   * CancelledError. Defaults to the current job's signal (cancel.ts); pass
   * null to run without one.
   */
  signal?: AbortSignal | null
}

export class ToolTimeoutError extends Error {
  readonly timedOut = true
  constructor(message: string, readonly stdout: string, readonly stderr: string) {
    super(message)
    this.name = 'ToolTimeoutError'
  }
}

/**
 * execFile with a time limit. On timeout the tool gets SIGTERM, then SIGKILL
 * after a grace period, and the promise rejects with a ToolTimeoutError once
 * the process has exited. Other failures reject with execFile's own error
 * (with code, stdout and stderr), as before.
 */
export function runTool(bin: string, args: string[], opts: RunToolOptions): Promise<{ stdout: string; stderr: string }> {
  const name = path.basename(bin)
  const grace = opts.killGraceMs ?? KILL_GRACE_MS
  const signal = opts.signal === undefined ? currentSignal() : opts.signal ?? undefined
  const cancelledError = () => new CancelledError(`${name} stopped: cancelled${opts.file ? ` on ${opts.file}` : ''}`)
  if (signal?.aborted) return Promise.reject(cancelledError())
  return new Promise((resolve, reject) => {
    let timedOut = false
    let cancelled = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), grace)
    }
    const onAbort = () => {
      if (settled || timedOut) return
      cancelled = true
      clearTimeout(timer)
      stop()
    }
    const child = execFile(bin, args, {
      maxBuffer: opts.maxBuffer ?? 1024 * 1024,
      env: opts.env,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      if (cancelled) reject(cancelledError())
      else if (timedOut) reject(timeoutError(stdout, stderr))
      // Same shape as promisified execFile: the error carries the output
      else if (err) reject(Object.assign(err, { stdout, stderr }))
      else resolve({ stdout, stderr })
    })
    const timeoutError = (stdout = '', stderr = '') => {
      const secs = Math.round(opts.timeoutMs / 100) / 10
      const message = `${name} timed out after ${secs}s${opts.file ? ` on ${opts.file}` : ''}`
      if (opts.logTimeout !== false) {
        log.error(opts.source ?? 'tools', message, { path: opts.file ?? null, details: { tool: name, timeoutMs: opts.timeoutMs } })
      }
      return new ToolTimeoutError(message, stdout, stderr)
    }
    const timer = setTimeout(() => {
      if (cancelled) return
      timedOut = true
      stop()
    }, opts.timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    // Settle on exit too: a grandchild holding stdout open would delay the callback.
    child.on('exit', () => {
      if ((!timedOut && !cancelled) || settled) return
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      settled = true
      reject(cancelled ? cancelledError() : timeoutError())
    })
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* the tool exited early; its own error is reported above */ })
      child.stdin.setDefaultEncoding('utf8')
      child.stdin.end(opts.input)
    }
  })
}

export interface SpawnToolOptions {
  timeoutMs: number
  file?: string
  source?: string
  /** Gets stdout as it comes, instead of it being kept. For large binary output. */
  onStdout?: (chunk: Buffer) => void
  /** Resolve with the output when the tool exits with an error, instead of rejecting. */
  allowFailure?: boolean
  signal?: AbortSignal | null
  killGraceMs?: number
  /** Bytes [start, end) of a file, sent to the tool's stdin. */
  stdinRange?: { file: string; start: number; end: number }
}

/**
 * Like runTool, for output too large to buffer (decoded audio): stdout goes
 * to onStdout as it arrives, stderr is kept (the last 1 MB). The same time
 * limit and cancel: the tool is killed and the promise rejects.
 */
export function spawnTool(bin: string, args: string[], opts: SpawnToolOptions): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const name = path.basename(bin)
  const grace = opts.killGraceMs ?? KILL_GRACE_MS
  const signal = opts.signal === undefined ? currentSignal() : opts.signal ?? undefined
  const cancelledError = () => new CancelledError(`${name} stopped: cancelled${opts.file ? ` on ${opts.file}` : ''}`)
  if (signal?.aborted) return Promise.reject(cancelledError())
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let outcome: 'cancelled' | 'timeout' | null = null
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const child = spawn(bin, args, { stdio: [opts.stdinRange ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    // The file sent to stdin: closed however the tool ends (a tool that stops
    // reading early leaves the stream paused, and its file open, otherwise)
    let input: ReturnType<typeof createReadStream> | undefined
    if (opts.stdinRange && child.stdin) {
      const { file, start, end } = opts.stdinRange
      // The tool may stop reading early (an error): its exit says what happened
      child.stdin.on('error', () => { input?.destroy() })
      input = createReadStream(file, { start, end: end - 1 })
      input.on('error', err => { child.kill('SIGKILL'); finish(() => reject(err)) })
      input.pipe(child.stdin)
    }
    const stop = () => {
      input?.destroy()
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), grace)
    }
    const onAbort = () => { if (!outcome) { outcome = 'cancelled'; stop() } }
    const timer = setTimeout(() => { if (!outcome) { outcome = 'timeout'; stop() } }, opts.timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout!.on('data', (chunk: Buffer) => {
      if (opts.onStdout) {
        try { opts.onStdout(chunk) } catch (err) { child.kill('SIGKILL'); finish(() => reject(err)) }
      } else if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 1024 * 1024) stderr = stderr.slice(-1024 * 1024)
    })
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      input?.destroy()
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    child.on('error', err => finish(() => reject(Object.assign(err, { stdout, stderr }))))
    child.on('close', code => finish(() => {
      if (outcome === 'cancelled') return reject(cancelledError())
      if (outcome === 'timeout') {
        const message = `${name} timed out after ${Math.round(opts.timeoutMs / 100) / 10}s${opts.file ? ` on ${opts.file}` : ''}`
        log.error(opts.source ?? 'tools', message, { path: opts.file ?? null, details: { tool: name, timeoutMs: opts.timeoutMs } })
        return reject(new ToolTimeoutError(message, stdout, stderr))
      }
      if (code !== 0 && !opts.allowFailure) {
        return reject(Object.assign(new Error(`${name} exited with code ${code}${opts.file ? ` on ${opts.file}` : ''}`), { code, stdout, stderr }))
      }
      resolve({ stdout, stderr, code })
    }))
  })
}

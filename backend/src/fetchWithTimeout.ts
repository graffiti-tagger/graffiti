// Time limits for outgoing HTTP requests, so a stalled MusicBrainz or AcoustID
// request can't stall a batch job forever.
import { setTimeout, clearTimeout } from 'node:timers'
import { log } from './eventLog.js'
import { CancelledError, currentSignal } from './cancel.js'

/** One MusicBrainz web service request (including its body). */
export const MUSICBRAINZ_TIMEOUT_MS = 30_000
/** One AcoustID request. Batch submissions carry many fingerprints, so they get longer. */
export const ACOUSTID_TIMEOUT_MS = 30_000
export const ACOUSTID_SUBMIT_TIMEOUT_MS = 60_000
/** URL downloads into the inbox: give up when no bytes arrive for this long. */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000

export class FetchTimeoutError extends Error {
  readonly timedOut = true
  constructor(message: string) {
    super(message)
    this.name = 'FetchTimeoutError'
  }
}

const hostOf = (url: string) => { try { return new URL(url).host } catch { return url } }

/**
 * fetch with a time limit that covers the whole request, body included. The
 * body is read into memory before returning, so use it for small API
 * responses only. The returned Response has the same status and headers.
 * A timeout rejects with FetchTimeoutError and is logged to the event log.
 * Cancelling the current job (cancel.ts) aborts the request with CancelledError.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  opts: { source?: string; logTimeout?: boolean } = {},
): Promise<Response> {
  // AbortSignal.timeout runs on Node's internal timers, so tests that replace
  // globalThis.setTimeout don't fire it early.
  const timeout = AbortSignal.timeout(timeoutMs)
  const job = currentSignal()
  if (job?.aborted) throw new CancelledError()
  const signals = [init.signal, timeout, job].filter((s): s is AbortSignal => !!s)
  const signal = signals.length > 1 ? AbortSignal.any(signals) : timeout
  try {
    const res = await fetch(url, { ...init, signal })
    const body = await res.arrayBuffer()
    return new Response(body.byteLength ? body : null, {
      status: res.status, statusText: res.statusText, headers: res.headers,
    })
  } catch (err) {
    if (job?.aborted) throw new CancelledError()
    if (!timeout.aborted) throw err
    const message = `${hostOf(url)} request timed out after ${Math.round(timeoutMs / 100) / 10}s`
    if (opts.logTimeout !== false) {
      log.error(opts.source ?? 'network', message, { details: { url: url.split('?')[0], timeoutMs } })
    }
    throw new FetchTimeoutError(message)
  }
}

/**
 * An abort signal that fires when `touch()` hasn't been called for `idleMs`.
 * For downloads where the total time is unbounded but silence is not.
 */
export function idleTimeout(idleMs: number, label = 'Request'): { signal: AbortSignal; touch: () => void; clear: () => void } {
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => ctrl.abort(new FetchTimeoutError(
      `${label} stalled: no data received for ${Math.round(idleMs / 100) / 10}s`,
    )), idleMs)
    timer.unref()
  }
  touch()
  return { signal: ctrl.signal, touch, clear: () => clearTimeout(timer) }
}

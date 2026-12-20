// The cancel signal of the job the current code runs in. The job runner
// (jobs.ts) sets it, and runTool and the fetch helpers pick it up, so a
// cancel kills a running tool or aborts a request without every function
// in between passing a signal along.
import { AsyncLocalStorage } from 'node:async_hooks'

export class CancelledError extends Error {
  readonly cancelled = true
  constructor(message = 'Cancelled') {
    super(message)
    this.name = 'CancelledError'
  }
}

const store = new AsyncLocalStorage<AbortSignal | undefined>()

/** The current job's signal, or undefined outside a job (and inside uncancellable). */
export const currentSignal = (): AbortSignal | undefined => store.getStore()

/** Runs fn with `signal` as the current job's signal. */
export function withSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return store.run(signal, fn)
}

/**
 * Runs fn so that a cancel can't interrupt it: tools it runs are not killed
 * and requests are not aborted. For writes to a file, so a file being
 * written is always finished.
 */
export function uncancellable<T>(fn: () => T): T {
  return store.run(undefined, fn)
}

export const isCancelled = (err: unknown): boolean =>
  err instanceof CancelledError || (typeof err === 'object' && err !== null && (err as { cancelled?: unknown }).cancelled === true)

/** Throws CancelledError when the current job (or `signal`) has been cancelled. */
export function throwIfCancelled(signal: AbortSignal | undefined = currentSignal()): void {
  if (signal?.aborted) throw new CancelledError()
}

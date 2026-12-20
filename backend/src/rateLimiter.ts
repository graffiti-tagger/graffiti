// Spaces out requests to an external service. One limiter per service, shared
// by every caller in the process, so concurrent jobs and API routes together
// stay under the service's rate limit.
import { CancelledError } from './cancel.js'

export interface Clock {
  now(): number
  /** Waits `ms`; rejects with CancelledError when `signal` aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new CancelledError()); return }
    const onAbort = () => { clearTimeout(timer); reject(new CancelledError()) }
    // setTimeout is looked up on each call, so tests can replace it
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  }),
}

export class RateLimiter {
  /** The earliest time the next request may start. */
  private next = 0

  constructor(readonly minGapMs: number, private readonly clock: Clock = realClock) {}

  /**
   * Waits for this caller's turn: at least minGapMs after the previous
   * caller's. Callers go in the order they called. A cancel stops the wait.
   */
  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new CancelledError()
    const now = this.clock.now()
    const start = Math.max(now, this.next)
    this.next = start + this.minGapMs
    if (start > now) await this.clock.sleep(start - now, signal)
  }

  /** Forgets earlier requests. For tests that ran requests with fake timers. */
  reset(): void {
    this.next = 0
  }

  /** Holds every caller back for `ms` from now, e.g. when the service asks us to slow down. */
  pauseFor(ms: number): void {
    this.next = Math.max(this.next, this.clock.now() + ms)
  }
}

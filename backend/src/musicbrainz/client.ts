// The one way the backend talks to the MusicBrainz web service. Every request
// goes through here: one base URL, one User-Agent, one rate limiter shared by
// every job and API route, retries when MusicBrainz is busy, typed errors, and
// the response mappers in mappers.ts.
import { fetchWithTimeout, FetchTimeoutError, MUSICBRAINZ_TIMEOUT_MS } from '../fetchWithTimeout.js'
import { currentSignal, isCancelled } from '../cancel.js'
import { log } from '../eventLog.js'
import { USER_AGENT } from '../constants.js'
import { RateLimiter, realClock, type Clock } from '../rateLimiter.js'
import type { Config } from '../config.js'
import {
  mapRecording, mapReleaseDetail, mapReleaseSearch,
  type MBRecording, type MBReleaseCandidate, type MBReleaseDetail,
} from './mappers.js'

export * from './mappers.js'

/** The MusicBrainz web service. A mirror setting would change this one value. */
export const MUSICBRAINZ_BASE_URL = 'https://musicbrainz.org/ws/2'
/** The public server allows one request per second. */
export const MUSICBRAINZ_MIN_GAP_MS = 1000
/** Waits before each retry of a 503 or 429 that has no Retry-After. */
export const MUSICBRAINZ_RETRY_DELAYS_MS = [1000, 3000, 5000]
/** Longest Retry-After we honour; a longer one is cut to this. */
const MAX_RETRY_AFTER_MS = 30_000

export interface MusicBrainzCredentials { username: string; password: string }

/** The MusicBrainz account in Settings, or undefined when none is set. */
export function musicbrainzCredentials(config: Pick<Config, 'musicbrainz'>): MusicBrainzCredentials | undefined {
  const mb = config.musicbrainz
  return mb?.username ? { username: mb.username, password: mb.password } : undefined
}

export type MusicBrainzErrorKind = 'not-found' | 'unavailable' | 'bad-response'

export class MusicBrainzError extends Error {
  constructor(
    readonly kind: MusicBrainzErrorKind,
    message: string,
    readonly url: string,
    readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'MusicBrainzError'
  }
}

/** MusicBrainz has no such entity (HTTP 404). */
export class MusicBrainzNotFoundError extends MusicBrainzError {
  constructor(url: string, status = 404) {
    super('not-found', `MusicBrainz HTTP ${status}`, url, status)
    this.name = 'MusicBrainzNotFoundError'
  }
}

/** MusicBrainz could not be reached, timed out, or stayed busy (429, 5xx) after retries. */
export class MusicBrainzUnavailableError extends MusicBrainzError {
  constructor(message: string, url: string, status?: number, options?: { cause?: unknown }) {
    super('unavailable', message, url, status, options)
    this.name = 'MusicBrainzUnavailableError'
  }
}

/** MusicBrainz refused the request (other 4xx) or sent something that isn't JSON. */
export class MusicBrainzBadResponseError extends MusicBrainzError {
  constructor(message: string, url: string, status?: number) {
    super('bad-response', message, url, status)
    this.name = 'MusicBrainzBadResponseError'
  }
}

/** Retry-After as milliseconds: delay-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined
  const secs = Number(value)
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(value) - now
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : undefined
}

export interface MusicBrainzClientOptions {
  baseUrl?: string
  minGapMs?: number
  retryDelaysMs?: number[]
  timeoutMs?: number
  clock?: Clock
}

export class MusicBrainzClient {
  readonly baseUrl: string
  private readonly limiter: RateLimiter
  private readonly retryDelaysMs: number[]
  private readonly timeoutMs: number
  private readonly clock: Clock

  constructor(opts: MusicBrainzClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? MUSICBRAINZ_BASE_URL
    this.clock = opts.clock ?? realClock
    this.limiter = new RateLimiter(opts.minGapMs ?? MUSICBRAINZ_MIN_GAP_MS, this.clock)
    this.retryDelaysMs = opts.retryDelaysMs ?? MUSICBRAINZ_RETRY_DELAYS_MS
    this.timeoutMs = opts.timeoutMs ?? MUSICBRAINZ_TIMEOUT_MS
  }

  /**
   * GET `${baseUrl}/${pathAndQuery}` and parse the JSON. Waits for the rate
   * limiter, retries 503 and 429, and aborts when the current job is
   * cancelled. Throws a MusicBrainzError subclass (or CancelledError), and
   * logs one event when the request finally fails.
   */
  async get(pathAndQuery: string, creds?: MusicBrainzCredentials): Promise<unknown> {
    const url = `${this.baseUrl}/${pathAndQuery}`
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' }
    if (creds?.username && creds?.password) {
      headers['Authorization'] = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
    }
    const signal = currentSignal()
    for (let attempt = 1; ; attempt++) {
      await this.limiter.acquire(signal)
      let res: Response
      try {
        res = await fetchWithTimeout(url, { headers }, this.timeoutMs, { logTimeout: false })
      } catch (err) {
        if (isCancelled(err)) throw err
        const message = err instanceof FetchTimeoutError ? err.message : `MusicBrainz request failed: ${(err as Error).message}`
        throw this.failed(new MusicBrainzUnavailableError(message, url, undefined, { cause: err }), attempt)
      }

      if (res.ok) {
        const text = await res.text()
        try {
          return JSON.parse(text)
        } catch {
          throw this.failed(new MusicBrainzBadResponseError('MusicBrainz sent a response that is not JSON', url, res.status), attempt, text)
        }
      }

      const busy = res.status === 503 || res.status === 429
      if (busy && attempt <= this.retryDelaysMs.length) {
        // Every caller waits, not just this one: the server is busy for all of them
        const wait = parseRetryAfter(res.headers.get('retry-after'), this.clock.now()) ?? this.retryDelaysMs[attempt - 1]
        this.limiter.pauseFor(wait)
        continue
      }
      const body = await res.text().catch(() => '')
      const error = res.status === 404
        ? new MusicBrainzNotFoundError(url, res.status)
        : busy || res.status >= 500
          ? new MusicBrainzUnavailableError(`MusicBrainz HTTP ${res.status}`, url, res.status)
          : new MusicBrainzBadResponseError(`MusicBrainz HTTP ${res.status}`, url, res.status)
      throw this.failed(error, attempt, body)
    }
  }

  /** Forgets earlier requests' rate limit. For tests that ran requests with fake timers. */
  resetRateLimit(): void {
    this.limiter.reset()
  }

  /** Logs a request that failed for good, once, and returns the error to throw. */
  private failed(error: MusicBrainzError, attempts: number, body?: string): MusicBrainzError {
    const level = error.kind === 'not-found' ? 'debug' : error.kind === 'unavailable' ? 'warn' : 'error'
    log[level]('musicbrainz', `MusicBrainz request failed: ${error.message}`, {
      details: {
        url: error.url,
        kind: error.kind,
        ...(error.status ? { status: error.status } : {}),
        attempts,
        ...(body ? { body: body.slice(0, 200) } : {}),
      },
    })
    return error
  }

  /** Release search by artist and album name. No names: no request, no results. */
  async searchReleases(artist: string, album: string, opts: { limit?: number; creds?: MusicBrainzCredentials } = {}): Promise<MBReleaseCandidate[]> {
    const query = [
      artist ? `artist:"${artist.replace(/"/g, '')}"` : '',
      album ? `release:"${album.replace(/"/g, '')}"` : '',
    ].filter(Boolean).join(' AND ')
    if (!query) return []
    const data = await this.get(`release?query=${encodeURIComponent(query)}&fmt=json&limit=${opts.limit ?? 10}&inc=artist-credits+media`, opts.creds)
    return mapReleaseSearch(data)
  }

  /** A recording with the releases it is on. */
  async getRecording(recordingId: string, creds?: MusicBrainzCredentials): Promise<MBRecording> {
    const data = await this.get(
      `recording/${encodeURIComponent(recordingId)}?inc=artists+releases+artist-credits+isrcs+media+release-groups+genres&fmt=json`,
      creds,
    )
    return mapRecording(data)
  }

  /** A release with its labels and full tracklist. */
  async getRelease(releaseId: string, creds?: MusicBrainzCredentials): Promise<MBReleaseDetail> {
    const data = await this.get(
      `release/${encodeURIComponent(releaseId)}?inc=recordings+artist-credits+release-groups+labels+media&fmt=json`,
      creds,
    )
    return mapReleaseDetail(data, releaseId)
  }
}

/** The client every caller shares, so they share its rate limit. */
export const musicbrainz = new MusicBrainzClient()

// Cover art from Apple's iTunes Search API (an opt-in source, off by default).
// An album by barcode (exact) or by artist and title (candidates only), and
// its artwork at a larger size than the 100 px URL the API returns.
// API calls share one rate limiter (Apple documents roughly 20 a minute).
// Image downloads only go to Apple's image hosts over https, never to a
// private address, and follow redirects only within those hosts.
import dns from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { RateLimiter, realClock, type Clock } from '../rateLimiter.js'
import { currentSignal, CancelledError } from '../cancel.js'
import { USER_AGENT } from '../constants.js'
import { normalizeForMatch } from '../albumTitle.js'

const API = 'https://itunes.apple.com'
/** 20 calls a minute. */
export const ITUNES_MIN_GAP_MS = 3000
/** How long every caller waits after Apple says to slow down (403 or 429). */
const BACKOFF_MS = 60_000
const TIMEOUT_MS = 30_000
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_REDIRECTS = 3

/** Image sizes asked for, largest first: the size-segment rewrite is undocumented, so smaller ones are the fallback. */
const SIZES: Record<'original' | '1200' | '500', number[]> = { original: [3000, 1200, 600], 1200: [1200, 600], 500: [500, 600] }
export type ArtworkSize = keyof typeof SIZES | 'thumb'

export interface ITunesAlbum {
  collectionId: number
  title: string
  artist: string
  /** The release year, '' when unknown. */
  year: string
  trackCount: number
  /** Apple's country code for the store, e.g. "USA". */
  country: string
  /** The API's 100 px artwork URL; artworkUrlAt gives other sizes. */
  artworkUrl100: string
  viewUrl: string | null
  /** upc: found by barcode, so it is the release. keyword: a candidate the user must confirm. */
  match: 'upc' | 'keyword'
}

export interface ITunesImage {
  data: Buffer
  mimeType: string
  /** The size asked for (the longest side), or 100 for the thumbnail. */
  size: number
  url: string
}

type LookupResult = Array<{ address: string; family: number }>
export type Lookup = (host: string) => Promise<LookupResult>
const dnsLookup: Lookup = host => dns.promises.lookup(host, { all: true, verbatim: true })

export interface ITunesClientOptions {
  fetch?: typeof fetch
  clock?: Clock
  minGapMs?: number
  lookup?: Lookup
  timeoutMs?: number
  maxImageBytes?: number
}

const COUNTRY = /^[A-Za-z]{2}$/
const UPC = /^\d{8,14}$/

/** The artwork URL at `px` square, by rewriting the "100x100bb.jpg" segment; null when the URL has none. */
export function artworkUrlAt(url: string, px: number): string | null {
  const m = /\/(\d+)x(\d+)bb\.(jpg|png|webp)$/.exec(url)
  return m ? url.slice(0, m.index) + `/${px}x${px}bb.${m[3]}` : null
}

const blocked = new BlockList()
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) blocked.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]] as const) blocked.addSubnet(net, bits, 'ipv6')

/** Loopback, private, link-local, carrier-grade NAT, multicast and reserved addresses, IPv4 or IPv6. */
export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return isPrivateAddress(mapped[1])
  const kind = isIP(address)
  if (kind === 4) return blocked.check(address, 'ipv4')
  if (kind === 6) return blocked.check(address, 'ipv6')
  return true
}

/** Apple's artwork hosts (is1-ssl.mzstatic.com and the like). */
const isArtworkHost = (host: string) => !isIP(host) && /^([a-z0-9-]+\.)*mzstatic\.com$/i.test(host)

/** The URL when it is https to Apple's artwork hosts on the default port, without credentials. Throws otherwise. */
export function artworkUrlShape(url: string): URL {
  let u: URL
  try { u = new URL(url) } catch { throw new Error('not an Apple artwork URL') }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !isArtworkHost(u.hostname)) throw new Error('not an Apple artwork URL')
  return u
}

/**
 * The URL when it is https to Apple's artwork hosts on the default port,
 * without credentials, and every address it resolves to is public. Throws otherwise.
 */
export async function checkArtworkUrl(url: string, lookup: Lookup = dnsLookup): Promise<URL> {
  const u = artworkUrlShape(url)
  const addresses = await lookup(u.hostname)
  if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) throw new Error(`${u.hostname} resolves to a private address`)
  return u
}

interface RankQuery { artist: string; album: string; year?: string; trackCount?: number }

/** 10 for the same name, 4 when one contains the other, else 0. */
function nameScore(want: string, got: string): number {
  const a = normalizeForMatch(want), b = normalizeForMatch(got)
  if (!a || !b) return 0
  if (a === b) return 10
  return a.includes(b) || b.includes(a) ? 4 : 0
}

/**
 * Keyword results, best first: artist and title (edition words such as
 * "- Single" or "(Remastered)" ignored), then the track count, then the year.
 * Albums whose artist or title does not match at all are left out.
 */
export function rankITunesAlbums(albums: ITunesAlbum[], q: RankQuery): ITunesAlbum[] {
  const scored = albums.flatMap((a, i) => {
    const artist = q.artist ? nameScore(q.artist, a.artist) : 0
    const title = q.album ? nameScore(q.album, a.title) : 0
    if ((q.artist && !artist) || (q.album && !title)) return []
    const yearGap = q.year && a.year ? Math.abs(Number(q.year.slice(0, 4)) - Number(a.year)) : NaN
    const trackGap = q.trackCount && a.trackCount ? Math.abs(q.trackCount - a.trackCount) : NaN
    const score = artist + title
      + (yearGap === 0 ? 1 : yearGap === 1 ? 0.5 : 0)
      + (trackGap === 0 ? 1.5 : trackGap <= 2 ? 0.3 : 0)
    return [{ a, i, score }]
  })
  return scored.sort((x, y) => y.score - x.score || x.i - y.i).map(s => s.a)
}

function mapAlbum(r: Record<string, unknown>, match: ITunesAlbum['match']): ITunesAlbum | null {
  if (r.wrapperType !== 'collection' || typeof r.collectionId !== 'number' || typeof r.artworkUrl100 !== 'string') return null
  return {
    collectionId: r.collectionId,
    title: String(r.collectionName ?? ''),
    artist: String(r.artistName ?? ''),
    year: typeof r.releaseDate === 'string' ? r.releaseDate.slice(0, 4) : '',
    trackCount: typeof r.trackCount === 'number' ? r.trackCount : 0,
    country: String(r.country ?? ''),
    artworkUrl100: r.artworkUrl100,
    viewUrl: typeof r.collectionViewUrl === 'string' ? r.collectionViewUrl : null,
    match,
  }
}

export class ITunesClient {
  private readonly fetchImpl: typeof fetch
  private readonly limiter: RateLimiter
  private readonly lookup: Lookup
  private readonly timeoutMs: number
  private readonly maxImageBytes: number

  constructor(opts: ITunesClientOptions = {}) {
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args))
    this.limiter = new RateLimiter(opts.minGapMs ?? ITUNES_MIN_GAP_MS, opts.clock ?? realClock)
    this.lookup = opts.lookup ?? dnsLookup
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS
    this.maxImageBytes = opts.maxImageBytes ?? MAX_IMAGE_BYTES
  }

  private signal(): AbortSignal {
    const job = currentSignal()
    if (job?.aborted) throw new CancelledError()
    const timeout = AbortSignal.timeout(this.timeoutMs)
    return job ? AbortSignal.any([job, timeout]) : timeout
  }

  /** One API call, under the shared rate limit. */
  private async api(path: 'lookup' | 'search', params: Record<string, string>): Promise<Record<string, unknown>[]> {
    await this.limiter.acquire(currentSignal())
    const url = `${API}/${path}?${new URLSearchParams(params)}`
    const res = await this.fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: this.signal() })
    if (res.status === 403 || res.status === 429) this.limiter.pauseFor(BACKOFF_MS)
    if (!res.ok) throw new Error(`iTunes Search API returned ${res.status}`)
    const body = await res.json() as { results?: unknown }
    return Array.isArray(body.results) ? body.results.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : []
  }

  /** The album with this barcode in the store, or null. Exact: a barcode names one release. */
  async lookupUpc(upc: string, country: string): Promise<ITunesAlbum | null> {
    if (!UPC.test(upc) || !COUNTRY.test(country)) return null
    const results = await this.api('lookup', { upc, entity: 'album', country: country.toUpperCase() })
    for (const r of results) {
      const a = mapAlbum(r, 'upc')
      if (a) return a
    }
    return null
  }

  /** Albums found by artist and title, ranked (rankITunesAlbums). Candidates only, never exact. */
  async search(artist: string, album: string, country: string, opts: { year?: string; trackCount?: number } = {}): Promise<ITunesAlbum[]> {
    const term = [artist, album].map(s => s.trim()).filter(Boolean).join(' ')
    if (!term || !COUNTRY.test(country)) return []
    const results = await this.api('search', { term, entity: 'album', country: country.toUpperCase(), limit: '25', media: 'music' })
    const albums = results.flatMap(r => mapAlbum(r, 'keyword') ?? [])
    return rankITunesAlbums(albums, { artist, album, ...opts })
  }

  /**
   * The album's artwork at a size: the coverArtSize setting's size first,
   * then smaller ones (original: 3000, 1200, 600), as the larger sizes are
   * not documented. 'thumb' is the 100 px URL itself. Null when none loads.
   */
  async fetchArtwork(artworkUrl100: string, size: ArtworkSize): Promise<ITunesImage | null> {
    const tries = size === 'thumb'
      ? [{ url: artworkUrl100, px: 100 }]
      : SIZES[size].flatMap(px => { const url = artworkUrlAt(artworkUrl100, px); return url ? [{ url, px }] : [] })
    for (const t of tries) {
      let got: { data: Buffer; mimeType: string } | null = null
      try { got = await this.fetchImage(t.url) } catch (err) { if (err instanceof CancelledError) throw err }
      if (got) return { ...got, size: t.px, url: t.url }
    }
    return null
  }

  /** One image from Apple's artwork hosts, with the URL checks on every redirect, a time limit and a size limit. */
  private async fetchImage(start: string): Promise<{ data: Buffer; mimeType: string } | null> {
    let url = start
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await checkArtworkUrl(url, this.lookup)
      const res = await this.fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal: this.signal() })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!location) return null
        url = new URL(location, url).href
        continue
      }
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return null }
      const mimeType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      const length = Number(res.headers.get('content-length') ?? NaN)
      if (!mimeType.startsWith('image/') || length > this.maxImageBytes) { await res.body?.cancel().catch(() => {}); return null }
      const data = await this.readCapped(res)
      return data && data.length ? { data, mimeType } : null
    }
    return null
  }

  private async readCapped(res: Response): Promise<Buffer | null> {
    if (!res.body) return null
    const chunks: Buffer[] = []
    let total = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > this.maxImageBytes) { await reader.cancel().catch(() => {}); return null }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
}

/** The one client every route and job shares, so they share its rate limit. */
export const itunes = new ITunesClient()

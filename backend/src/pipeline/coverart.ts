// Cover art from the Cover Art Archive (https://coverartarchive.org): the
// front cover of a release, a release's list of images, and one image.
import { fetchWithTimeout } from '../fetchWithTimeout.js'
import { USER_AGENT } from '../constants.js'

const CAA_BASE = 'https://coverartarchive.org'
const MAX_BYTES = 20 * 1024 * 1024
// A stalled download must not hold up an import or refetch indefinitely
const TIMEOUT_MS = 30_000
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface FetchedCover {
  data: Buffer
  mimeType: string
  source: 'release' | 'release-group'
}

async function fetchFront(kind: 'release' | 'release-group', id: string, size: string, timeoutMs: number): Promise<FetchedCover | null> {
  return fetchImage(`${CAA_BASE}/${kind}/${id}/front${size}`, kind, timeoutMs)
}

async function fetchImage(url: string, kind: 'release' | 'release-group', timeoutMs: number): Promise<FetchedCover | null> {
  // fetchWithTimeout follows the redirect to the image, and a cancelled job aborts it.
  // Callers log a failed download, so its timeout isn't logged here too.
  const res = await fetchWithTimeout(url, {
    headers: { 'User-Agent': USER_AGENT },
    redirect: 'follow',
  }, timeoutMs, { logTimeout: false })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Cover Art Archive returned ${res.status}`)
  const mimeType = (res.headers.get('content-type') ?? 'image/jpeg').split(';')[0].trim().toLowerCase()
  if (!mimeType.startsWith('image/')) return null
  const data = Buffer.from(await res.arrayBuffer())
  if (data.length === 0 || data.length > MAX_BYTES) return null
  return { data, mimeType, source: kind }
}

// Tries the specific release first, then falls back to its release group.
// size: '' (original), '-500', '-250' or '-1200'
export async function fetchCoverArt(
  ids: { releaseId?: string | null; releaseGroupId?: string | null },
  size: '' | '-250' | '-500' | '-1200' = '-1200',
  timeoutMs = TIMEOUT_MS,
): Promise<FetchedCover | null> {
  if (ids.releaseId && ID_RE.test(ids.releaseId)) {
    const hit = await fetchFront('release', ids.releaseId, size, timeoutMs)
    if (hit) return hit
  }
  if (ids.releaseGroupId && ID_RE.test(ids.releaseGroupId)) {
    return fetchFront('release-group', ids.releaseGroupId, size, timeoutMs)
  }
  return null
}

export type CoverSize = '' | '-250' | '-500' | '-1200'

export interface CoverArtImage {
  imageId: string
  /** The archive's types: Front, Back, Booklet, Medium, Tray... */
  types: string[]
  front: boolean
  comment: string
  /** The ID3 / FLAC picture type the first type maps to (0, Other, when none fits). */
  pictureType: number
}

export interface CoverArtListing {
  /** The release the images belong to: for a release group, the release the archive picked. */
  releaseId: string
  images: CoverArtImage[]
}

const CAA_PICTURE_TYPES: Record<string, number> = { front: 3, back: 4, booklet: 5, liner: 5, medium: 6 }

/** The picture type for the archive's types: the first one that maps, else 0 (Other). */
export function caaPictureType(types: string[]): number {
  for (const t of types) {
    const n = CAA_PICTURE_TYPES[t.toLowerCase()]
    if (n !== undefined) return n
  }
  return 0
}

/** The images the archive has for a release or release group; null when it has none (404) or the id is invalid. */
export async function listCoverArt(kind: 'release' | 'release-group', id: string, timeoutMs = TIMEOUT_MS): Promise<CoverArtListing | null> {
  if (!ID_RE.test(id)) return null
  const res = await fetchWithTimeout(`${CAA_BASE}/${kind}/${id}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    redirect: 'follow',
  }, timeoutMs, { logTimeout: false })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Cover Art Archive returned ${res.status}`)
  const body = await res.json() as { release?: string; images?: Array<{ id?: unknown; types?: unknown; front?: unknown; comment?: unknown }> }
  const releaseId = /([0-9a-f-]{36})\/?$/i.exec(body.release ?? '')?.[1] ?? (kind === 'release' ? id : '')
  if (!ID_RE.test(releaseId)) return null
  const images = (body.images ?? []).flatMap(img => {
    const imageId = String(img.id ?? '')
    if (!/^\d+$/.test(imageId)) return []
    const types = Array.isArray(img.types) ? img.types.filter((t): t is string => typeof t === 'string') : []
    return [{ imageId, types, front: img.front === true, comment: typeof img.comment === 'string' ? img.comment : '', pictureType: caaPictureType(types) }]
  })
  return { releaseId, images }
}

/** One image of a release, at a size ('' is the original); null when it is not there or the ids are invalid. */
export async function fetchCoverImage(releaseId: string, imageId: string, size: CoverSize = '-1200', timeoutMs = TIMEOUT_MS): Promise<FetchedCover | null> {
  if (!ID_RE.test(releaseId) || !/^\d+$/.test(imageId)) return null
  return fetchImage(`${CAA_BASE}/release/${releaseId}/${imageId}${size}`, 'release', timeoutMs)
}

/** The size suffix for a coverArtSize setting ('1200' when unset). */
export const coverSizeSuffix = (size: string | undefined): CoverSize => size === 'original' ? '' : size === '500' ? '-500' : '-1200'

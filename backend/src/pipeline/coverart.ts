// Fetches front cover art from the Cover Art Archive (https://coverartarchive.org)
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
  // fetchWithTimeout follows the redirect to the image, and a cancelled job aborts it.
  // Callers log a failed download, so its timeout isn't logged here too.
  const res = await fetchWithTimeout(`${CAA_BASE}/${kind}/${id}/front${size}`, {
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

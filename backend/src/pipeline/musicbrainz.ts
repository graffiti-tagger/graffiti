import { fetchWithTimeout, MUSICBRAINZ_TIMEOUT_MS } from '../fetchWithTimeout.js'

export interface MBRelease {
  id: string
  title: string
  date: string
  status: string
  trackNumber: string
  trackCount: number
  discNumber: string
  discCount: number
  totalTracks: number
  labelName: string | null
  labelCatalogNo: string | null
  country: string | null
  format: string | null
  disambiguation: string | null
  releaseGroupId: string
  releaseTrackId: string
  albumArtist: string
}

export interface MBRecording {
  id: string
  title: string
  artist: string
  artistId: string
  durationMs: number | null
  genres: string[]
  releases: MBRelease[]
}

export interface MBReleaseCandidate {
  id: string
  title: string
  artist: string
  date: string
  country: string | null
  format: string | null
  totalTracks: number
  status: string
  score: number
  disambiguation: string | null
  releaseGroupId?: string
}

export class MusicBrainzSearchError extends Error {
  constructor(public readonly status: number) {
    super(`MusicBrainz search HTTP ${status}`)
  }
}

export function formatArtistCredit(credits: Array<{ name?: string; joinphrase?: string; artist?: { name?: string } } | string>): string {
  return credits.map(credit => typeof credit === 'string'
    ? credit
    : (credit.name ?? credit.artist?.name ?? '') + (credit.joinphrase ?? '')).join('')
}

export async function lookupReleasesText(
  artist: string,
  album: string,
  creds?: { username: string; password: string },
  limit = 10,
  beforeRequest?: () => Promise<void>
): Promise<MBReleaseCandidate[]> {
  const headers: Record<string, string> = {
    'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
    Accept: 'application/json',
  }
  if (creds?.username && creds?.password) {
    headers['Authorization'] = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  }
  const parts = [
    artist ? `artist:"${artist.replace(/"/g, '')}"` : '',
    album  ? `release:"${album.replace(/"/g, '')}"` : '',
  ].filter(Boolean).join(' AND ')
  if (!parts) return []
  // Acquire the shared MusicBrainz limiter immediately before issuing the request.
  await beforeRequest?.()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await fetchWithTimeout(
    `https://musicbrainz.org/ws/2/release?query=${encodeURIComponent(parts)}&fmt=json&limit=${limit}&inc=artist-credits+media`,
    { headers }, MUSICBRAINZ_TIMEOUT_MS, { source: 'musicbrainz' }
  )
  if (!res.ok) throw new MusicBrainzSearchError(res.status)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await res.json() as any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data.releases ?? []).map((rel: any) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const media: any[] = rel.media ?? []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ac: any[] = rel['artist-credit'] ?? []
    return {
      id:             rel.id as string,
      title:          (rel.title ?? '') as string,
      artist:         formatArtistCredit(ac),
      date:           (rel.date ?? '') as string,
      country:        (rel.country ?? null) as string | null,
      status:         (rel.status ?? '') as string,
      format:         ([...new Set(media.map(m => m.format).filter(Boolean))] as string[]).join('+') || null,
      totalTracks:    media.reduce((s: number, m: any) => s + (m['track-count'] ?? 0), 0),
      score:          (rel.score ?? 0) as number,
      disambiguation: (rel.disambiguation || null) as string | null,
      ...(rel['release-group']?.id ? { releaseGroupId: rel['release-group'].id as string } : {}),
    }
  })
}

export async function lookupRecording(
  recordingId: string,
  credentials?: { username: string; password: string }
): Promise<MBRecording> {
  const url =
    `https://musicbrainz.org/ws/2/recording/${recordingId}` +
    `?inc=artists+releases+artist-credits+isrcs+media+release-groups+genres&fmt=json`

  const headers: Record<string, string> = {
    'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
    Accept: 'application/json',
  }

  if (credentials?.username && credentials?.password) {
    headers['Authorization'] =
      'Basic ' + Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')
  }

  const res = await fetchWithTimeout(url, { headers }, MUSICBRAINZ_TIMEOUT_MS, { source: 'musicbrainz' })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const hint = body ? `: ${body.slice(0, 120)}` : ''
    throw new Error(`MusicBrainz HTTP ${res.status}${hint}`)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await res.json() as any

  const artistCredit: Array<{ artist?: { id: string; name: string } } | string> =
    data['artist-credit'] ?? []

  const artist = artistCredit
    .map(ac => (typeof ac === 'string' ? ac : ac.artist?.name ?? ''))
    .join('')
  const artistId = (artistCredit.find(ac => typeof ac !== 'string') as { artist?: { id: string } } | undefined)
    ?.artist?.id ?? ''

  const releases: MBRelease[] = (data.releases ?? []).map((rel: any) => {
    const media: any[] = rel.media ?? []
    let trackNumber = ''
    let trackCount = 0
    let discNumber = '1'
    let releaseTrackId = ''
    const discCount = media.length

    // For a recording lookup, each medium only includes the one track that
    // matches the recording — no need to search, just take tracks[0].
    for (let di = 0; di < media.length; di++) {
      const disc = media[di]
      const track = disc.tracks?.[0]
      if (track) {
        trackNumber = track.number ?? String(track.position ?? '')
        trackCount = disc['track-count'] ?? 0
        discNumber = String(di + 1)
        releaseTrackId = track.id ?? ''
        break
      }
    }

    const totalTracks = media.reduce((sum: number, m: any) => sum + (m['track-count'] ?? 0), 0)

    const formats = [...new Set(media.map((m: any) => m.format).filter(Boolean))] as string[]
    const format = formats.length > 0 ? formats.join('+') : null

    return {
      id: rel.id,
      title: rel.title ?? '',
      date: rel.date ?? '',
      status: rel.status ?? '',
      trackNumber,
      trackCount,
      discNumber,
      discCount,
      totalTracks,
      labelName: (rel['label-info'] as any[] | undefined)?.find((li: any) => li.label?.name)?.label?.name ?? null,
      labelCatalogNo: (rel['label-info'] as any[] | undefined)?.find((li: any) => li['catalog-number'])?.['catalog-number'] ?? null,
      country: rel.country ?? null,
      format,
      disambiguation: rel.disambiguation || null,
      releaseGroupId: rel['release-group']?.id ?? '',
      releaseTrackId,
      albumArtist: ((rel['artist-credit'] ?? []) as any[])
        .map((ac: any) => typeof ac === 'string' ? ac : (ac.name ?? ac.artist?.name ?? '') + (ac.joinphrase ?? ''))
        .join(''),
    }
  })

  return {
    id: data.id,
    title: data.title ?? '',
    artist,
    artistId,
    durationMs: data.length ?? null,
    genres: ((data.genres ?? []) as any[])
      .sort((a: any, b: any) => (b.count ?? 0) - (a.count ?? 0))
      .slice(0, 3)
      .map((g: any) => String(g.name ?? ''))
      .filter(Boolean),
    releases,
  }
}

/** Lowercase, strip accents and punctuation, for comparing titles and names. */
export function normalizeMusicBrainzText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** lookupReleasesText, retrying MusicBrainz 503 (rate limit) responses after 1, 3 and 5 seconds. */
export async function lookupReleasesTextWithRetry(
  artist: string,
  album: string,
  creds: { username: string; password: string } | undefined,
  limit: number,
  beforeRequest?: () => Promise<void>,
): Promise<MBReleaseCandidate[]> {
  const delays = [1000, 3000, 5000]
  for (const delay of delays) {
    try {
      return await lookupReleasesText(artist, album, creds, limit, beforeRequest)
    } catch (error) {
      if (!(error instanceof MusicBrainzSearchError) || error.status !== 503) throw error
      await sleep(delay)
    }
  }
  return lookupReleasesText(artist, album, creds, limit, beforeRequest)
}

export interface ReleaseTrack {
  recordingId: string
  trackId: string
  title: string
  /** Track number as printed on the release ("1", "A1", ...). */
  number: string
  /** 1-based position on its medium. */
  position: number
  discNumber: number
  discCount: number
  /** Track artist credit, e.g. "Joe Strummer & The 101ers". */
  artist: string
  artistId: string
}

export interface ReleaseTracklist {
  id: string
  title: string
  date: string
  artist: string
  artistId: string
  releaseGroupId: string
  tracks: ReleaseTrack[]
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function firstArtistId(credits: any[]): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (credits ?? []).find((c: any) => typeof c !== 'string' && c.artist?.id)?.artist?.id ?? ''
}

/** Fetch a release with its full tracklist and per-track artist credits. */
export async function fetchReleaseTracklist(
  releaseId: string,
  creds?: { username: string; password: string },
  beforeRequest?: () => Promise<void>,
): Promise<ReleaseTracklist> {
  const headers: Record<string, string> = {
    'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
    Accept: 'application/json',
  }
  if (creds?.username && creds?.password) {
    headers['Authorization'] = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  }
  await beforeRequest?.()
  const res = await fetchWithTimeout(
    `https://musicbrainz.org/ws/2/release/${encodeURIComponent(releaseId)}?inc=recordings+artist-credits+release-groups&fmt=json`,
    { headers }, MUSICBRAINZ_TIMEOUT_MS, { source: 'musicbrainz' },
  )
  if (!res.ok) throw new Error(`MusicBrainz HTTP ${res.status}`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rel = await res.json() as any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const media: any[] = rel.media ?? []
  const releaseCredit = rel['artist-credit'] ?? []
  const tracks: ReleaseTrack[] = media.flatMap((m, di) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (m.tracks ?? []).map((t: any) => {
      const credit = t['artist-credit'] ?? t.recording?.['artist-credit'] ?? releaseCredit
      return {
        recordingId: t.recording?.id ?? '',
        trackId:     t.id ?? '',
        title:       t.title || t.recording?.title || '',
        number:      t.number ?? String(t.position ?? ''),
        position:    Number(t.position) || 0,
        discNumber:  Number(m.position) || di + 1,
        discCount:   media.length,
        artist:      formatArtistCredit(credit),
        artistId:    firstArtistId(credit),
      }
    }),
  )
  return {
    id:             rel.id ?? releaseId,
    title:          rel.title ?? '',
    date:           rel.date ?? '',
    artist:         formatArtistCredit(releaseCredit),
    artistId:       firstArtistId(releaseCredit),
    releaseGroupId: rel['release-group']?.id ?? '',
    tracks,
  }
}

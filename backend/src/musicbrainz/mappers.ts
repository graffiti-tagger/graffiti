// MusicBrainz JSON responses → the app's types. The only place that knows the
// shape of MusicBrainz responses; client.ts is the only caller.
/* eslint-disable @typescript-eslint/no-explicit-any */

/** A release as listed on a recording: the recording's place on it. */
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

/** One result of a release search. */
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

export interface MBReleaseTrack {
  recordingId: string
  trackId: string
  title: string
  /** Track number as printed on the release ("1", "A1", ...). */
  number: string
  /** 1-based position on its medium. */
  position: number
  discNumber: number
  discCount: number
  /** Tracks on this track's medium. */
  trackCount: number
  /** Track artist credit, e.g. "Joe Strummer & The 101ers". */
  artist: string
  artistId: string
  /** The track's length on this release (ms), or the recording's; null when MusicBrainz has none. */
  lengthMs?: number | null
}

/** A release looked up by ID, with its full tracklist. */
export interface MBReleaseDetail {
  id: string
  title: string
  date: string
  status: string
  country: string | null
  /** Release artist credit. */
  artist: string
  artistId: string
  releaseGroupId: string
  labelName: string | null
  labelCatalogNo: string | null
  /** The release's barcode (UPC/EAN), when MusicBrainz has one. */
  barcode?: string | null
  discCount: number
  totalTracks: number
  tracks: MBReleaseTrack[]
}

type ArtistCredit = Array<{ name?: string; joinphrase?: string; artist?: { id?: string; name?: string } } | string>

/** "Johnny Cash feat. Joe Strummer": credited names with their join phrases. */
export function formatArtistCredit(credits: ArtistCredit | undefined): string {
  return (credits ?? []).map(credit => typeof credit === 'string'
    ? credit
    : (credit.name ?? credit.artist?.name ?? '') + (credit.joinphrase ?? '')).join('')
}

/** The first credited artist's MBID. */
export function firstArtistId(credits: ArtistCredit | undefined): string {
  for (const c of credits ?? []) if (typeof c !== 'string' && c.artist?.id) return c.artist.id
  return ''
}

/** Lowercase, strip accents and punctuation, for comparing titles and names. */
export function normalizeMusicBrainzText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function formatOf(media: any[]): string | null {
  return [...new Set(media.map(m => m.format).filter(Boolean))].join('+') || null
}

function trackTotal(media: any[]): number {
  return media.reduce((sum: number, m: any) => sum + (m['track-count'] ?? 0), 0)
}

function labelOf(rel: any): { labelName: string | null; labelCatalogNo: string | null } {
  const info: any[] = rel['label-info'] ?? []
  return {
    labelName: info.find(li => li.label?.name)?.label?.name ?? null,
    labelCatalogNo: info.find(li => li['catalog-number'])?.['catalog-number'] ?? null,
  }
}

/** A release in a recording lookup. Its media list only the medium holding the recording. */
export function mapRecordingRelease(rel: any): MBRelease {
  const media: any[] = rel.media ?? []
  let trackNumber = ''
  let trackCount = 0
  let discNumber = '1'
  let releaseTrackId = ''
  for (let di = 0; di < media.length; di++) {
    const track = media[di].tracks?.[0]
    if (!track) continue
    trackNumber = track.number ?? String(track.position ?? '')
    trackCount = media[di]['track-count'] ?? 0
    discNumber = String(Number(media[di].position) || di + 1)
    releaseTrackId = track.id ?? ''
    break
  }
  return {
    id: rel.id,
    title: rel.title ?? '',
    date: rel.date ?? '',
    status: rel.status ?? '',
    trackNumber,
    trackCount,
    discNumber,
    discCount: media.length,
    totalTracks: trackTotal(media),
    ...labelOf(rel),
    country: rel.country ?? null,
    format: formatOf(media),
    disambiguation: rel.disambiguation || null,
    releaseGroupId: rel['release-group']?.id ?? '',
    releaseTrackId,
    albumArtist: formatArtistCredit(rel['artist-credit']),
  }
}

export function mapRecording(data: any): MBRecording {
  const credit = data['artist-credit'] ?? []
  return {
    id: data.id,
    title: data.title ?? '',
    artist: formatArtistCredit(credit),
    artistId: firstArtistId(credit),
    durationMs: data.length ?? null,
    genres: ((data.genres ?? []) as any[])
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
      .slice(0, 3)
      .map(g => String(g.name ?? ''))
      .filter(Boolean),
    releases: (data.releases ?? []).map(mapRecordingRelease),
  }
}

export function mapReleaseCandidate(rel: any): MBReleaseCandidate {
  const media: any[] = rel.media ?? []
  return {
    id: rel.id,
    title: rel.title ?? '',
    artist: formatArtistCredit(rel['artist-credit']),
    date: rel.date ?? '',
    country: rel.country ?? null,
    status: rel.status ?? '',
    format: formatOf(media),
    totalTracks: trackTotal(media),
    score: rel.score ?? 0,
    disambiguation: rel.disambiguation || null,
    ...(rel['release-group']?.id ? { releaseGroupId: rel['release-group'].id as string } : {}),
  }
}

export function mapReleaseSearch(data: any): MBReleaseCandidate[] {
  return (data.releases ?? []).map(mapReleaseCandidate)
}

/** A release lookup. `requestedId` stands in when the response has no ID. */
export function mapReleaseDetail(rel: any, requestedId = ''): MBReleaseDetail {
  const media: any[] = rel.media ?? []
  const releaseCredit = rel['artist-credit'] ?? []
  const tracks: MBReleaseTrack[] = media.flatMap((m, di) =>
    (m.tracks ?? []).map((t: any) => {
      const credit = t['artist-credit'] ?? t.recording?.['artist-credit'] ?? releaseCredit
      return {
        recordingId: t.recording?.id ?? '',
        trackId: t.id ?? '',
        title: t.title || t.recording?.title || '',
        number: t.number ?? String(t.position ?? ''),
        position: Number(t.position) || 0,
        discNumber: Number(m.position) || di + 1,
        discCount: media.length,
        trackCount: m['track-count'] ?? 0,
        artist: formatArtistCredit(credit),
        artistId: firstArtistId(credit),
        lengthMs: typeof t.length === 'number' ? t.length : typeof t.recording?.length === 'number' ? t.recording.length : null,
      }
    }),
  )
  return {
    id: rel.id ?? requestedId,
    title: rel.title ?? '',
    date: rel.date ?? '',
    status: rel.status ?? '',
    country: rel.country ?? null,
    artist: formatArtistCredit(releaseCredit),
    artistId: firstArtistId(releaseCredit),
    releaseGroupId: rel['release-group']?.id ?? '',
    ...labelOf(rel),
    barcode: typeof rel.barcode === 'string' && rel.barcode ? rel.barcode : null,
    discCount: media.length,
    totalTracks: trackTotal(media),
    tracks,
  }
}

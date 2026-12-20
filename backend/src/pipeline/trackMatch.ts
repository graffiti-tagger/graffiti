import { normalizeMusicBrainzText } from '../musicbrainz/client.js'

/** What we know about a local file when matching it to a release's tracklist. */
export interface FileTrackInfo {
  path: string
  tracknumber?: string
  discnumber?: string
  title?: string
  /** MusicBrainz recording from a fingerprint match, if any. */
  recordingId?: string
}

export interface MatchableTrack {
  recordingId: string
  title: string
  number: string
  position: number
  discNumber: number
}

/** Leading integer of a tag value: "3", "03" and "3/11" all give 3. */
export function parseTagNumber(value: string | undefined | null): number | null {
  const m = /^\s*(\d+)/.exec(String(value ?? ''))
  return m ? Number(m[1]) : null
}

function trackNumberOf(track: MatchableTrack): number | null {
  return track.position || parseTagNumber(track.number)
}

/**
 * Match local files to tracks on a release. Returns, for each file path, the
 * index of its track in `tracks`, or null when it can't be matched reliably.
 * Each track is used at most once. Never falls back to list order.
 *
 * 1. Recording ID, when the file's fingerprint matched a recording on this release.
 * 2. Disc and track number from the file's tags. On a multi-disc release, a file
 *    without a disc number only matches if its title agrees.
 * 3. Title, when exactly one remaining track has that title.
 */
export function matchFilesToTracks(
  files: FileTrackInfo[],
  tracks: MatchableTrack[],
): Record<string, number | null> {
  const result: Record<string, number | null> = {}
  const used = new Set<number>()
  const pending = new Set(files.map(f => f.path))
  const discCount = new Set(tracks.map(t => t.discNumber)).size
  const sameTitle = (a: string | undefined, b: string) =>
    !!a && normalizeMusicBrainzText(a) !== '' && normalizeMusicBrainzText(a) === normalizeMusicBrainzText(b)

  const assign = (path: string, index: number) => {
    result[path] = index
    used.add(index)
    pending.delete(path)
  }

  // 1. Recording ID
  for (const file of files) {
    if (!file.recordingId) continue
    const index = tracks.findIndex((t, i) => !used.has(i) && t.recordingId === file.recordingId)
    if (index >= 0) assign(file.path, index)
  }

  // 2. Disc and track number
  for (const file of files) {
    if (!pending.has(file.path)) continue
    const trackNo = parseTagNumber(file.tracknumber)
    if (trackNo == null) continue
    const fileDisc = parseTagNumber(file.discnumber)
    const disc = discCount > 1 ? fileDisc : 1
    const index = tracks.findIndex((t, i) =>
      !used.has(i) &&
      trackNumberOf(t) === trackNo &&
      (disc == null ? sameTitle(file.title, t.title) : (discCount > 1 ? t.discNumber === disc : true)),
    )
    if (index >= 0) assign(file.path, index)
  }

  // 3. Unique title
  for (const file of files) {
    if (!pending.has(file.path)) continue
    const candidates = tracks
      .map((t, i) => ({ t, i }))
      .filter(({ t, i }) => !used.has(i) && sameTitle(file.title, t.title))
    if (candidates.length === 1) assign(file.path, candidates[0].i)
  }

  for (const path of pending) result[path] = null
  return result
}

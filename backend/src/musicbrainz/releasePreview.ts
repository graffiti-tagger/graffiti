// The tags a MusicBrainz release would give each file, next to the file's
// current values. Used by every release picker; the UI shows only the tags
// that change and lets the user untick any of them.
import path from 'path'
import type { MBReleaseDetail, MBReleaseTrack } from './client.js'
import { matchFilesToTracks } from '../pipeline/trackMatch.js'
import { fileIdentifiers } from '../pipeline/process.js'
import { preserveMorePreciseDate } from '../pipeline/refetchAlbums.js'
import { toLogicalTags } from '../tagKeys.js'

export interface PreviewInputFile {
  path: string
  /** The file's tags as the driver reads them. */
  tags: Record<string, unknown>
  /** Recording from a fingerprint match; beats the file's tags when matching tracks. */
  recordingId?: string
  acoustidId?: string
}

export interface PreviewFile {
  path: string
  filename: string
  /** Matched to a track on the release. Unmatched files get only album tags. */
  matched: boolean
  /** The file's value of each proposed tag ('' when it has none). */
  current: Record<string, string>
  proposed: Record<string, string>
  /** Tags the user chose to keep last time (saved tag preferences). */
  keep: string[]
}

export interface ReleasePreview {
  release: {
    id: string; title: string; artist: string; date: string; country: string | null; status: string
    releaseGroupId: string; labelName: string | null; labelCatalogNo: string | null
    discCount: number; totalTracks: number
  }
  files: PreviewFile[]
}

const first = (v: unknown): string => String(Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim()

/** The tags `release` gives a file; `track` is the file's track on it, or null when unmatched. */
export function proposedTags(
  release: MBReleaseDetail,
  track: MBReleaseTrack | null,
  current: Record<string, string>,
  opts: { acoustidId?: string },
): Record<string, string> {
  const tags: Record<string, string> = {
    album: release.title,
    albumartist: release.artist,
    date: release.date ? preserveMorePreciseDate(current.date || undefined, release.date) : '',
    label: release.labelName ?? '',
    catalognumber: release.labelCatalogNo ?? '',
    musicbrainz_releaseid: release.id,
    musicbrainz_releasegroupid: release.releaseGroupId,
    musicbrainz_albumartistid: release.artistId,
  }
  if (track) {
    Object.assign(tags, {
      title: track.title,
      artist: track.artist || release.artist,
      tracknumber: track.number,
      tracktotal: track.trackCount ? String(track.trackCount) : '',
    })
    // A single-disc release only fills in a disc number the file already uses
    if (track.discCount > 1 || current.discnumber) {
      tags.discnumber = String(track.discNumber)
      tags.disctotal = String(track.discCount)
    }
    Object.assign(tags, {
      musicbrainz_recordingid: track.recordingId,
      musicbrainz_releasetrackid: track.trackId,
      musicbrainz_artistid: track.artistId || release.artistId,
    })
  }
  if (opts.acoustidId) tags.acoustid_id = opts.acoustidId
  return Object.fromEntries(Object.entries(tags).filter(([, v]) => v))
}

/** Each file's current and proposed tags for `release`. Files are matched to tracks by recording, disc/track number or title. */
export function previewRelease(
  release: MBReleaseDetail,
  files: PreviewInputFile[],
  prefs: Map<string, Set<string>>,
): ReleasePreview {
  const read = files.map(f => {
    const logical = toLogicalTags(f.tags)
    const ids = fileIdentifiers(f.tags)
    const value = (key: string): string => {
      // The recording and release IDs under older names count as the file's value
      if (key === 'musicbrainz_recordingid') return ids.recordingIds[0] ?? ''
      if (key === 'musicbrainz_releaseid') return ids.releaseIds[0] ?? ''
      return first(logical[key])
    }
    return { file: f, value, recordingId: f.recordingId || ids.recordingIds[0] }
  })
  const assignments = matchFilesToTracks(read.map(r => ({
    path: r.file.path,
    tracknumber: r.value('tracknumber'),
    discnumber: r.value('discnumber'),
    title: r.value('title'),
    recordingId: r.recordingId,
  })), release.tracks)

  return {
    release: {
      id: release.id, title: release.title, artist: release.artist, date: release.date,
      country: release.country, status: release.status, releaseGroupId: release.releaseGroupId,
      labelName: release.labelName, labelCatalogNo: release.labelCatalogNo,
      discCount: release.discCount, totalTracks: release.totalTracks,
    },
    files: read.map(({ file, value }) => {
      const index = assignments[file.path]
      const track = index == null ? null : release.tracks[index] ?? null
      const proposed = proposedTags(release, track, { date: value('date'), discnumber: value('discnumber') }, { acoustidId: file.acoustidId })
      return {
        path: file.path,
        filename: path.basename(file.path),
        matched: !!track,
        current: Object.fromEntries(Object.keys(proposed).map(k => [k, value(k)])),
        proposed,
        keep: [...(prefs.get(file.path) ?? [])],
      }
    }),
  }
}

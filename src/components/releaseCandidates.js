// Ranking of MusicBrainz release candidates for an album in the review dialog.
//
// Candidates come from two places:
//  - fingerprint matches: every release containing a file's fingerprinted
//    recording, with how many of the album's files point at it;
//  - the album search by the files' album artist and album tags.
// They are merged and ranked by how well they fit the files, so one track's
// fingerprint can't override an album whose tags clearly name another release.
// A release the files are already tagged with (its MusicBrainz release ID)
// ranks first, so it is the one proposed; the user can still pick another.

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

// fileResults: [{ path, result }] where result is the pipeline's FileResult.
export function fingerprintReleases(fileResults) {
  const byId = new Map()
  for (const { path, result } of fileResults) {
    for (const rel of result?.bestMatch?.releases ?? []) {
      let entry = byId.get(rel.id)
      if (!entry) {
        entry = { release: rel, paths: new Set() }
        byId.set(rel.id, entry)
      }
      entry.paths.add(path)
    }
  }
  return [...byId.values()]
}

export function rankReleaseCandidates({ fingerprint = [], search = [], album = '', albumArtist = '', fileCount = 0, fileReleaseIds = [] }) {
  const byId = new Map()
  const get = (id, base) => {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        title: base.title ?? '',
        artist: base.artist ?? base.albumArtist ?? '',
        date: base.date ?? '',
        country: base.country ?? null,
        format: base.format ?? null,
        totalTracks: base.totalTracks ?? 0,
        status: base.status ?? '',
        disambiguation: base.disambiguation ?? null,
        support: 0,
        searchScore: null,
      })
    }
    return byId.get(id)
  }
  for (const { release, paths } of fingerprint) {
    get(release.id, release).support = paths.size
  }
  for (const rel of search) {
    const c = get(rel.id, rel)
    c.searchScore = rel.score ?? null
    if (!c.artist) c.artist = rel.artist ?? ''
  }

  const nAlbum = normalizeText(album)
  const nArtist = normalizeText(albumArtist)
  const ranked = [...byId.values()].map(c => {
    const titleMatch = !!nAlbum && normalizeText(c.title) === nAlbum
    const trackCountMatch = fileCount > 0 && c.totalTracks === fileCount
    const artistMatch = !!nArtist && normalizeText(c.artist) === nArtist
    const isCurrent = fileReleaseIds.includes(c.id)
    const rank =
      (isCurrent ? 20 : 0) +
      (titleMatch ? 4 : 0) +
      (trackCountMatch ? 3 : 0) +
      (artistMatch ? 1 : 0) +
      (fileCount > 0 ? 2 * Math.min(c.support / fileCount, 1) : 0) +
      (c.searchScore != null ? c.searchScore / 100 : 0)
    return { ...c, titleMatch, trackCountMatch, artistMatch, isCurrent, rank }
  })
  ranked.sort((a, b) => b.rank - a.rank)
  return ranked
}

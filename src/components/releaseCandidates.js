// Ranking of MusicBrainz release candidates for an album. The one ranking used
// by every release picker (library refetch, inbox review, batch refetch).
//
// Candidates come from:
//  - fingerprint matches: the releases of each file's fingerprinted recording,
//    with how many of the album's files point at each. A recording lookup lists
//    only the medium the recording is on, so their track counts are partial;
//  - the album search by artist and album name (full track counts);
//  - full release lookups (`details`), e.g. the album's own release or one the
//    user has selected, which replace partial counts.
//
// Order: the album's own release (its MusicBrainz release ID, labelled
// "current"), then a release in the album's release group, then the same track
// count as the files, then the same title, then the same artist. Fingerprint
// support and search score only order releases that are equal on those; they
// never break a tie. A tie at the top is never proposed: the user picks.

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

// perFile: [{ path, releases }] where releases are a recording lookup's releases.
export function fingerprintReleases(perFile) {
  const byId = new Map()
  for (const { path, releases } of perFile) {
    for (const rel of releases ?? []) {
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

const TIER = ['isCurrent', 'sameGroup', 'trackCountMatch', 'titleMatch', 'artistMatch']

function compareTier(a, b) {
  for (const k of TIER) if (a[k] !== b[k]) return a[k] ? -1 : 1
  return 0
}

export function rankReleaseCandidates({
  fingerprint = [], search = [], details = [],
  album = '', albumArtist = '', fileCount = 0,
  fileReleaseIds = [], fileReleaseGroupIds = [],
}) {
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
        discCount: null,
        partial: true,
        status: base.status ?? '',
        disambiguation: base.disambiguation ?? null,
        releaseGroupId: base.releaseGroupId || null,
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
    c.totalTracks = rel.totalTracks ?? c.totalTracks
    c.partial = false
    if (rel.format) c.format = rel.format
    if (rel.artist) c.artist = rel.artist
    if (!c.releaseGroupId && rel.releaseGroupId) c.releaseGroupId = rel.releaseGroupId
  }
  for (const rel of details) {
    const c = get(rel.id, rel)
    c.totalTracks = rel.totalTracks ?? c.totalTracks
    c.discCount = rel.discCount ?? null
    c.partial = false
    if (rel.artist) c.artist = rel.artist
    if (rel.releaseGroupId) c.releaseGroupId = rel.releaseGroupId
  }

  const nAlbum = normalizeText(album)
  const nArtist = normalizeText(albumArtist)
  const ranked = [...byId.values()].map(c => ({
    ...c,
    isCurrent: fileReleaseIds.includes(c.id),
    sameGroup: !!c.releaseGroupId && fileReleaseGroupIds.includes(c.releaseGroupId),
    trackCountMatch: !c.partial && fileCount > 0 && c.totalTracks === fileCount,
    titleMatch: !!nAlbum && normalizeText(c.title) === nAlbum,
    artistMatch: !!nArtist && normalizeText(c.artist) === nArtist,
  }))
  ranked.sort((a, b) => compareTier(a, b)
    || b.support - a.support
    || (b.searchScore ?? -1) - (a.searchScore ?? -1))
  const top = ranked[0]
  const tiedCount = top ? ranked.filter(c => compareTier(c, top) === 0).length : 0
  return ranked.map(c => ({ ...c, tiedTop: tiedCount > 1 && compareTier(c, top) === 0 }))
}

/**
 * The release to select before the user picks one: the top-ranked release when
 * something about the files points at it and no other release is as good.
 * Otherwise null.
 */
export function proposedRelease(ranked) {
  const top = ranked[0]
  if (!top || top.tiedTop) return null
  return TIER.some(k => top[k]) ? top : null
}

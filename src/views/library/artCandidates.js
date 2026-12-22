// The art step's candidates from every enabled source: the Cover Art Archive
// (the release, its release group, releases found by artist and album) and
// Apple iTunes (by barcode, or by artist and album). The best one is picked
// for the user; the rest are offered under "Show more options".

const SIZE_FLOOR = { original: 1200, 1200: 1200, 500: 500 }

/**
 * Every candidate, in source order, each with its source (caa / itunes),
 * how it was matched (release-id, release-group, upc, keyword) and whether
 * that match is exact. An archive image found twice is listed once.
 * archive: GET /api/art/candidates; search: POST /api/art/search;
 * itunes: POST /api/art/itunes. iTunes is left out for picture types other
 * than the front cover (3), as it only has fronts.
 */
export function gatherCandidates({ archive, ids, search, itunes, pictureType = 3 }) {
  const out = []
  const seen = new Set()
  const add = c => { if (!seen.has(c.key)) { seen.add(c.key); out.push(c) } }
  const caa = (listing, match, release = null) => {
    for (const img of listing?.images ?? []) {
      add({
        key: `${listing.releaseId}/${img.imageId}`, source: 'caa', match, exact: !!ids?.releaseId && listing.releaseId === ids.releaseId,
        pictureType: img.pictureType, thumbUrl: img.thumbUrl, releaseId: listing.releaseId, img, release,
      })
    }
  }
  caa(archive?.release, 'release-id')
  caa(archive?.releaseGroup, 'release-group')
  for (const r of search?.releases ?? []) caa({ releaseId: r.imageReleaseId ?? r.id, images: r.images }, 'keyword', r)
  if (pictureType === 3 && itunes?.enabled) {
    for (const a of itunes.albums ?? []) {
      add({ key: `itunes/${a.collectionId}`, source: 'itunes', match: a.match, exact: a.match === 'upc', pictureType: 3, thumbUrl: a.thumbUrl, album: a })
    }
  }
  return out
}

/**
 * The candidate to pre-select, of the wanted picture type: the release's own
 * image, then Apple's album with the release's barcode, then the release
 * group's, then the top keyword match (the archive's before Apple's). null
 * when there is none.
 */
export function pickBest(candidates, pictureType = 3) {
  const wanted = candidates.filter(c => c.pictureType === pictureType)
  return wanted.find(c => c.source === 'caa' && c.exact)
    ?? wanted.find(c => c.source === 'itunes' && c.match === 'upc')
    ?? wanted.find(c => c.source === 'caa' && c.match === 'release-group')
    ?? wanted.find(c => c.source === 'caa' && c.match === 'keyword')
    ?? wanted.find(c => c.source === 'itunes' && c.match === 'keyword')
    ?? null
}

/** What to check about a loaded image: not square, or smaller than the coverArtSize setting. */
export function artWarnings({ width, height } = {}, coverArtSize = '1200') {
  if (!width || !height) return []
  const out = []
  if (width !== height) out.push(`Not square (${width}×${height})`)
  const floor = SIZE_FLOOR[coverArtSize] ?? 1200
  if (Math.max(width, height) < floor) out.push(`Smaller than ${floor} px, the cover art size in Settings`)
  return out
}

/** "Album · Artist · 2001 · GB · CD · 12 tracks": the release, year and country where known. */
export function candidateDetail(c) {
  if (c.source === 'itunes') {
    const a = c.album
    return [a.title, a.artist, a.year, a.country, a.trackCount ? `${a.trackCount} tracks` : null].filter(Boolean).join(' · ')
  }
  const r = c.release
  if (!r) return c.match === 'release-id' ? 'This release' : 'The release group'
  return [r.title, r.artist, r.date?.slice(0, 4), r.country, r.format, r.totalTracks ? `${r.totalTracks} tracks` : null].filter(Boolean).join(' · ')
}

/** How a candidate was found, for the best-match card. */
export function candidateSource(c) {
  if (c.source === 'itunes') return c.match === 'upc' ? 'Apple iTunes · matched by barcode' : 'Apple iTunes · found by artist and album: check it'
  if (c.match === 'release-id') return 'Cover Art Archive · this release'
  if (c.match === 'release-group') return 'Cover Art Archive · the release group'
  return 'Cover Art Archive · found by artist and album: check it'
}

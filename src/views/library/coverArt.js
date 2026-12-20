// The cover art step: which tracks an image goes into, the Cover Art Archive
// sections, and the text the step shows. Shared by the art dialog, the Fix
// dialog and the Process panel.

/** The folder image names Settings offers (cover.jpg is the default; Windows Explorer uses folder.jpg). */
export const FOLDER_ART_NAMES = ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg']

/**
 * Which tracks an image goes into. tracks: [{ path, has, image }] from
 * POST /api/art/album; chosen: the image key when the choice is one of the
 * tracks' own images (null for a new image). 'missing' fills the tracks
 * without art and never replaces any; 'all' also replaces the art of the
 * tracks that carry another image: those (replace) need review first.
 */
export function planArtApply(tracks, chosen, mode) {
  // A track whose pictures couldn't be read is left alone, never taken as missing art
  const readable = tracks.filter(t => !t.unreadable)
  const add = readable.filter(t => !t.has).map(t => t.path)
  if (mode !== 'all') return { add, replace: [], same: [] }
  const withArt = readable.filter(t => t.has)
  return {
    add,
    replace: withArt.filter(t => !chosen || t.image !== chosen).map(t => t.path),
    same: withArt.filter(t => chosen && t.image === chosen).map(t => t.path),
  }
}

const first = v => (Array.isArray(v) ? v[0] : v) || ''

/** The release and release group IDs from the first tracks that carry them. */
export function releaseIdsFrom(tagsList) {
  let releaseId = ''
  let releaseGroupId = ''
  for (const tags of tagsList) {
    releaseId = releaseId || first(tags?.musicbrainz_releaseid)
    releaseGroupId = releaseGroupId || first(tags?.musicbrainz_releasegroupid)
  }
  return { releaseId, releaseGroupId }
}

/**
 * The Cover Art Archive part of the step, as sections: the release's images;
 * or, when the archive has none for it, a note saying so and the release
 * group's images (another release's art) if it has some.
 */
export function archiveSections(candidates, ids) {
  if (!ids?.releaseId && !ids?.releaseGroupId) {
    return [{ kind: 'no-ids', note: 'The tracks have no MusicBrainz release ID, so the Cover Art Archive can\'t be searched. Use an image you have, or find the release on MusicBrainz first (only its ID is needed).', images: [] }]
  }
  if (!candidates) return []
  const sections = []
  if (candidates.release) sections.push({ kind: 'release', releaseId: candidates.release.releaseId, images: candidates.release.images })
  else if (ids.releaseId) {
    sections.push({
      kind: 'release-missing', images: [],
      note: candidates.releaseGroup || !ids.releaseGroupId
        ? 'The Cover Art Archive has no art for this release.'
        : 'The Cover Art Archive has no art for this release, nor for its release group. Use a folder image or upload one.',
    })
  }
  if (candidates.releaseGroup) {
    sections.push({
      kind: 'release-group', releaseId: candidates.releaseGroup.releaseId, images: candidates.releaseGroup.images,
      note: candidates.releaseGroup.releaseId === ids.releaseId ? null : 'From another release in the same release group: check it matches your edition.',
    })
  }
  return sections
}

/** Images of the wanted picture type first, otherwise in the archive's order. */
export function sortCandidates(images, pictureType) {
  return [...images].sort((a, b) => Number(b.pictureType === pictureType) - Number(a.pictureType === pictureType))
}

/** The missing art in a health-issues list, with the picture type that fixes each. */
export function artTargets(issues) {
  return (issues ?? []).filter(i => i.kind === 'missing_art')
    .map(i => ({ key: i.key, label: i.label ?? i.key, pictureType: i.pictureType ?? 3, missing: i.missing, total: i.total }))
}

const bytes = n => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`

/** "1200×1200 · 245 KB · JPEG" (the pixel size when known). */
export function describeImage({ width, height, size, mimeType }) {
  return [width && height ? `${width}×${height}` : null, size != null ? bytes(size) : null, (mimeType ?? '').split('/')[1]?.toUpperCase() || null]
    .filter(Boolean).join(' · ')
}

/** What happened to the art when a match was accepted, for a toast; null when nothing needs saying. */
export function acceptedArtMessage(outcome) {
  if (!outcome) return null
  if (outcome.notFound) return 'The Cover Art Archive has no art for this release. Add it from the album\'s Cover art… menu (folder image, another release, or upload).'
  const n = outcome.added?.length ?? 0
  const u = outcome.unreadable?.length ?? 0
  const left = u ? `${u} track${u === 1 ? '' : 's'} left alone: ${u === 1 ? 'its' : 'their'} pictures could not be read` : null
  if (n === 0) return left
  const added = `Cover art added to ${n} track${n === 1 ? '' : 's'}${outcome.source === 'release-group' ? ' (from the release group)' : ''}`
  return left ? `${added} · ${left}` : added
}

/**
 * After a release is accepted (the review in Process, Fix or Refetch): adds
 * its front cover to the tracks without one (POST /api/art/fetch-missing).
 * null when there is no release.
 */
export async function addArtForAcceptedRelease(send, trackPaths, release) {
  if (!release?.id) return null
  return send('/api/art/fetch-missing', 'POST', {
    trackPaths, releaseId: release.id, ...(release.releaseGroupId ? { releaseGroupId: release.releaseGroupId } : {}),
  })
}

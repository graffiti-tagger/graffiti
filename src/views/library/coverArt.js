// The cover art step: which tracks an image goes into, the Cover Art Archive
// sections, and the text the step shows. Shared by the art dialog, the Fix
// dialog and the Process panel.

/** The folder image names Settings offers (cover.jpg is the default; Windows Explorer uses folder.jpg). */
export const FOLDER_ART_NAMES = ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg']

/** iTunes store countries Settings offers: ISO 3166 codes (US is the default). */
export const ITUNES_COUNTRIES = [
  ['US', 'United States'], ['GB', 'United Kingdom'], ['CA', 'Canada'], ['AU', 'Australia'], ['NZ', 'New Zealand'], ['IE', 'Ireland'],
  ['DE', 'Germany'], ['AT', 'Austria'], ['CH', 'Switzerland'], ['FR', 'France'], ['BE', 'Belgium'], ['NL', 'Netherlands'], ['LU', 'Luxembourg'],
  ['ES', 'Spain'], ['PT', 'Portugal'], ['IT', 'Italy'], ['GR', 'Greece'], ['DK', 'Denmark'], ['SE', 'Sweden'], ['NO', 'Norway'], ['FI', 'Finland'],
  ['IS', 'Iceland'], ['PL', 'Poland'], ['CZ', 'Czechia'], ['SK', 'Slovakia'], ['HU', 'Hungary'], ['RO', 'Romania'], ['BG', 'Bulgaria'],
  ['HR', 'Croatia'], ['SI', 'Slovenia'], ['EE', 'Estonia'], ['LV', 'Latvia'], ['LT', 'Lithuania'], ['TR', 'Türkiye'], ['IL', 'Israel'],
  ['ZA', 'South Africa'], ['MX', 'Mexico'], ['BR', 'Brazil'], ['AR', 'Argentina'], ['CL', 'Chile'], ['CO', 'Colombia'], ['PE', 'Peru'],
  ['JP', 'Japan'], ['KR', 'South Korea'], ['TW', 'Taiwan'], ['HK', 'Hong Kong'], ['SG', 'Singapore'], ['MY', 'Malaysia'], ['TH', 'Thailand'],
  ['PH', 'Philippines'], ['ID', 'Indonesia'], ['VN', 'Vietnam'], ['IN', 'India'], ['AE', 'United Arab Emirates'], ['SA', 'Saudi Arabia'],
]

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

const bytes = n => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`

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
  const from = outcome.source === 'release-group' ? ' (from the release group)' : outcome.source === 'itunes' ? ' (from Apple iTunes, matched by barcode)' : ''
  const added = `Cover art added to ${n} track${n === 1 ? '' : 's'}${from}`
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

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * The release IDs across the album's tracks (tags, one entry per track): the
 * release most tracks carry (and its release group), how many tracks carry
 * one, and how many different releases they name.
 */
export function releaseIdStatus(tagsList) {
  const counts = new Map()
  let releaseGroupId = ''
  let withId = 0
  for (const tags of tagsList) {
    const id = first(tags?.musicbrainz_releaseid)
    if (!id) continue
    withId++
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  let releaseId = ''
  for (const [id, n] of counts) if (!releaseId || n > counts.get(releaseId)) releaseId = id
  for (const tags of tagsList) {
    if (first(tags?.musicbrainz_releaseid) === releaseId || !releaseId) releaseGroupId = releaseGroupId || first(tags?.musicbrainz_releasegroupid)
  }
  return { releaseId, releaseGroupId, withId, total: tagsList.length, distinct: counts.size }
}

/**
 * Why the album's release should be fixed before the Cover Art Archive can
 * help, or null: no release ID, some tracks without one, tracks naming
 * different releases, or a release the archive has no art for (known once
 * the archive answered).
 */
export function releaseFixReason(status, archive) {
  if (!status) return null
  if (status.withId === 0) return { kind: 'missing', note: 'The tracks have no MusicBrainz release ID, so the Cover Art Archive can\'t be searched by release.' }
  if (status.distinct > 1) return { kind: 'differ', note: `The tracks name ${status.distinct} different MusicBrainz releases. The art shown is for the release most tracks name.` }
  if (status.withId < status.total) return { kind: 'partial', note: `${status.total - status.withId} of ${status.total} tracks have no MusicBrainz release ID.` }
  if (archive && !archive.release) return { kind: 'no-art', note: 'The Cover Art Archive has nothing for the release these tracks name. It may be the wrong release.' }
  return null
}

/**
 * The one request that embeds an image into the tracks (POST
 * /api/art/embed-job): add are the tracks without art (checked again on the
 * server, under each file's lock), replace the reviewed tracks whose art it
 * replaces. A folder image goes by its path (fromFilePath), so nothing is
 * uploaded; any other image as data.
 */
export function embedJobBody({ add = [], replace = [], data, fromFilePath, mimeType, pictureType, source }) {
  return {
    trackPaths: [...add, ...replace], ...(fromFilePath ? { fromFilePath } : { data }), mimeType, pictureType, onlyMissing: true,
    ...(replace.length ? { replace } : {}), ...(source ? { source } : {}),
  }
}

/**
 * Runs an art job (embed-job or remove-job) with run (jobClient.run): one
 * request, then the server writes the files one at a time. onProgress(done,
 * total, file) follows the job's events; onStart(job) gives the job (to
 * cancel it). A cancelled job's result is what it did before it stopped.
 */
export async function runArtJob(run, url, body, { onProgress, onStart } = {}) {
  const total = body.trackPaths.length
  let done = 0
  onProgress?.(0, total, body.trackPaths[0] ?? null)
  const onEvent = e => {
    if (e?.type === 'file') onProgress?.(e.index ?? done, total, e.path)
    else if (e?.type === 'result') done++
  }
  let result
  let stopped = false
  try {
    result = await run(url, body, { onEvent, onStart })
    done = total
  } catch (e) {
    if (!e?.cancelled) throw e
    result = e.job?.result
    done = e.job?.done ?? done
    stopped = true
  }
  return {
    embedded: result?.embedded ?? result?.removed ?? [], skipped: result?.skipped ?? [],
    unreadable: result?.unreadable ?? [], failed: result?.failed ?? [], done, total, stopped,
  }
}

/** "Front cover added to 14 tracks · 2 already had one · saved as cover.jpg". */
export function applySummary(label, r, savedName = null) {
  return [
    r.stopped ? `Stopped after ${r.done} of ${r.total}` : null,
    `${label} added to ${plural(r.embedded.length, 'track')}`,
    r.skipped.length ? `${r.skipped.length} already had one` : null,
    r.failed.length ? `${r.failed.length} failed: ${r.failed[0].error}` : null,
    savedName ? `saved as ${savedName}` : null,
  ].filter(Boolean).join(' · ')
}

/** "Found by search: Title, US, 2002, CD. May be a different edition." */
export function searchedReleaseLabel(r) {
  const parts = [r.title, r.country, (r.date ?? '').slice(0, 4), r.format].filter(Boolean)
  const group = r.artFrom === 'release-group' ? ' Art from another release in its release group.' : ''
  return `Found by search: ${parts.join(', ')}.${group} May be a different edition.`
}

/** The tags that point the tracks at a release: its release and release group IDs only. */
export function releaseIdTags(release) {
  return { musicbrainz_releaseid: release.id, ...(release.releaseGroupId ? { musicbrainz_releasegroupid: release.releaseGroupId } : {}) }
}

/**
 * Which apply buttons to show: add (the count of tracks without art, 0 hides
 * it) and every (only when it would replace some track's art, since
 * otherwise it does what add does). No action that changes 0 tracks.
 */
export function artActions(addable, plan) {
  return { add: addable, every: !!plan && plan.replace.length > 0 }
}

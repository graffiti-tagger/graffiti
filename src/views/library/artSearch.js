// What the art step looks up online, and what each source says about it.
// Every enabled source runs the same way: all of them when the dialog opens
// (the searchArtOnOpen setting, on by default), or all of them when the user
// taps "Search online". Sources: the Cover Art Archive (by release or release
// group ID, else by artist and album) and Apple iTunes (by barcode, then by
// artist and album) when it is on in Settings.
//
// info: the tags read so far. { complete: false, firstHasIds } while only the
// first track is read; { complete: true, status } (releaseIdStatus) once
// every track is. Both carry artist, album, year and barcode.

const UPC = /^\d{8,14}$/
const images = n => `${n} image${n === 1 ? '' : 's'} found`
const idsOf = info => (info?.complete ? info.status : null)
const hasIdsIn = ids => !!(ids?.releaseId || ids?.releaseGroupId)
const hasWords = info => !!(info?.artist || info?.album)

/**
 * The lookups to run now, or null while they must wait for the release IDs.
 * The first track without a release ID starts the keyword searches without
 * waiting for the other tracks; a release ID found later adds the lookup by ID.
 */
export function lookupPlan({ info, itunesOn, pictureType = 3 }) {
  if (!info || (!info.complete && info.firstHasIds)) return null
  const ids = idsOf(info)
  const byId = hasIdsIn(ids)
  return {
    archive: byId,
    search: !byId && hasWords(info),
    itunes: !!itunesOn && pictureType === 3 && (hasWords(info) || UPC.test(info.barcode ?? '') || !!ids?.releaseId),
  }
}

/** "searched: Artist – Album", and the retry without edition words. */
export function searchedFor(info, retriedAs) {
  const words = [info?.artist, info?.album].filter(Boolean).join(' – ')
  return `searched: ${words}${retriedAs ? `, then “${retriedAs}”` : ''}`
}

const countArchive = archive => (archive?.release?.images.length ?? 0) + (archive?.releaseGroup?.images.length ?? 0)

/**
 * The Cover Art Archive section's status: idle (not searched yet), searching,
 * found (count), nothing (query: what was searched) or error (retry: which
 * lookup). background: only loads started by "Show more options" are running.
 * archiveLoading: true, or 'more' for the release group's art asked for later.
 */
export function caaStatus({ started, info, archive = null, archiveLoading = false, archiveError = null, search = null }) {
  if (archiveError) return { kind: 'error', text: archiveError, retry: 'archive' }
  if (search?.error) return { kind: 'error', text: `Search failed: ${search.error}`, retry: 'search' }
  if (archiveLoading || search?.loading) {
    const background = (!archiveLoading || archiveLoading === 'more') && (!search?.loading || search.background)
    return { kind: 'searching', text: 'Searching…', ...(background ? { background: true } : {}) }
  }
  if (archive || search?.releases) {
    const count = countArchive(archive) + (search?.releases ?? []).reduce((n, r) => n + r.images.length, 0)
    if (count) return { kind: 'found', count, text: images(count) }
    const query = search?.releases ? searchedFor(info, search.retriedAs) : 'searched: the release ID'
    return { kind: 'nothing', text: 'Nothing found', query, ...(search?.releases ? { keyword: true } : {}) }
  }
  if (!started) return { kind: 'idle', text: 'Not searched yet' }
  const plan = lookupPlan({ info, itunesOn: false })
  if (plan && info.complete && !plan.archive && !plan.search) {
    return { kind: 'nothing', text: 'Nothing found', query: 'no release IDs and no artist or album to search by' }
  }
  return { kind: 'searching', text: 'Searching…' }
}

/** The Apple iTunes section's status, as caaStatus; off when it is turned off in Settings. */
export function itunesStatus({ on, started, info, itunes = null, pictureType = 3 }) {
  if (!on) return { kind: 'off', text: 'Turned off in Settings' }
  if (pictureType !== 3) return { kind: 'nothing', text: 'Nothing found', query: 'Apple iTunes only has front covers' }
  if (itunes?.error) return { kind: 'error', text: `Apple iTunes search failed: ${itunes.error}`, retry: 'itunes' }
  if (itunes?.loading) return { kind: 'searching', text: 'Searching…' }
  if (itunes?.albums) {
    const count = itunes.albums.length
    return count ? { kind: 'found', count, text: images(count) } : { kind: 'nothing', text: 'Nothing found', query: searchedFor(info) }
  }
  if (!started) return { kind: 'idle', text: 'Not searched yet' }
  const plan = lookupPlan({ info, itunesOn: true, pictureType })
  if (plan && info.complete && !plan.itunes) return { kind: 'nothing', text: 'Nothing found', query: 'no artist, album or barcode to search by' }
  return { kind: 'searching', text: 'Searching…' }
}

/**
 * The best match section: searching until every running source is done
 * (loads in the background don't count), then the best candidate, or none
 * with a short reason. idle when no source was searched.
 */
export function bestMatchState({ caa, itunes, hasIds = false }, best) {
  const all = [caa, itunes]
  if (all.some(s => s.kind === 'searching' && !s.background)) return { kind: 'searching' }
  if (best) return { kind: 'best' }
  if (!all.some(s => s.kind === 'nothing' || s.kind === 'found' || s.kind === 'error' || s.kind === 'searching')) return { kind: 'idle' }
  const reasons = []
  if (caa.kind === 'error') reasons.push('the Cover Art Archive search failed')
  else if (caa.kind === 'nothing') {
    reasons.push(caa.query?.startsWith('no ') ? caa.query : hasIds
      ? `the Cover Art Archive has nothing for the release${caa.keyword ? ', and the keyword search found nothing' : ''}`
      : 'no release IDs, and the keyword search found nothing')
  }
  if (itunes.kind === 'error') reasons.push('the Apple iTunes search failed')
  else if (itunes.kind === 'nothing') reasons.push('Apple iTunes found nothing')
  if (!reasons.length) reasons.push('none of the images found is of this type')
  return { kind: 'none', reason: reasons.join('; ') }
}

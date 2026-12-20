// The duplicates fix, as the UI shows it: copies of a track side by side, the
// user's pick of the copy to keep, and the list of files to move or delete,
// which the user confirms. The sets come from POST /api/library/duplicates
// (backend/src/pipeline/resolveDuplicates.ts); nothing is removed until the
// confirmed list goes to POST /api/library/duplicates/resolve.

/** Why the copies are grouped, per signal. */
export const REASON_TEXT = {
  number: 'same disc, track number and title',
  name: 'same file name but for a copy suffix',
  audio: 'same audio fingerprint',
}

export const reasonsText = reasons => (reasons ?? []).map(r => REASON_TEXT[r] ?? r).join('; ')

/**
 * The default keep choice per set: the suggested copy. Set index → path, or
 * null to leave the set as it is. A possible set (copies in different
 * folders) has no suggestion, so nothing in it is picked.
 */
export const initialChoices = sets => sets.map(s => s.suggested ?? null)

/**
 * The request for the choices: the copies to keep (one per set acted on) and
 * the others, to remove. Sets left as they are (null) are not in it.
 */
export function removalPlan(sets, choices) {
  const keep = []
  const remove = []
  sets.forEach((set, i) => {
    const kept = choices[i]
    if (!kept || !set.copies.some(c => c.path === kept)) return
    keep.push(kept)
    for (const c of set.copies) if (c.path !== kept) remove.push(c.path)
  })
  return { keep, remove }
}

/**
 * The plan as one request per set, so the dialog can show "n of N" sets
 * and stop between them.
 */
export function removalBatches(sets, choices) {
  return sets.flatMap((set, i) => {
    const { keep, remove } = removalPlan([set], [choices[i]])
    return remove.length ? [{ keep, remove }] : []
  })
}

/** The resolve responses of several requests, as one. */
export function mergeResults(results) {
  return {
    moved: results.flatMap(r => r?.moved ?? []),
    deleted: results.flatMap(r => r?.deleted ?? []),
    errors: results.flatMap(r => r?.errors ?? []),
  }
}

/** Where a removed copy goes, as shown before the user confirms. */
export function destinationText(relativePath, action, holdingFolder) {
  return action === 'delete' ? 'deleted' : `${holdingFolder}/${relativePath}`
}

export function sizeText(bytes) {
  if (bytes == null) return '—'
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} kB`
}

export const bitrateText = bps => bps ? `${Math.round(bps / 1000)} kbps` : '—'

export function sampleText(audio) {
  if (!audio?.sampleRate) return '—'
  const khz = `${(audio.sampleRate / 1000).toFixed(audio.sampleRate % 1000 ? 1 : 0)} kHz`
  return audio.bitDepth ? `${audio.bitDepth}-bit / ${khz}` : khz
}

const PICTURE_NAMES = { 0: 'other', 3: 'front', 4: 'back', 5: 'leaflet', 6: 'media' }

/** The embedded art of a copy, in words. */
export function artText(pictureTypes) {
  if (pictureTypes == null) return 'not read'
  if (pictureTypes.length === 0) return 'none'
  return [...new Set(pictureTypes.map(t => PICTURE_NAMES[t] ?? `type ${t}`))].join(', ')
}

export function tagValueText(value) {
  if (value == null || value === '') return '—'
  return Array.isArray(value) ? value.join('; ') : String(value)
}

/** What the confirm button says. */
export function confirmLabel(action, count, holdingFolder) {
  const files = `${count} file${count === 1 ? '' : 's'}`
  return action === 'delete' ? `Delete ${files}` : `Move ${files} to ${holdingFolder}`
}

/** What was done, from the resolve response. */
export function resultText(result) {
  const parts = []
  if (result?.moved?.length) parts.push(`${result.moved.length} moved to the holding folder`)
  if (result?.deleted?.length) parts.push(`${result.deleted.length} deleted`)
  if (result?.errors?.length) parts.push(`${result.errors.length} not removed: ${result.errors[0].error}`)
  return parts.join('; ') || 'Nothing was removed'
}

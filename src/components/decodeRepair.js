// Decode errors in the UI: each file's advice (backend/src/pipeline/
// decodeErrors.ts) grouped by cause, and the repairs of FLAC files
// (decodeRepair.ts): a preview, then the repair as previewed, as a job.

export const AUDIO_WORD = { intact: 'Audio intact', damaged: 'Audio damaged', unknown: 'Audio may be affected' }
export const ACTION_WORD = { repair: 'Repairable', replace: 'Replace or re-rip', check: 'Check it', tags: 'Convert tag formats…', none: 'No action needed' }

const ACTION_ORDER = { replace: 0, check: 1, tags: 2, repair: 3, none: 4 }

/** Where the Tag formats setting is (SettingsView opens the section in state). */
export const TAG_FORMATS_SETTINGS = { to: '/settings', state: { section: 'tags' }, label: 'Settings → Tags → Tag formats' }

/** A link the advice points to: the Tag formats setting for tags it keeps; else null. */
export const adviceLink = advice => advice?.cause === 'kept_tags' ? TAG_FORMATS_SETTINGS : null

/**
 * The hits with advice grouped by cause, those to replace first:
 * { groups: [{ cause, advice, files, repairPaths, salvagePaths, convertPaths }], other }.
 * convertPaths: the files the tag format fix (Convert tag formats…) is for.
 * A file listed by two checks with the same cause (decode, length) is
 * listed once.
 */
export function adviceGroups(hits) {
  const groups = new Map()
  const other = []
  for (const h of hits ?? []) {
    if (!h.advice) { other.push(h); continue }
    const g = groups.get(h.advice.cause) ?? { cause: h.advice.cause, advice: h.advice, files: [], repairPaths: [], salvagePaths: [], convertPaths: [] }
    if (!g.files.some(f => f.path === h.path)) {
      g.files.push(h)
      if (h.advice.repair) g.repairPaths.push(h.path)
      if (h.advice.salvage) g.salvagePaths.push(h.path)
      if (h.advice.convert) g.convertPaths.push(h.path)
    }
    groups.set(h.advice.cause, g)
  }
  const list = [...groups.values()].sort((a, b) => ACTION_ORDER[a.advice.action] - ACTION_ORDER[b.advice.action])
  return { groups: list, other }
}

/** Files per preview request: the server reads each one whole. */
export const PREVIEW_BATCH = 50

/** What a repair of these files would do (POST /api/integrity/repair/preview), PREVIEW_BATCH files at a time. */
export async function previewRepair(sendJSON, paths, mode) {
  const files = []
  for (let i = 0; i < paths.length; i += PREVIEW_BATCH) {
    const data = await sendJSON('/api/integrity/repair/preview', 'POST', { paths: paths.slice(i, i + PREVIEW_BATCH), mode })
    if (!Array.isArray(data?.files)) throw new Error('Unexpected response from /api/integrity/repair/preview')
    files.push(...data.files)
  }
  return files
}

/**
 * Repairs the files the preview accepted, as previewed (their size, mtime
 * and the preview's token), as a job. runJob(url, body) resolves with the job's result:
 * { repaired, refused }.
 */
export async function runRepair(runJob, plans, mode, keepOriginal) {
  const files = plans.filter(p => !p.refused && p.token).map(({ path, size, mtime, token }) => ({ path, size, mtime, token }))
  if (!files.length) throw new Error('Nothing to repair')
  return runJob('/api/integrity/repair', { files, mode, keepOriginal, confirmed: true })
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const fileName = p => p.split(/[\\/]/).pop()

/** The warning a salvage needs confirmed: how much audio is lost, and where the originals go. */
export function salvageWarning(plans) {
  const ok = plans.filter(p => !p.refused)
  const seconds = ok.reduce((n, p) => n + (p.loss?.seconds ?? 0), 0)
  return `Salvage loses about ${seconds.toFixed(1)} s of audio across ${plural(ok.length, 'file')}: damaged stretches become silence, `
    + 'and a file cut short ends where its audio does. The originals are moved to the holding folder, not deleted. '
    + 'A replacement or a re-rip is still the better fix.'
}

/** One line on what a repair job did. */
export function repairOutcome(result, mode) {
  const n = result?.repaired?.length ?? 0
  const refused = result?.refused ?? []
  const done = `${mode === 'salvage' ? 'Salvaged' : 'Repaired'} ${plural(n, 'file')}`
  if (!refused.length) return done
  // A repair that failed after copying the original says where the copy is
  const held = refused.filter(r => r.heldAt).map(r => r.heldAt)
  const where = held.length ? ` A copy of the original is in the holding folder: ${held.join(', ')}` : ''
  return `${done}; ${refused.length} not changed: ${fileName(refused[0].path)}: ${refused[0].error}${where}`
}

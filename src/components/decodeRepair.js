// Decode errors in the UI: each file's advice (backend/src/pipeline/
// decodeErrors.ts) grouped by cause, and the repairs of FLAC files
// (decodeRepair.ts): a preview, then the repair as previewed, as a job.

export const AUDIO_WORD = { intact: 'Audio intact', damaged: 'Audio damaged', unknown: 'Audio may be affected' }
export const ACTION_WORD = { repair: 'Repairable', replace: 'Replace or re-rip', check: 'Check it', tags: 'Move to standard tags' }

const ACTION_ORDER = { replace: 0, check: 1, tags: 2, repair: 3 }

/**
 * The hits with advice grouped by cause, those to replace first:
 * { groups: [{ cause, advice, files, repairPaths, salvagePaths }], other }.
 * A file listed by two checks with the same cause (decode, length) is
 * listed once.
 */
export function adviceGroups(hits) {
  const groups = new Map()
  const other = []
  for (const h of hits ?? []) {
    if (!h.advice) { other.push(h); continue }
    const g = groups.get(h.advice.cause) ?? { cause: h.advice.cause, advice: h.advice, files: [], repairPaths: [], salvagePaths: [] }
    if (!g.files.some(f => f.path === h.path)) {
      g.files.push(h)
      if (h.advice.repair) g.repairPaths.push(h.path)
      if (h.advice.salvage) g.salvagePaths.push(h.path)
    }
    groups.set(h.advice.cause, g)
  }
  const list = [...groups.values()].sort((a, b) => ACTION_ORDER[a.advice.action] - ACTION_ORDER[b.advice.action])
  return { groups: list, other }
}

/** What a repair of these files would do (POST /api/integrity/repair/preview). */
export async function previewRepair(sendJSON, paths, mode) {
  const data = await sendJSON('/api/integrity/repair/preview', 'POST', { paths, mode })
  if (!Array.isArray(data?.files)) throw new Error('Unexpected response from /api/integrity/repair/preview')
  return data.files
}

/**
 * Repairs the files the preview accepted, as previewed (their size and
 * mtime), as a job. runJob(url, body) resolves with the job's result:
 * { repaired, refused }.
 */
export async function runRepair(runJob, plans, mode, keepOriginal) {
  const files = plans.filter(p => !p.refused).map(({ path, size, mtime }) => ({ path, size, mtime }))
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

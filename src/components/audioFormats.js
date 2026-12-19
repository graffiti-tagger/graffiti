// The audio formats the backend can tag (backend/src/audioFormats.ts).
// Keep the two lists the same.
export const AUDIO_EXTS = new Set(['.flac', '.mp3', '.ogg', '.m4a'])

const UPLOAD_EXTS = new Set([...AUDIO_EXTS, '.zip'])

/** The file picker's accept attribute. */
export const UPLOAD_ACCEPT = [...UPLOAD_EXTS].join(',')

const extOf = name => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

export const isAudioFile = name => AUDIO_EXTS.has(extOf(name))

/** Files the inbox accepts, and the names of those it would refuse. */
export function splitUploads(files) {
  const accepted = [], rejected = []
  for (const f of files) {
    if (UPLOAD_EXTS.has(extOf(f.name))) accepted.push(f)
    else rejected.push(f.name)
  }
  return { accepted, rejected }
}

/** The upload job's state from the /api/inbox/upload answer. */
export function uploadResult({ files = [], errors = [], warnings = [] }) {
  const problems = [...errors, ...warnings]
  if (!files.length) return { phase: 'error', error: problems.join('; ') || 'No files were added' }
  return problems.length ? { phase: 'done', files, warnings: problems } : { phase: 'done', files }
}

// The tag format preference (Settings → Tags, config.tagFormats) and the fix
// that converts files to it (backend/src/pipeline/convertTagFormats.ts):
// what the settings offer, the preview read as steps, and the run's summary.

/** The defaults, as backend/src/tagFormats.ts has them: each format's own standard. */
export const DEFAULT_TAG_FORMATS = {
  mp3: { id3v2: 4, id3v1: 'remove', apev2: 'remove' },
  flac: { other: 'remove' },
  ogg: { other: 'remove' },
  conflict: 'preferred',
}

const PORT_OR_KEEP = [
  { value: 'remove', label: 'Move values to the main tag, then remove' },
  { value: 'keep', label: 'Keep as they are' },
]

/** The settings, in the order shown. path: where the value is in config.tagFormats. */
export const TAG_FORMAT_SETTINGS = [
  {
    path: 'mp3.id3v2', label: 'MP3: ID3v2 version',
    hint: 'ID3v2.4 is the current standard. Some older players and car stereos read only ID3v2.3. New tags are written in this version; the fix converts existing ones.',
    options: [{ value: 4, label: 'ID3v2.4' }, { value: 3, label: 'ID3v2.3' }],
  },
  {
    path: 'mp3.id3v1', label: 'MP3: ID3v1 tag',
    hint: 'The old tag at the end of the file: 30 characters per field, no Unicode. Only very old hardware needs it.',
    options: [
      { value: 'remove', label: 'Remove (values are in ID3v2)' },
      { value: 'keep', label: 'Keep, and update it on writes' },
      { value: 'write', label: 'Add one to every MP3' },
    ],
  },
  {
    path: 'mp3.apev2', label: 'MP3: APEv2 tag',
    hint: 'Some programs (foobar2000, MP3Gain) put an APEv2 tag on MP3s. Most players ignore it.',
    options: PORT_OR_KEEP,
  },
  {
    path: 'flac.other', label: 'FLAC: ID3 and APEv2 tags',
    hint: 'FLAC files hold Vorbis comments. An ID3 or APEv2 tag on a FLAC file is not standard: flac warns about it and some players fail on it.',
    options: PORT_OR_KEEP,
  },
  {
    path: 'ogg.other', label: 'Ogg/Opus: ID3 and APEv2 tags',
    hint: 'The same for Ogg Vorbis and Opus files.',
    options: PORT_OR_KEEP,
  },
  {
    path: 'conflict', label: 'When both tags hold a field',
    hint: 'When converting, a field set in both the main tag and the tag being removed, with different values. The preview lists them.',
    options: [
      { value: 'preferred', label: 'Keep the main tag\'s value' },
      { value: 'other', label: 'Take the value from the removed tag' },
    ],
  },
]

/** One value of the preference, or its default. */
export function tagFormatValue(prefs, path) {
  const [group, key] = path.split('.')
  const pick = (o) => key ? o?.[group]?.[key] : o?.[group]
  return pick(prefs) ?? pick(DEFAULT_TAG_FORMATS)
}

/** The preference with one value changed; unset groups at their defaults. */
export function withTagFormat(prefs, path, value) {
  const [group, key] = path.split('.')
  const base = { ...DEFAULT_TAG_FORMATS, ...prefs }
  if (!key) return { ...base, [group]: value }
  return { ...base, [group]: { ...DEFAULT_TAG_FORMATS[group], ...prefs?.[group], [key]: value } }
}

/** What converting these files would do (reads only): { prefs, files }. */
export const previewTagFormats = (sendJSON, paths, conflict) =>
  sendJSON('/api/library/tag-formats/preview', 'POST', { paths, conflict })

/** Converts the files, as a job: runJob is jobClient.run. Resolves with { converted, unchanged, failed }. */
export const convertTagFormats = (runJob, paths, conflict, opts) =>
  runJob('/api/library/tag-formats', { paths, conflict, confirmed: true }, opts)

const PICTURE_TYPES = { 0: 'other picture', 3: 'front cover', 4: 'back cover', 6: 'media picture', 8: 'artist picture' }
const sizeText = bytes => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
const shown = v => (Array.isArray(v) ? v.join('; ') : String(v ?? ''))
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
export const fileName = p => p.split('/').pop() ?? p

/** Fields both tags hold with different values: the conflict setting decides them. */
export const conflicts = file => (file.fields ?? []).filter(f => f.current && shown(f.current) !== shown(f.value))

/** What converting a file does, one line per step. Kept values and conflicts are listed apart (conflicts()). */
export function fileSteps(file) {
  if (file.problem) return [`Can't convert: ${file.problem}`]
  const steps = []
  if (file.remove?.length) steps.push(`Remove ${file.remove.join(', ')}`)
  if (file.id3v2Version) steps.push(`Write as ID3v2.${file.id3v2Version}`)
  if (file.id3v1 === 'add') steps.push('Add an ID3v1 tag')
  if (file.id3v1 === 'update') steps.push('Update the ID3v1 tag')
  for (const f of file.fields ?? []) {
    if (f.action === 'add') steps.push(`Add ${f.key} (${shown(f.value)})`)
  }
  for (const p of file.pictures ?? []) {
    if (p.action === 'keep') continue
    steps.push(`${p.action === 'add' ? 'Add' : 'Replace'} ${PICTURE_TYPES[p.pictureType] ?? `picture type ${p.pictureType}`} (${sizeText(p.bytes)})`)
  }
  for (const l of file.id3v1Losses ?? []) steps.push(`ID3v1 cuts ${l.key} to "${l.stored}"`)
  if (file.notMoved?.length) steps.push(`Not moved, removed with their tag: ${file.notMoved.join(', ')}`)
  return steps
}

/** The question asked before converting. */
export function confirmText(files) {
  const n = files.filter(f => !f.problem).length
  return `Convert the tags of ${plural(n, 'file')}? Each file is rewritten to a new copy, checked (audio unchanged, tags read back) and only then put in place of the original.`
}

/** The run's result in a line. */
export function resultSummary(r) {
  const parts = [`Converted ${plural(r?.converted?.length ?? 0, 'file')}`]
  if (r?.unchanged) parts.push(`${r.unchanged} already matched`)
  const failed = r?.failed ?? []
  if (failed.length) parts.push(`${failed.length} not converted: ${fileName(failed[0].path)}: ${failed[0].error}`)
  return parts.join('; ')
}

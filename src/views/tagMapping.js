// "Same tag as…" in Settings → Tags: read a tag found in files under one
// name (MP3 TXXX:My Tag) as another tag (FLAC MYTAG), by giving that tag a
// name per format. Only how Graffiti reads and names tags changes; files are
// never rewritten by it.

export const FORMAT_LABELS = { vorbis: 'FLAC/OGG', id3: 'MP3', mp4: 'M4A' }
export const KEY_FORMATS = ['vorbis', 'id3', 'mp4']

/** Whether a tag has a name of its own in at least one format (formatKeys from the schema). */
const hasFormatKeys = tag => !!tag?.formatKeys && Object.keys(tag.formatKeys).length > 0

/**
 * Whether "Same tag as…" is offered for a tag: one found in files (Other) or
 * added by the user, not already merged into another.
 */
export const canMergeFrom = tag => !!tag && !tag.mergedInto && (tag.group === 'other' || !tag.builtIn)

/** The tags another tag can be merged into, by name. */
export function mergeTargets(tags, from) {
  return tags
    .filter(t => t.key !== from.key && !t.mergedInto && hasFormatKeys(t))
    .sort((a, b) => String(a.label).localeCompare(String(b.label)))
}

/** Whether a tag has a name per format the user chose. */
export const hasMappedKeys = tag => Object.values(tag?.formatKeys ?? {}).some(k => k.mapped)

/**
 * The names to send for a target: those that differ from the name it has now
 * and can be changed. A new tag (no target) takes them all.
 */
export function changedKeys(target, keys) {
  const out = {}
  for (const f of KEY_FORMATS) {
    const name = (keys[f] ?? '').trim()
    if (!name) continue
    const now = target?.formatKeys?.[f]
    if (now && (now.editable === false || now.name === name)) continue
    out[f] = name
  }
  return out
}

/** A key's display name, or the key itself for a tag with no definition yet. */
export const labelOf = (tagByKey, key) => tagByKey[key]?.label ?? key

/**
 * A key's display name with the key, for a preview: two tags can have the
 * same name (MYTAG and name:mytag), so the key tells them apart.
 */
export const labelAndKey = (tagByKey, key) => {
  const label = labelOf(tagByKey, key)
  return label === key ? `"${key}"` : `"${label}" (${key})`
}

const files = n => `${n} file${n === 1 ? '' : 's'}`

/** One line per move in a preview. */
export function describeMoves(preview, tagByKey) {
  return (preview?.moves ?? []).map(m =>
    `${files(m.files)}: values under ${labelAndKey(tagByKey, m.from)} will show under ${labelAndKey(tagByKey, m.to)}`)
}

/** One line per format whose name changes in a preview. */
export function describeFormats(preview) {
  return (preview?.formats ?? []).map(f => `${FORMAT_LABELS[f.format]}: ${f.from ?? '(none)'} → ${f.to ?? '(none)'}`)
}

/** A value for display: lists joined with " / ". */
export const showValue = v => Array.isArray(v) ? v.join(' / ') : String(v ?? '')

/** A key for a new tag from its name: lower case, a-z, 0-9 and _ (as the server wants). */
export function keyFromName(name) {
  const key = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '')
  return key
}

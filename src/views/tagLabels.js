// Renaming a tag in Settings → Tags. The server keeps the user's name apart
// from the default one (defaultLabel), so a reset brings the default back.

/** Whether the user gave the tag a name of their own. */
export const isRenamed = tag => !!tag.defaultLabel && tag.label !== tag.defaultLabel

/** The PUT /api/tags/schema/definitions body; an empty name resets to the default. */
export function renameRequest(tag, label) {
  const name = typeof label === 'string' ? label.trim() : ''
  return { key: tag.key, group: tag.group, label: name || null }
}

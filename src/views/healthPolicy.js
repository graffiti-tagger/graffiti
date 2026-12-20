// Helpers for the health policy in Settings → Tags: art types and the
// integrity and album checks (GET /api/library/health-checks lists them).

/** An art type's policy: its saved value, else its default. */
export const artPolicy = (tagSettings, art) => tagSettings?.[art.key] ?? art.defaultPolicy

/** Art type policy keys: the front cover (cover_art) and art_* (pipeline/health.ts ART_TYPES). */
export const isArtKey = key => key === 'cover_art' || key.startsWith('art_')

/** Tags set to Ignored. Art types are not tags: ignoring one removes nothing. */
export const ignoredTagCount = tagSettings =>
  Object.entries(tagSettings ?? {}).filter(([k, v]) => v === 'ignored' && !isArtKey(k)).length

/** A check's settings: saved values over its defaults. */
export const checkSettings = (healthChecks, group, check) =>
  ({ ...check.defaults, ...(healthChecks?.[group]?.[check.id] ?? {}) })

/** healthChecks with one check's settings changed. */
export const withCheck = (healthChecks, group, id, patch) => ({
  ...healthChecks,
  [group]: { ...(healthChecks?.[group] ?? {}), [id]: { ...(healthChecks?.[group]?.[id] ?? {}), ...patch } },
})

/**
 * An issue of an unhealthy album or the health-issues list, as text:
 * art and checks by their label, tags by their own name.
 */
export const issueText = (issue, tagLabel) =>
  issue.kind === 'missing_tag' ? tagLabel(issue.key) : (issue.label ?? issue.key)

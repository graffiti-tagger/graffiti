// What changed between two versions of the settings, for the event log.
// Nested keys are dotted (bins.metaflac, tagSettings.mood). Secrets are only
// reported as "changed".

const SECRET = /password|secret|token|userkey|apikey/i

type Change = { from: unknown; to: unknown } | 'changed'

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): Map<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
  } else if (prefix) {
    out.set(prefix, value)
  }
  return out
}

export function settingsChanges(before: unknown, after: unknown): Record<string, Change> {
  const a = flatten(before, '', new Map())
  const b = flatten(after, '', new Map())
  const changes: Record<string, Change> = {}
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(key)
    const to = b.get(key)
    if (JSON.stringify(from) === JSON.stringify(to)) continue
    changes[key] = SECRET.test(key) ? 'changed' : { from: from ?? null, to: to ?? null }
  }
  return changes
}

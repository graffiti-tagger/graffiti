// Cell suggestions before anything is typed: the library's values nearest
// the cell's own, so a misspelling shows next to the usual spelling.

/** Levenshtein distance, ignoring case. */
export function editDistance(a, b) {
  const s = a.toLowerCase()
  const t = b.toLowerCase()
  let prev = Array.from({ length: t.length + 1 }, (_, j) => j)
  for (let i = 1; i <= s.length; i++) {
    const cur = [i]
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[t.length]
}

/** The n values nearest text; ties go to the most used. */
export function closestValues(values, text, n) {
  return values
    .map(v => ({ v, d: editDistance(v.value, text) }))
    .sort((a, b) => a.d - b.d || b.v.count - a.v.count)
    .slice(0, n)
    .map(x => x.v)
}

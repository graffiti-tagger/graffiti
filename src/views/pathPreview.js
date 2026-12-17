// The Settings preview of a path template, using example values. Follows the
// rules of the template in backend/src/pipeline/promote.ts: "[...]" is kept
// only when every placeholder in it has a value, "\[" and "\]" are literal
// brackets, and an empty %disc% is just empty.
export function previewPath(template, values) {
  const value = p => p === '%disc%' ? (values[p] ?? '') : (values[p] ?? p.slice(1, -1))
  return template
    .replace(/\\\[/g, '\u0001').replace(/\\\]/g, '\u0002')
    .replace(/\[([^[\]]*)\]/g, (_, inner) =>
      (inner.match(/%\w+%/g) ?? []).every(p => value(p)) ? inner : '')
    .replace(/%\w+%/g, value)
    .replaceAll('\u0001', '[').replaceAll('\u0002', ']')
}

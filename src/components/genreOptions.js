// Options for an MP3 genre dropdown. A select can only show a value that is
// one of its options; a genre outside the standard list (or a multi-value
// "Rock; Pop") would otherwise display as blank and be saved as blank.
export function genreOptions(current, list) {
  if (!current || list.includes(current)) return list
  return [current, ...list]
}

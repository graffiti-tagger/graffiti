// Album titles as stores and databases spell them differently: "The Singles
// (Boxset)", "Abbey Road (Remastered 2009)", "Hey Ya! - Single". Used to search
// again without the edition words, and to compare titles from two sources.

/** Words that mark an edition rather than the album's name. */
const EDITION = /\b(deluxe|edition|remaster(ed)?|remix(ed)?|expanded|box ?set|boxset|anniversary|bonus|special|collector'?s|limited|reissue|re-issue|version|mono|stereo|explicit|clean|single|ep|legacy|digital)\b/i
const YEAR_ONLY = /^\d{4}$/

const isEdition = (words: string) => EDITION.test(words) || YEAR_ONLY.test(words.trim())

const TRAILING_BRACKET = /\s*(\(([^()]*)\)|\[([^[\]]*)\])\s*$/
const TRAILING_DASH = /\s+[-–—]\s+([^-–—]+)$/
const TRAILING_EP = /\s+EP$/i

/**
 * The title without trailing edition words: bracketed ("(Deluxe Edition)",
 * "[2004 Remaster]", "(2011)"), after a dash ("- Single", "- Remastered
 * 2009") or a bare " EP". A title that would be left empty is kept whole.
 */
export function withoutEdition(title: string): string {
  let t = title.trim()
  for (;;) {
    const before = t
    const b = TRAILING_BRACKET.exec(t)
    if (b && b.index > 0 && isEdition(b[2] ?? b[3] ?? '')) t = t.slice(0, b.index).trim()
    const d = TRAILING_DASH.exec(t)
    if (d && d.index > 0 && isEdition(d[1])) t = t.slice(0, d.index).trim()
    const e = TRAILING_EP.exec(t)
    if (e && e.index > 0) t = t.slice(0, e.index).trim()
    if (t === before) break
  }
  return t || title.trim()
}

/** For comparing names: no edition words, accents, case, punctuation; "&" is "and". */
export function normalizeForMatch(s: string): string {
  return withoutEdition(s)
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

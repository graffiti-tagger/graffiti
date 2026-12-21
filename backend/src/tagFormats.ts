// Which tag formats the user wants in each kind of file (config.tagFormats).
// The defaults are the formats' own standards: FLAC and Ogg hold Vorbis
// comments only; an MP3 holds ID3v2.4, with no ID3v1 and no APEv2. Someone
// whose old player reads only ID3v2.3, or only ID3v1, can choose that.
//
// Three places follow it:
// - the "Tag formats" health check (integrityChecks.ts), from the blocks
//   found at scan (drivers/tagBlocks.ts);
// - the fix that converts a file to it (pipeline/convertTagFormats.ts);
// - MP3 tag writes (Mp3Driver): a new ID3v2 tag gets the preferred version,
//   and an ID3v1 tag is written when wanted, so files don't drift out of it.
import type { Container, TagBlock } from './drivers/tagBlocks.js'
import { blockName } from './drivers/tagBlocks.js'

export type Id3v2Version = 3 | 4
/** remove: port its values to the main format, then remove it. keep: leave it as it is. write: MP3's ID3v1, add one. */
export type BlockChoice = 'remove' | 'keep'

export interface TagFormatPrefs {
  mp3: { id3v2: Id3v2Version; id3v1: BlockChoice | 'write'; apev2: BlockChoice }
  /** ID3 and APEv2 tags on FLAC files, which the format does not have. */
  flac: { other: BlockChoice }
  /** The same on Ogg files. */
  ogg: { other: BlockChoice }
  /** When a field has a value in both: keep the main format's (preferred), or take the one from the format being removed (other). */
  conflict: 'preferred' | 'other'
}

export const DEFAULT_TAG_FORMATS: TagFormatPrefs = {
  mp3: { id3v2: 4, id3v1: 'remove', apev2: 'remove' },
  flac: { other: 'remove' },
  ogg: { other: 'remove' },
  conflict: 'preferred',
}

const CHOICES = ['remove', 'keep']

/** config.tagFormats with every unset or unknown value at its default. */
export function normalizeTagFormats(saved: unknown): TagFormatPrefs {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Record<string, Record<string, unknown> | undefined>
  const pick = <T>(v: unknown, allowed: readonly unknown[], fallback: T): T => (allowed.includes(v) ? v as T : fallback)
  const d = DEFAULT_TAG_FORMATS
  return {
    mp3: {
      id3v2: pick(s.mp3?.id3v2, [3, 4], d.mp3.id3v2),
      id3v1: pick(s.mp3?.id3v1, [...CHOICES, 'write'], d.mp3.id3v1),
      apev2: pick(s.mp3?.apev2, CHOICES, d.mp3.apev2),
    },
    flac: { other: pick(s.flac?.other, CHOICES, d.flac.other) },
    ogg: { other: pick(s.ogg?.other, CHOICES, d.ogg.other) },
    conflict: pick((s as Record<string, unknown>).conflict, ['preferred', 'other'], d.conflict),
  }
}

/** Why a tagFormats setting can't be saved, or null. */
export function tagFormatsProblem(value: unknown): string | null {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'tagFormats must be an object'
  const v = value as Record<string, Record<string, unknown> | undefined>
  const check = (group: string, key: string, allowed: readonly unknown[]): string | null => {
    const g = v[group]
    if (g === undefined) return null
    if (!g || typeof g !== 'object') return `tagFormats.${group} must be an object`
    const x = g[key]
    return x === undefined || allowed.includes(x) ? null : `tagFormats.${group}.${key} must be one of ${allowed.join(', ')}`
  }
  return check('mp3', 'id3v2', [3, 4]) ?? check('mp3', 'id3v1', [...CHOICES, 'write']) ?? check('mp3', 'apev2', CHOICES)
    ?? check('flac', 'other', CHOICES) ?? check('ogg', 'other', CHOICES)
    ?? ((value as Record<string, unknown>).conflict === undefined || ['preferred', 'other'].includes((value as Record<string, unknown>).conflict as string)
      ? null : 'tagFormats.conflict must be preferred or other')
}

let current: TagFormatPrefs = DEFAULT_TAG_FORMATS

/** The preference in use (set at start and when the settings are saved). */
export const currentTagFormats = (): TagFormatPrefs => current
export function setTagFormats(prefs: unknown): void { current = normalizeTagFormats(prefs) }

export type BlockFacts = Pick<TagBlock, 'kind' | 'at' | 'version'>

/** What converting a file to the preference does. */
export interface FormatChanges {
  /** Blocks to remove, after their values are moved to the main format (index into the blocks given). */
  remove: number[]
  /** MP3: write the ID3v2 tag in this version. */
  id3v2Version?: Id3v2Version
  /** MP3: write an ID3v1 tag (none there). */
  addId3v1?: boolean
  /** What does not match, one line each. */
  reasons: string[]
}

const NAME: Record<Container, string> = { flac: 'FLAC', mp3: 'MP3', ogg: 'Ogg' }

/** How a file's tag blocks differ from the preference. No reasons: it matches. */
export function formatChanges(container: Container, blocks: BlockFacts[], prefs: TagFormatPrefs): FormatChanges {
  const out: FormatChanges = { remove: [], reasons: [] }
  if (container !== 'mp3') {
    if (prefs[container].other === 'keep') return out
    blocks.forEach((b, i) => {
      out.remove.push(i)
      out.reasons.push(`${blockName(b)} tag ${b.at === 'start' ? 'before' : 'after'} the ${NAME[container]} data`)
    })
    return out
  }
  const p = prefs.mp3
  let hasV2 = false
  blocks.forEach((b, i) => {
    if (b.kind === 'id3v2') {
      hasV2 = true
      if (b.version !== p.id3v2) {
        out.id3v2Version = p.id3v2
        out.reasons.push(`${blockName(b)} tag (preferred: ID3v2.${p.id3v2})`)
      }
    } else if (b.kind === 'id3v1' && p.id3v1 === 'remove') {
      out.remove.push(i)
      out.reasons.push('ID3v1 tag')
    } else if (b.kind === 'apev2' && p.apev2 === 'remove') {
      out.remove.push(i)
      out.reasons.push('APEv2 tag')
    }
  })
  // A file with no tags at all has nothing to put in an ID3v1 tag
  const hasOther = blocks.some(b => b.kind !== 'id3v1')
  if (p.id3v1 === 'write' && !blocks.some(b => b.kind === 'id3v1') && (hasV2 || hasOther)) {
    out.addId3v1 = true
    out.reasons.push('No ID3v1 tag (preferred: add one)')
  }
  // Values in a removed APEv2 or ID3v1 tag go to ID3v2: a file with none gets one
  if (!hasV2 && out.remove.length) out.id3v2Version = p.id3v2
  return out
}

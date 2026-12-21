// An ID3v2 tag in another version (2.3 <-> 2.4), for the tag format
// preference (tagFormats.ts). Text, URL, comment and lyrics frames are read
// as Graffiti's keys and written again in the new version (id3Tags.ts), which
// re-encodes their text (UTF-8 is v2.4 only) and moves the date between TDRC
// and TYER/TDAT/TIME. Every other frame (pictures, PRIV, POPM, GEOB...) keeps
// its body, with flags cleared: the flag bits mean different things in the
// two versions, and the body is stored as read (decompressed, not
// unsynchronised). A picture's description is re-encoded when v2.3 can't
// hold its encoding.
import { readId3Tags, applyId3Tags } from './id3Tags.js'
import { isId3TextId, isId3UrlId, type Id3KeyTable } from './standardTags.js'
import { readOwner, type Id3Frame, type Id3Tag, type Id3Version } from './id3Tag.js'

const TEXTUAL = new Set(['TXXX', 'WXXX', 'COMM', 'USLT'])

/** Whether readId3Tags reads this frame as a tag (so applyId3Tags writes it again). */
function isReadAsTag(f: Id3Frame, ufidOwners: Set<string>): boolean {
  if (isId3TextId(f.id) || isId3UrlId(f.id) || TEXTUAL.has(f.id)) return true
  return f.id === 'UFID' && f.body !== null && ufidOwners.has(readOwner(f.body).owner)
}

/** An APIC body whose description is in UTF-8 (v2.4 only), with it in UTF-16. */
function apicForV23(body: Buffer): Buffer {
  if (body[0] !== 3) return body
  const mimeEnd = body.indexOf(0, 1)
  if (mimeEnd < 0) return body
  const descStart = mimeEnd + 2
  const descEnd = body.indexOf(0, descStart)
  if (descEnd < 0) return body
  const desc = body.toString('utf8', descStart, descEnd)
  const encoded = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(desc, 'utf16le'), Buffer.alloc(2)])
  return Buffer.concat([Buffer.from([1]), body.subarray(1, descStart), encoded, body.subarray(descEnd + 1)])
}

/** Why a tag can't be converted without loss, or null. */
export function id3ConvertProblem(tag: Id3Tag): string | null {
  if (tag.problem) return tag.problem
  const unreadable = tag.frames.find(f => f.body === null)
  return unreadable ? `its ${unreadable.id} frame is encrypted or can't be read` : null
}

/** The tag in another version. Throws when a frame can't be carried over (id3ConvertProblem). */
export function convertId3(tag: Id3Tag, to: Id3Version, keys: Id3KeyTable): Id3Tag {
  const problem = id3ConvertProblem(tag)
  if (problem) throw new Error(`The ID3 tag can't be converted: ${problem}`)
  const ufidOwners = new Set(keys.entries.flatMap(([, s]) => s.kind === 'ufid' ? [s.owner] : []))
  const tags = readId3Tags(tag.frames, tag.version, keys)
  const carried = tag.frames.filter(f => !isReadAsTag(f, ufidOwners)).map(f => {
    const body = f.id === 'APIC' && to === 3 ? apicForV23(f.body!) : f.body!
    return { id: f.id, flags: Buffer.alloc(2), stored: body, body }
  })
  const out: Id3Tag = { version: to, frames: carried, size: tag.size }
  applyId3Tags(out, tags, keys)
  return out
}

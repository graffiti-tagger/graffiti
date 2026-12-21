// MP3 files. The ID3v2 tag is read and written frame by frame in Graffiti's
// own code (id3Tag.ts, id3Tags.ts), so frames Graffiti doesn't change keep
// their bytes, and the tag its version.
import { readFile, writeFile } from 'fs/promises'
import { BaseTagDriver, sameValues, uniqueTypes, type FileInfo, type TagMap, type WriteNotes } from './ITagDriver.js'
import { canonicalKey, type Id3KeyTable } from './standardTags.js'
import { assertWritable, buildId3File, parseId3 } from './id3Tag.js'
import { applyId3Tags, readId3Tags } from './id3Tags.js'
import { extOf, formatDuration } from './cliTools.js'
import { mp3Seconds } from './audioLength.js'
import { extractAllMp3Art } from '../art.js'
import { replaceViaWorkFile } from '../workFile.js'
import { currentTagFormats } from '../tagFormats.js'
import { buildId3v1, bufferSource, id3v1LossText, patchId3v1, tagLayoutOf, type Id3v1Loss } from './tagBlocks.js'

export class Mp3Driver extends BaseTagDriver {
  readonly name = 'mp3'

  constructor(private readonly keys: Id3KeyTable) {
    super()
  }

  canHandle(filePath: string): boolean {
    return extOf(filePath) === '.mp3'
  }

  async readTags(filePath: string): Promise<TagMap> {
    const tag = parseId3(await readFile(filePath))
    return readId3Tags(tag.frames, tag.version, this.keys)
  }

  // The tag format preference (tagFormats.ts): a new ID3v2 tag gets the
  // preferred version, and an ID3v1 tag is added when the preference says to
  // write one, or kept up to date when it says to keep it. A tag already
  // there keeps its version: converting it is the tag format fix's job, with
  // a preview.
  async writeTags(filePath: string, tags: TagMap): Promise<WriteNotes | void> {
    const file = await readFile(filePath)
    const tag = parseId3(file)
    const prefs = currentTagFormats().mp3
    if (tag.size === 0 && !tag.problem) tag.version = prefs.id3v2
    // What to write is decided against ID3v2 alone: a value only ID3v1
    // holds is still written to ID3v2 when saved
    const current = readId3Tags(tag.frames, tag.version, this.keys)
    const changed = Object.fromEntries(Object.entries(tags).filter(([key, value]) => !sameValues(value, current[canonicalKey(key)])))
    // ID3v1, when kept or wanted. Only a real ID3v1 tag is touched: "TAG"
    // 128 bytes from the end can be audio. When the end can't be told apart
    // from the audio (layout.problem), the bytes there are left as they are.
    const layout = prefs.id3v1 === 'remove' ? null : await tagLayoutOf('mp3', bufferSource(file))
    const usable = layout && !layout.problem ? layout : null
    const v1 = usable?.blocks.find(b => b.kind === 'id3v1')
    const written = new Set(Object.keys(tags).map(canonicalKey))
    let v1Bytes: Buffer | null = null
    let losses: Id3v1Loss[] = []
    if (v1) {
      // Only the fields written change; every other byte stays as it is
      const old = file.subarray(v1.start, v1.end)
      const patched = patchId3v1(old, { ...current, ...Object.fromEntries(Object.entries(tags).map(([k, v]) => [canonicalKey(k), v])) }, written)
      losses = patched.losses
      if (!patched.bytes.equals(old)) v1Bytes = patched.bytes
    }
    if (Object.keys(changed).length === 0 && !v1Bytes) return
    assertWritable(tag, filePath)
    if (Object.keys(changed).length) applyId3Tags(tag, changed, this.keys)
    let out = buildId3File(file, tag)
    if (v1Bytes) out = Buffer.concat([out.subarray(0, out.length - 128), v1Bytes])
    else if (!v1 && usable && prefs.id3v1 === 'write') {
      const added = buildId3v1(readId3Tags(tag.frames, tag.version, this.keys))
      losses = added.losses
      out = Buffer.concat([out, added.bytes])
    }
    await replaceViaWorkFile(filePath, work => writeFile(work, out))
    // ID3v2 holds the values in full; what ID3v1 could not is passed on
    if (losses.length) return { warnings: losses.map(id3v1LossText) }
  }

  async removeTags(filePath: string, keys: string[]): Promise<void> {
    const names = [...new Set(keys.map(k => k.toLowerCase()))]
    if (names.length === 0) return
    // An empty value removes the frame (or the role, or the total) that holds the key
    await this.writeTags(filePath, Object.fromEntries(names.map(n => [n, ''])))
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    const secs = await mp3Seconds(filePath)
    return { path: filePath, format: 'mp3', duration: secs === null ? undefined : formatDuration(Math.round(secs)) }
  }

  override async readPictureTypes(filePath: string): Promise<number[]> {
    return uniqueTypes((await extractAllMp3Art(filePath)).map(a => a.pictureType))
  }
}

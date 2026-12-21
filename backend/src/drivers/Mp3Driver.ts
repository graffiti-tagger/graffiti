// MP3 files. The ID3v2 tag is read and written frame by frame in Graffiti's
// own code (id3Tag.ts, id3Tags.ts), so frames Graffiti doesn't change keep
// their bytes, and the tag its version.
import { readFile, writeFile } from 'fs/promises'
import { BaseTagDriver, sameValues, uniqueTypes, type FileInfo, type TagMap } from './ITagDriver.js'
import { canonicalKey, type Id3KeyTable } from './standardTags.js'
import { assertWritable, buildId3File, parseId3 } from './id3Tag.js'
import { applyId3Tags, readId3Tags } from './id3Tags.js'
import { extOf, formatDuration } from './cliTools.js'
import { mp3Seconds } from './audioLength.js'
import { extractAllMp3Art } from '../art.js'
import { replaceViaWorkFile } from '../workFile.js'
import { currentTagFormats } from '../tagFormats.js'
import { buildId3v1, bufferSource, readId3v1, tagLayoutOf } from './tagBlocks.js'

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
  async writeTags(filePath: string, tags: TagMap): Promise<void> {
    const file = await readFile(filePath)
    const tag = parseId3(file)
    const prefs = currentTagFormats().mp3
    if (tag.size === 0 && !tag.problem) tag.version = prefs.id3v2
    // Only a real ID3v1 tag is replaced: "TAG" 128 bytes from the end can be
    // audio. When the end can't be told apart from the audio, it is left as
    // it is.
    const layout = prefs.id3v1 === 'remove' ? null : await tagLayoutOf('mp3', bufferSource(file))
    const v1 = layout && !layout.problem ? layout.blocks.find(b => b.kind === 'id3v1') : undefined
    const oldV1 = v1 ? readId3v1(file.subarray(v1.start)) : {}
    // A key written with the value it has keeps its frames as they are; one
    // only ID3v1 holds counts as held, so clearing it clears it there
    const current = readId3Tags(tag.frames, tag.version, this.keys)
    const held = (key: string) => current[key] ?? oldV1[key]
    const changed = Object.fromEntries(Object.entries(tags).filter(([key, value]) => !sameValues(value, held(canonicalKey(key)))))
    if (Object.keys(changed).length === 0) return
    assertWritable(tag, filePath)
    applyId3Tags(tag, changed, this.keys)
    let out = buildId3File(file, tag)
    if (layout && !layout.problem && (v1 || prefs.id3v1 === 'write')) {
      // Values only the old ID3v1 tag holds stay in it, unless this write sets or clears them
      const written = new Set(Object.keys(tags).map(canonicalKey))
      const kept = Object.fromEntries(Object.entries(oldV1).filter(([k]) => !written.has(k)))
      const bytes = buildId3v1({ ...kept, ...readId3Tags(tag.frames, tag.version, this.keys) }).bytes
      out = Buffer.concat([v1 ? out.subarray(0, out.length - 128) : out, bytes])
    }
    await replaceViaWorkFile(filePath, work => writeFile(work, out))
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

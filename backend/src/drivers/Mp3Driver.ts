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
import { buildId3v1 } from './tagBlocks.js'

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
    // A key written with the value it has keeps its frames as they are
    const current = readId3Tags(tag.frames, tag.version, this.keys)
    const changed = Object.fromEntries(Object.entries(tags).filter(([key, value]) => !sameValues(value, current[canonicalKey(key)])))
    if (Object.keys(changed).length === 0) return
    assertWritable(tag, filePath)
    applyId3Tags(tag, changed, this.keys)
    let out = buildId3File(file, tag)
    const hasV1 = file.length - 128 >= tag.size && file.toString('latin1', file.length - 128, file.length - 125) === 'TAG'
    if (prefs.id3v1 === 'write' || (prefs.id3v1 === 'keep' && hasV1)) {
      const v1 = buildId3v1(readId3Tags(tag.frames, tag.version, this.keys)).bytes
      out = Buffer.concat([hasV1 ? out.subarray(0, out.length - 128) : out, v1])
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

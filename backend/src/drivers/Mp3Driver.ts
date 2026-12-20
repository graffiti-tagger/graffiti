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

  async writeTags(filePath: string, tags: TagMap): Promise<void> {
    const file = await readFile(filePath)
    const tag = parseId3(file)
    // A key written with the value it has keeps its frames as they are
    const current = readId3Tags(tag.frames, tag.version, this.keys)
    const changed = Object.fromEntries(Object.entries(tags).filter(([key, value]) => !sameValues(value, current[canonicalKey(key)])))
    if (Object.keys(changed).length === 0) return
    assertWritable(tag, filePath)
    applyId3Tags(tag, changed, this.keys)
    await replaceViaWorkFile(filePath, work => writeFile(work, buildId3File(file, tag)))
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

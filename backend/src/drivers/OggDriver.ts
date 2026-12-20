// Ogg Vorbis files, through vorbiscomment. vorbiscomment writes a new file
// and renames it over the original, so its writes are already atomic.
import { BaseTagDriver, uniqueTypes, type FileInfo, type TagMap } from './ITagDriver.js'
import type { VorbisKeyTable } from './standardTags.js'
import { addVorbisComment, escapeVorbis, fromVorbis, toVorbis, unescapeVorbis, vorbisRemoveNames } from './vorbisComments.js'
import { DEFAULT_BINS, extOf, formatDuration, MAX_BUFFER } from './cliTools.js'
import { oggSeconds } from './audioLength.js'
import { runTool, tagWriteTimeout, TAG_TOOL_TIMEOUT_MS } from '../runTool.js'

export class OggDriver extends BaseTagDriver {
  readonly name = 'ogg'

  constructor(
    private readonly keys: VorbisKeyTable,
    private readonly vorbiscomment: string = DEFAULT_BINS.vorbiscomment,
  ) {
    super()
  }

  canHandle(filePath: string): boolean {
    return extOf(filePath) === '.ogg'
  }

  async readTags(filePath: string): Promise<TagMap> {
    return fromVorbis(await this.readComments(filePath), this.keys)
  }

  async writeTags(filePath: string, tags: TagMap): Promise<void> {
    // vorbiscomment -w replaces ALL tags — read existing first and merge so we
    // don't wipe fields the caller didn't include. A failed read stops the
    // write: going on would remove every other comment.
    const existing = await this.readComments(filePath)
    const { set, remove } = toVorbis(tags, this.keys)
    const cleared = new Set(remove.map(name => name.toLowerCase()))
    const merged: TagMap = Object.fromEntries(Object.entries(existing).filter(([name]) => !cleared.has(name)))
    Object.assign(merged, set)
    const tagArgs = Object.entries(merged).flatMap(([k, v]) =>
      (Array.isArray(v) ? v : [v]).flatMap(val => ['-t', `${k.toUpperCase()}=${escapeVorbis(val)}`])
    )
    await runTool(this.vorbiscomment, ['-w', '-e', '-R', ...tagArgs, filePath], { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  async removeTags(filePath: string, keys: string[]): Promise<void> {
    const names = [...new Set(keys.map(k => k.toLowerCase()))]
    if (names.length === 0) return
    // -e -R as for writes, so the comments that stay keep line breaks and UTF-8
    await runTool(this.vorbiscomment, ['-e', '-R', ...vorbisRemoveNames(names, this.keys).flatMap(k => ['-d', k]), filePath],
      { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    const secs = await oggSeconds(filePath)
    return { path: filePath, format: 'ogg', duration: secs === null ? undefined : formatDuration(Math.round(secs)) }
  }

  // Pictures are METADATA_BLOCK_PICTURE comments: a FLAC PICTURE block in
  // base64, which starts with the type
  override async readPictureTypes(filePath: string): Promise<number[]> {
    const raw = (await this.readComments(filePath)).metadata_block_picture
    const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
    return uniqueTypes(values.flatMap(v => {
      const block = Buffer.from(v, 'base64')
      return block.length >= 4 ? [block.readUInt32BE(0)] : []
    }))
  }

  /** The file's comments under their own names, in lower case. */
  private async readComments(filePath: string): Promise<TagMap> {
    // -e escapes line breaks and backslashes so each comment is one line.
    const { stdout } = await runTool(this.vorbiscomment, ['-l', '-e', '-R', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
    const tags: TagMap = {}
    for (const line of stdout.split('\n')) addVorbisComment(tags, unescapeVorbis(line))
    return tags
  }
}

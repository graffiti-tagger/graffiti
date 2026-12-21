// Ogg Vorbis files, through vorbiscomment. Whole-comment writes go through a
// comment file into a work file that is renamed over the original
// (workFile.ts): a picture in base64 is too long for one command-line
// argument (128 KB on Linux).
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { BaseTagDriver, uniqueTypes, type FileInfo, type PictureImage, type TagMap } from './ITagDriver.js'
import type { VorbisKeyTable } from './standardTags.js'
import { addVorbisComment, escapeVorbis, fromVorbis, toVorbis, unescapeVorbis, vorbisRemoveNames } from './vorbisComments.js'
import { DEFAULT_BINS, extOf, formatDuration, MAX_BUFFER } from './cliTools.js'
import { oggSeconds } from './audioLength.js'
import { runTool, tagWriteTimeout, TAG_TOOL_TIMEOUT_MS } from '../runTool.js'
import { replaceViaWorkFile } from '../workFile.js'
import { buildFlacPicture, parseFlacPicture } from './flacPicture.js'

/** Pictures are kept in this comment: a FLAC PICTURE block in base64. */
const PICTURE = 'metadata_block_picture'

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
    // Pictures are art, not tags (as in FLAC files)
    const { [PICTURE]: _pictures, ...comments } = await this.readComments(filePath)
    return fromVorbis(comments, this.keys)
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
    await this.writeComments(filePath, merged)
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
    return uniqueTypes(pictureValues(await this.readComments(filePath)).flatMap(v => {
      const block = Buffer.from(v, 'base64')
      return block.length >= 4 ? [block.readUInt32BE(0)] : []
    }))
  }

  async readPictures(filePath: string): Promise<PictureImage[]> {
    return pictureValues(await this.readComments(filePath)).flatMap(v => parseFlacPicture(Buffer.from(v, 'base64')) ?? [])
  }

  /** Replaces the pictures of the image's type; other pictures and comments keep their values. */
  async setPicture(filePath: string, image: PictureImage): Promise<void> {
    const comments = await this.readComments(filePath)
    const kept = pictureValues(comments).filter(v => {
      const block = Buffer.from(v, 'base64')
      return !(block.length >= 4 && block.readUInt32BE(0) === image.pictureType)
    })
    await this.writeComments(filePath, { ...comments, [PICTURE]: [...kept, buildFlacPicture(image).toString('base64')] })
  }

  /** The METADATA_BLOCK_PICTURE blocks, as stored (FLAC PICTURE blocks). */
  async readPictureBlocks(filePath: string): Promise<Buffer[]> {
    return pictureValues(await this.readComments(filePath)).map(v => Buffer.from(v, 'base64'))
  }

  /** Adds these pictures after those there; nothing is replaced. */
  async addPictures(filePath: string, images: PictureImage[]): Promise<void> {
    if (!images.length) return
    const comments = await this.readComments(filePath)
    const kept = pictureValues(comments)
    await this.writeComments(filePath, { ...comments, [PICTURE]: [...kept, ...images.map(i => buildFlacPicture(i).toString('base64'))] })
  }

  async removePictures(filePath: string): Promise<void> {
    const comments = await this.readComments(filePath)
    if (!(PICTURE in comments)) return
    const { [PICTURE]: _pictures, ...rest } = comments
    await this.writeComments(filePath, rest)
  }

  /** Replaces all the file's comments with these, through a comment file and a work file. */
  private async writeComments(filePath: string, comments: TagMap): Promise<void> {
    const lines = Object.entries(comments).flatMap(([k, v]) =>
      (Array.isArray(v) ? v : [v]).map(val => `${k.toUpperCase()}=${escapeVorbis(val)}`))
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-ogg-'))
    try {
      const list = path.join(tmpDir, 'comments.txt')
      await fs.writeFile(list, lines.map(l => l + '\n').join(''))
      const timeoutMs = await tagWriteTimeout([filePath])
      await replaceViaWorkFile(filePath, work =>
        runTool(this.vorbiscomment, ['-w', '-e', '-R', '-c', list, filePath, work], { timeoutMs, maxBuffer: MAX_BUFFER, file: filePath }).then(() => {}))
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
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

const pictureValues = (comments: TagMap): string[] => {
  const raw = comments[PICTURE]
  return raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
}

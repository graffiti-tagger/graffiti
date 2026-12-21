import { errorDetails, log } from '../eventLog.js'

export type TagValue = string | string[]
export type TagMap = Record<string, TagValue>

/** Picture types in order, repeats removed. */
export const uniqueTypes = (types: number[]): number[] => [...new Set(types)]

/** A value's non-empty strings, in order. */
export const tagValues = (value: TagValue | undefined): string[] =>
  (value === undefined ? [] : Array.isArray(value) ? value : [value]).filter(v => v !== '')

/** Whether two values hold the same non-empty strings, in order. */
export const sameValues = (a: TagValue | undefined, b: TagValue | undefined): boolean => {
  const x = tagValues(a)
  const y = tagValues(b)
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/** An embedded picture. pictureType uses ID3 APIC / FLAC PICTURE numbering (3 front cover). */
export interface PictureImage {
  data: Buffer
  mimeType: string
  pictureType: number
  /** The picture's description, where the format keeps one. */
  description?: string
}

export interface FileInfo {
  path: string
  format: 'flac' | 'mp3' | 'ogg' | 'm4a' | 'unknown'
  duration?: string
  bitrate?: number
  sampleRate?: number
  channels?: number
}

/** What a write could not do in full, for the caller to pass on (ID3v1 cutting a value short...). */
export interface WriteNotes { warnings: string[] }

export interface ITagDriver {
  readonly name: string
  canHandle(filePath: string): boolean
  readTags(filePath: string): Promise<TagMap>
  writeTags(filePath: string, tags: TagMap): Promise<WriteNotes | void>
  /** Deletes these tags from the file (names compared case-insensitively). */
  removeTags(filePath: string, keys: string[]): Promise<void>
  readFileInfo(filePath: string): Promise<FileInfo>
  /**
   * The picture types embedded in the file (ID3 APIC / FLAC PICTURE
   * numbering: 3 front cover, 4 back cover...), in file order, repeats
   * removed. [] when it has none.
   */
  readPictureTypes(filePath: string): Promise<number[]>
  /**
   * Picture reads and writes for formats whose art is written through the
   * driver (Ogg, M4A); FLAC and MP3 art is in art.ts. Writes replace the
   * pictures of the image's type and keep everything else.
   */
  readPictures?(filePath: string): Promise<PictureImage[]>
  setPicture?(filePath: string, image: PictureImage): Promise<void>
  removePictures?(filePath: string): Promise<void>
  /** Files whose tags can't be read are logged and left out of the map. */
  readTagsBatch(filePaths: string[]): Promise<Map<string, TagMap>>
  readDurationsBatch(filePaths: string[]): Promise<Map<string, string | null>>
}

// Base class with default batch implementations — drivers override where they
// can do better (e.g. FLAC's metaflac multi-file support).
export abstract class BaseTagDriver implements ITagDriver {
  abstract readonly name: string
  abstract canHandle(filePath: string): boolean
  abstract readTags(filePath: string): Promise<TagMap>
  abstract writeTags(filePath: string, tags: TagMap): Promise<WriteNotes | void>
  abstract removeTags(filePath: string, keys: string[]): Promise<void>
  abstract readFileInfo(filePath: string): Promise<FileInfo>

  async readPictureTypes(_filePath: string): Promise<number[]> {
    return []
  }

  async readTagsBatch(filePaths: string[]): Promise<Map<string, TagMap>> {
    const CONCURRENCY = 8
    const result = new Map<string, TagMap>()
    for (let i = 0; i < filePaths.length; i += CONCURRENCY) {
      const chunk = filePaths.slice(i, i + CONCURRENCY)
      const maps = await Promise.all(chunk.map(p => this.readTagsOrWarn(p)))
      chunk.forEach((p, j) => { if (maps[j]) result.set(p, maps[j]) })
    }
    return result
  }

  /** The file's tags, or null (with a warning in the event log) when they can't be read. */
  protected async readTagsOrWarn(filePath: string): Promise<TagMap | null> {
    try {
      return await this.readTags(filePath)
    } catch (err) {
      log.warn('tags', `Tags not read: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
      return null
    }
  }

  async readDurationsBatch(filePaths: string[]): Promise<Map<string, string | null>> {
    const CONCURRENCY = 8
    const result = new Map<string, string | null>()
    for (let i = 0; i < filePaths.length; i += CONCURRENCY) {
      const chunk = filePaths.slice(i, i + CONCURRENCY)
      const infos = await Promise.all(chunk.map(p => this.readFileInfo(p).catch(() => null)))
      chunk.forEach((p, j) => result.set(p, infos[j]?.duration ?? null))
    }
    return result
  }
}

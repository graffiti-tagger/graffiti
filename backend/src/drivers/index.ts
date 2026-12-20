// The tag drivers, one per format, and the registry that picks one by file
// extension. Each driver is given its format's key table, so the place each
// key is stored in comes in as data.
import { BaseTagDriver, type FileInfo, type ITagDriver, type TagMap } from './ITagDriver.js'
import { ID3_KEYS, MP4_KEYS, VORBIS_KEYS, type Id3KeyTable, type Mp4KeyTable, type VorbisKeyTable } from './standardTags.js'
import { DEFAULT_BINS, type CliBinaries } from './cliTools.js'
import { FlacDriver } from './FlacDriver.js'
import { OggDriver } from './OggDriver.js'
import { Mp3Driver } from './Mp3Driver.js'
import { M4aDriver } from './M4aDriver.js'

export type { ITagDriver, TagMap, TagValue, FileInfo } from './ITagDriver.js'
export type { CliBinaries } from './cliTools.js'
export { FlacDriver, OggDriver, Mp3Driver, M4aDriver }

/** Where each key is stored, per format: one column of the key table each. */
export interface KeyTables {
  vorbis: VorbisKeyTable
  id3: Id3KeyTable
  mp4: Mp4KeyTable
}

export const BUILT_IN_KEY_TABLES: KeyTables = { vorbis: VORBIS_KEYS, id3: ID3_KEYS, mp4: MP4_KEYS }

export interface TagDriversOptions {
  /** Read a folder's FLAC files with one metaflac call (default true). */
  batchFlac?: boolean
  keyTables?: KeyTables
}

/**
 * All formats behind one ITagDriver: each call goes to the driver for the
 * file's format, and batch reads are split by format.
 */
export class TagDrivers extends BaseTagDriver {
  readonly name = 'tags'
  readonly drivers: readonly ITagDriver[]

  constructor(bins: CliBinaries = {}, opts: TagDriversOptions = {}) {
    super()
    const b = { ...DEFAULT_BINS, ...bins }
    const keys = opts.keyTables ?? BUILT_IN_KEY_TABLES
    this.drivers = [
      new FlacDriver(keys.vorbis, b.metaflac, { batch: opts.batchFlac }),
      new OggDriver(keys.vorbis, b.vorbiscomment),
      new Mp3Driver(keys.id3),
      new M4aDriver(keys.mp4, b.AtomicParsley),
    ]
  }

  /** The driver for this file's format, or undefined. */
  find(filePath: string): ITagDriver | undefined {
    return this.drivers.find(d => d.canHandle(filePath))
  }

  /** The driver for this file's format; throws for other files. */
  for(filePath: string): ITagDriver {
    const driver = this.find(filePath)
    if (!driver) throw new Error(`Unsupported format: ${filePath}`)
    return driver
  }

  canHandle(filePath: string): boolean {
    return this.find(filePath) !== undefined
  }

  readTags(filePath: string): Promise<TagMap> {
    return this.for(filePath).readTags(filePath)
  }

  writeTags(filePath: string, tags: TagMap): Promise<void> {
    return this.for(filePath).writeTags(filePath, tags)
  }

  removeTags(filePath: string, keys: string[]): Promise<void> {
    return this.for(filePath).removeTags(filePath, keys)
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    const driver = this.find(filePath)
    return driver ? driver.readFileInfo(filePath) : { path: filePath, format: 'unknown' }
  }

  override readTagsBatch(filePaths: string[]): Promise<Map<string, TagMap>> {
    return this.batch(filePaths, (d, files) => d.readTagsBatch(files))
  }

  override readDurationsBatch(filePaths: string[]): Promise<Map<string, string | null>> {
    return this.batch(filePaths, (d, files) => d.readDurationsBatch(files))
  }

  /**
   * Runs a batch read per driver and puts the results in the order of
   * filePaths. Files no driver handles are left out.
   */
  private async batch<T>(filePaths: string[], read: (d: ITagDriver, files: string[]) => Promise<Map<string, T>>): Promise<Map<string, T>> {
    const found = new Map<string, T>()
    for (const d of this.drivers) {
      const files = filePaths.filter(p => d.canHandle(p))
      if (files.length) for (const [p, v] of await read(d, files)) found.set(p, v)
    }
    return new Map(filePaths.filter(p => found.has(p)).map(p => [p, found.get(p)!]))
  }
}

let registry = new TagDrivers()

/** The driver for this file's format. Throws for formats Graffiti can't tag. */
export function driverFor(filePath: string): ITagDriver {
  const driver = registry.find(filePath)
  if (!driver) throw new Error(`No driver available for: ${filePath}`)
  return driver
}

/** Sets up the drivers with the configured tool paths. */
export function initDrivers(bins: CliBinaries = {}, opts: TagDriversOptions = {}): void {
  registry = new TagDrivers(bins, opts)
}

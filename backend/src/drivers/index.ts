// The tag drivers, one per format, and the registry that picks one by file
// extension. Each driver is given its format's key table, so the place each
// key is stored in comes in as data.
import { BaseTagDriver, type FileInfo, type ITagDriver, type TagMap, type WriteNotes } from './ITagDriver.js'
import { currentKeyTables, keyTablesVersion, type KeyTables } from './keyTables.js'
import { DEFAULT_BINS, type CliBinaries } from './cliTools.js'
import { FlacDriver } from './FlacDriver.js'
import { OggDriver } from './OggDriver.js'
import { Mp3Driver } from './Mp3Driver.js'
import { M4aDriver } from './M4aDriver.js'

export type { ITagDriver, TagMap, TagValue, FileInfo, PictureImage } from './ITagDriver.js'
export type { CliBinaries } from './cliTools.js'
export { FlacDriver, OggDriver, Mp3Driver, M4aDriver }

export { BUILT_IN_KEY_TABLES, currentKeyTables, setKeyTables, type KeyTables } from './keyTables.js'

export interface TagDriversOptions {
  /** Read a folder's FLAC files with one metaflac call (default true). */
  batchFlac?: boolean
  /** Fixed tables; left out, the drivers follow setKeyTables. */
  keyTables?: KeyTables
}

/**
 * All formats behind one ITagDriver: each call goes to the driver for the
 * file's format, and batch reads are split by format.
 */
export class TagDrivers extends BaseTagDriver {
  readonly name = 'tags'
  private made: readonly ITagDriver[] = []
  private madeFor = -1
  private readonly bins: Required<CliBinaries>

  constructor(bins: CliBinaries = {}, private readonly opts: TagDriversOptions = {}) {
    super()
    this.bins = { ...DEFAULT_BINS, ...bins }
  }

  /** One driver per format, with the tables in use now. */
  get drivers(): readonly ITagDriver[] {
    const version = this.opts.keyTables ? 0 : keyTablesVersion()
    if (this.madeFor !== version) {
      const keys = this.opts.keyTables ?? currentKeyTables()
      const b = this.bins
      this.made = [
        new FlacDriver(keys.vorbis, b.metaflac, { batch: this.opts.batchFlac }),
        new OggDriver(keys.vorbis, b.vorbiscomment),
        new Mp3Driver(keys.id3),
        new M4aDriver(keys.mp4, b.AtomicParsley),
      ]
      this.madeFor = version
    }
    return this.made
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

  writeTags(filePath: string, tags: TagMap): Promise<WriteNotes | void> {
    return this.for(filePath).writeTags(filePath, tags)
  }

  removeTags(filePath: string, keys: string[]): Promise<void> {
    return this.for(filePath).removeTags(filePath, keys)
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    const driver = this.find(filePath)
    return driver ? driver.readFileInfo(filePath) : { path: filePath, format: 'unknown' }
  }

  override async readPictureTypes(filePath: string): Promise<number[]> {
    return this.find(filePath)?.readPictureTypes(filePath) ?? []
  }

  readPictures(filePath: string) {
    const d = this.for(filePath)
    if (!d.readPictures) throw new Error(`Reading embedded art through the ${d.name} driver is not supported`)
    return d.readPictures(filePath)
  }

  setPicture(filePath: string, image: import('./ITagDriver.js').PictureImage) {
    const d = this.for(filePath)
    if (!d.setPicture) throw new Error(`Embedding art through the ${d.name} driver is not supported`)
    return d.setPicture(filePath, image)
  }

  removePictures(filePath: string) {
    const d = this.for(filePath)
    if (!d.removePictures) throw new Error(`Removing art through the ${d.name} driver is not supported`)
    return d.removePictures(filePath)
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

// What the route modules are given. Each module takes the parts it uses, so
// a test can pass a temp database and config, real drivers on small files,
// and fakes for the network and for long jobs.
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import type { ITagDriver } from '../drivers/index.js'
import type { updateTags } from '../tagWriter.js'
import type { log } from '../eventLog.js'

export interface CoreDeps {
  /** The library database (tracks, tag schema, event log). */
  db: () => Database.Database
  /** The settings as saved now. */
  config: () => Promise<Config>
  /**
   * Throws PathAccessError (400/403) unless every path is in the library or
   * inbox folder, after following symlinks. See pathGuard.ts.
   */
  guardPaths: (paths: unknown) => Promise<void>
  log: typeof log
}

export interface TagIoDeps {
  /** The tag driver for a file's format. */
  driverFor: (filePath: string) => ITagDriver
  /** Every tag write goes through this (tagWriter.ts). */
  updateTags: typeof updateTags
  /** Re-reads one file into the library index. */
  rescanFile: (filePath: string) => Promise<void>
}

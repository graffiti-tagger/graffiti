// Every tag write goes through here. For each file, one write at a time:
// read the tags it has now (a failed read stops the write), write only the
// keys whose value changes, read the tags back, and log one event that says
// what changed. A job cancel doesn't stop a write part way: the write runs
// uncancellable (see cancel.ts), so the file is always finished.
import { driverFor } from './drivers/index.js'
import { sameValues, type ITagDriver, type TagMap, type TagValue } from './drivers/ITagDriver.js'
import { canonicalKey } from './drivers/standardTags.js'
import { withPathLock } from './pathLock.js'
import { uncancellable } from './cancel.js'
import { log, type LogLevel } from './eventLog.js'

export interface WriteContext {
  /** The part of the app writing, for the event log ("tags", "acoustid"...). */
  source: string
  /** Why, as the event's message ("Tags written", "MusicBrainz tags written"...). */
  reason: string
  /** The event's level when the write goes as planned (default info). */
  level?: Exclude<LogLevel, 'error'>
  /** Another driver than the one for the file's format (tests). */
  driver?: ITagDriver
}

export interface TagChange {
  key: string
  from?: TagValue
  to?: TagValue
}

export interface WriteResult {
  /** The keys written or removed, with their values before and after. Empty when nothing changed. */
  changes: TagChange[]
  /** The tags before the write. */
  before: TagMap
  /** The tags read back after the write (the same as before when nothing changed). */
  after: TagMap
  /** What the write could not do in full (ID3v1 cutting a value short...); also in the event log. */
  warnings?: string[]
}

/** New values for some keys, or a function that works them out from the file's current tags. */
export type TagUpdate = TagMap | ((current: TagMap) => TagMap)

// Long values (lyrics, fingerprints) are cut short in the event log
const MAX_VALUE_CHARS = 200
const MAX_LOGGED_CHANGES = 50

/** The file's tags. */
export function readTags(filePath: string): Promise<TagMap> {
  return driverFor(filePath).readTags(filePath)
}

/**
 * Sets the given keys. An empty value removes the key. Keys that already
 * have the value are left as they are. Throws, writing nothing, when the
 * file's current tags can't be read.
 */
export function updateTags(filePath: string, update: TagUpdate, ctx: WriteContext): Promise<WriteResult> {
  return uncancellable(() => withPathLock(filePath, async () => {
    const driver = ctx.driver ?? driverFor(filePath)
    const before = await readCurrent(driver, filePath)
    const wanted = typeof update === 'function' ? update(before) : update
    const changed: TagMap = Object.fromEntries(
      Object.entries(wanted).filter(([key, value]) => !sameValues(value, before[canonicalKey(key)])))
    if (Object.keys(changed).length === 0) return { changes: [], before, after: before }
    const notes = await driver.writeTags(filePath, changed)
    const after = await driver.readTags(filePath)
    const changes = Object.entries(changed).map(([key, to]) => ({ key, from: before[canonicalKey(key)], to }))
    // A format may store a value its own way (a track number given as 3/12
    // is stored as 3 and a total of 12); those are noted, not failures
    const differ = changes.filter(c => !sameValues(c.to, after[canonicalKey(c.key)])).map(c => c.key)
    const warnings = notes?.warnings ?? []
    logWrite(filePath, ctx, changes, differ, warnings)
    return { changes, before, after, ...(warnings.length ? { warnings } : {}) }
  }))
}

/**
 * Removes these keys (each key's own name only), or the keys a function
 * picks from the file's current tags. Keys the file doesn't have are left out. Throws, writing nothing, when the file's current tags can't be read.
 */
export function removeTags(filePath: string, keys: string[] | ((current: TagMap) => string[]), ctx: WriteContext): Promise<WriteResult> {
  return uncancellable(() => withPathLock(filePath, async () => {
    const driver = ctx.driver ?? driverFor(filePath)
    const before = await readCurrent(driver, filePath)
    const list = typeof keys === 'function' ? keys(before) : keys
    const present = [...new Set(list.map(canonicalKey))].filter(k => before[k] !== undefined)
    if (present.length === 0) return { changes: [], before, after: before }
    await driver.removeTags(filePath, present)
    const after = await driver.readTags(filePath)
    const changes = present.map(key => ({ key, from: before[key] }))
    logWrite(filePath, ctx, changes, present.filter(k => after[k] !== undefined))
    return { changes, before, after }
  }))
}

async function readCurrent(driver: ITagDriver, filePath: string): Promise<TagMap> {
  try {
    return await driver.readTags(filePath)
  } catch (err) {
    // Writing over tags that couldn't be read could drop them
    throw new Error(`Tags not written: the file's current tags could not be read: ${(err as Error).message}`, { cause: err })
  }
}

const cut = (value: TagValue | undefined): TagValue | undefined => {
  const one = (s: string) => s.length > MAX_VALUE_CHARS ? `${s.slice(0, MAX_VALUE_CHARS)}…` : s
  return value === undefined ? undefined : Array.isArray(value) ? value.map(one) : one(value)
}

function logWrite(filePath: string, ctx: WriteContext, changes: TagChange[], differ: string[], warnings: string[] = []): void {
  const details: Record<string, unknown> = {
    keys: changes.map(c => c.key),
    changes: changes.slice(0, MAX_LOGGED_CHANGES).map(c => ({ key: c.key, from: cut(c.from), to: cut(c.to) })),
  }
  if (changes.length > MAX_LOGGED_CHANGES) details.moreChanges = changes.length - MAX_LOGGED_CHANGES
  if (warnings.length) details.warnings = warnings
  if (differ.length) {
    details.readBackDiffers = differ
    log.warn(ctx.source, `${ctx.reason}; some read back differently`, { path: filePath, details })
  } else if (warnings.length) {
    log.warn(ctx.source, `${ctx.reason}; ${warnings.join('; ')}`, { path: filePath, details })
  } else {
    log[ctx.level ?? 'info'](ctx.source, ctx.reason, { path: filePath, details })
  }
}

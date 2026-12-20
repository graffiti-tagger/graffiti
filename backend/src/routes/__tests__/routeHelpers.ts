// Shared set-up for the route tests: a temp folder holding the database,
// config.json, a library and an inbox; and an app with one route module on
// it, built like the real one (createApp: validation, security, errors).
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyPluginAsync } from 'fastify'
import { BINS, hasBin, makeSilentFlac } from '../../__tests__/helpers.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb } from '../../db.js'
import { initDrivers, driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { createApp } from '../../app.js'
import { appDeps, type AppDeps } from '../index.js'
import { waitForJob, getJob } from '../../jobs.js'

export interface TestEnv {
  dir: string
  library: string
  inbox: string
  cleanup: () => Promise<void>
}

/**
 * Points the database and config.json at a new temp folder (set before the
 * database is first opened, so once per test file) and saves a config with
 * the library and inbox in it.
 */
export async function setupEnv(name: string): Promise<TestEnv> {
  const dir = await mkdtemp(join(tmpdir(), `gt-routes-${name}-`))
  process.env.GT_DATA_DIR = dir
  process.env.GT_CONFIG_DIR = dir
  const library = join(dir, 'library')
  const inbox = join(dir, 'inbox')
  await mkdir(library)
  await mkdir(inbox)
  const config = await readConfig()
  await writeConfig({ ...config, libraryPath: library, inboxPath: inbox, bins: { ...config.bins, ...BINS } })
  initDrivers(BINS)
  return {
    dir, library, inbox,
    cleanup: async () => { getDb().close(); await rm(dir, { recursive: true, force: true }) },
  }
}

/** The app with one route module, its dependencies real unless overridden. */
export async function routeApp(plugin: FastifyPluginAsync<AppDeps>, overrides: Partial<AppDeps> = {}) {
  const app = await createApp()
  await app.register(plugin, { ...appDeps(), ...overrides })
  return app
}

export const canTagFlac = async () => (await hasBin(BINS.metaflac)) && (await hasBin(BINS.ffmpeg))

/** A 1-second FLAC file with these tags, in the library index. */
export async function flacFile(filePath: string, tags: Record<string, string> = {}): Promise<string> {
  await mkdir(join(filePath, '..'), { recursive: true })
  await makeSilentFlac(filePath)
  if (Object.keys(tags).length) await driverFor(filePath).writeTags(filePath, tags)
  await rescanFile(filePath, driverFor(filePath))
  return filePath
}

/** The `error` of a 400 reply, for checking that invalid input was refused. */
export function badRequest(res: { statusCode: number; json: () => { error?: string } }): string {
  if (res.statusCode !== 400) throw new Error(`expected 400, got ${res.statusCode}: ${JSON.stringify(res.json())}`)
  return res.json().error ?? ''
}

/** A reply that started a job (202 with jobId): waits for the job and returns it. */
export async function finishedJob(res: { statusCode: number; body: string; json: () => { jobId?: string } }) {
  if (res.statusCode !== 202) throw new Error(`expected 202, got ${res.statusCode}: ${res.body}`)
  const id = res.json().jobId!
  await waitForJob(id)
  return getJob(id)!
}

// Every API route module, and the real dependencies server.ts gives them.
import type { FastifyInstance } from 'fastify'
import path from 'path'
import { readConfig, writeConfig } from '../config.js'
import { getDb, getTagPrefs } from '../db.js'
import { initDrivers, driverFor } from '../drivers/index.js'
import { updateTags } from '../tagWriter.js'
import { rescanFile } from '../scanner.js'
import { generateFingerprint } from '../fingerprint.js'
import { downloadUrlToInbox } from '../inbox-ingest.js'
import { startBatchJob } from '../batch.js'
import { startProcessRun, startRefetchRun, startLibraryReplayGain, startScan, startRemoveIgnoredTags } from '../jobKinds.js'
import { runReplayGain } from '../pipeline/replaygain.js'
import { fetchCoverArt, fetchCoverImage, listCoverArt } from '../pipeline/coverart.js'
import { itunes } from '../pipeline/itunes.js'
import { lookupAcoustID, batchSubmitAcoustID, listAcoustIDsByMbid } from '../pipeline/acoustid.js'
import { ACOUSTID_APP_KEY } from '../constants.js'
import { musicbrainz, musicbrainzCredentials } from '../musicbrainz/client.js'
import { assertAllWithinRoots, configRoots, SYMLINK_OUTSIDE } from '../pathGuard.js'
import { log } from '../eventLog.js'
import { settingsRoutes, type SettingsRouteDeps } from './settings.js'
import { eventRoutes } from './events.js'
import { fsRoutes } from './fs.js'
import { jobRoutes } from './jobs.js'
import { artRoutes, type ArtRouteDeps } from './art.js'
import { tagRoutes, type TagRouteDeps } from './tags.js'
import { inboxRoutes, type InboxRouteDeps } from './inbox.js'
import { pipelineRoutes, type PipelineRouteDeps } from './pipeline.js'
import { replayGainRoutes, type ReplayGainRouteDeps } from './replaygain.js'
import { acoustidRoutes, type AcoustIDRouteDeps } from './acoustid.js'
import { musicbrainzRoutes, type MusicBrainzRouteDeps } from './musicbrainz.js'
import { libraryRoutes, type LibraryRouteDeps } from './library.js'
import { integrityRoutes, type IntegrityRouteDeps } from './integrity.js'
import { tagFormatsRoutes, type TagFormatsRouteDeps } from './tagFormats.js'
import { startIntegrityRun } from '../pipeline/integrityRuns.js'
import { spectrogramPng } from '../pipeline/spectrum.js'

export type AppDeps = SettingsRouteDeps & ArtRouteDeps & TagRouteDeps & InboxRouteDeps & PipelineRouteDeps
  & ReplayGainRouteDeps & AcoustIDRouteDeps & MusicBrainzRouteDeps & LibraryRouteDeps & IntegrityRouteDeps & TagFormatsRouteDeps

/** Logs inbox files that are symlinks to elsewhere, found by the inbox listing or the watcher. */
export function reportSymlinked(paths: string[]): void {
  if (paths.length) log.warn('security', `${paths.length} symlinked file(s) in the inbox were left alone. ${SYMLINK_OUTSIDE}.`, { path: path.dirname(paths[0]), details: { files: paths } })
}

export function appDeps(): AppDeps {
  const config = () => readConfig()
  return {
    db: getDb,
    config,
    // Client-supplied paths must be inside the library or inbox folder, as
    // configured now, after following symlinks
    guardPaths: async paths => assertAllWithinRoots(paths, configRoots(await config())),
    log,
    saveConfig: writeConfig,
    applyBins: bins => initDrivers(bins),
    driverFor,
    updateTags,
    rescanFile: filePath => rescanFile(filePath, driverFor(filePath)),
    fetchCoverArt,
    listCoverArt,
    fetchCoverImage,
    itunes,
    downloadUrlToInbox,
    startBatchJob,
    reportSymlinked,
    startProcessRun,
    startRefetchRun,
    startRemoveIgnoredTags,
    startLibraryReplayGain,
    startScan,
    runReplayGain,
    fingerprint: async filePath => generateFingerprint(filePath, (await config()).bins.fpcalc),
    acoustid: (fingerprint, duration) => lookupAcoustID(fingerprint, duration, ACOUSTID_APP_KEY),
    acoustidByRecording: recordingIds => listAcoustIDsByMbid(recordingIds, ACOUSTID_APP_KEY),
    acoustidSubmit: (submissions, userKey) => batchSubmitAcoustID(submissions, ACOUSTID_APP_KEY, userKey),
    musicbrainz,
    credentials: async () => musicbrainzCredentials(await config()),
    readTags: filePath => driverFor(filePath).readTags(filePath),
    tagPrefs: paths => getTagPrefs(getDb(), paths),
    startIntegrityRun,
    spectrogram: spectrogramPng,
  }
}

export async function registerRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  await app.register(settingsRoutes, deps)
  await app.register(eventRoutes, deps)
  await app.register(fsRoutes, deps)
  await app.register(jobRoutes)
  await app.register(artRoutes, deps)
  await app.register(tagRoutes, deps)
  await app.register(inboxRoutes, deps)
  await app.register(pipelineRoutes, deps)
  await app.register(replayGainRoutes, deps)
  await app.register(acoustidRoutes, deps)
  await app.register(musicbrainzRoutes, deps)
  await app.register(libraryRoutes, deps)
  await app.register(integrityRoutes, deps)
  await app.register(tagFormatsRoutes, deps)
}

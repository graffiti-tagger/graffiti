// The release picker's routes with MusicBrainz, AcoustID and the files mocked.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { musicbrainzRoutes, type MusicBrainzRouteDeps } from '../musicbrainz.js'
import type { MBRecording, MBRelease, MBReleaseDetail } from '../../musicbrainz/client.js'
import { MusicBrainzNotFoundError } from '../../musicbrainz/client.js'
import { getDb, getTagPrefs, getTrackByPath } from '../../db.js'
import { readTags } from '../../tagWriter.js'
import { waitForJob, getJob, jobEvents, cancelJob } from '../../jobs.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('musicbrainz')
after(env.cleanup)

const listed = (id: string): MBRelease => ({
  id, title: 'Other', date: '2000', status: 'Official', trackNumber: '1', trackCount: 10, discNumber: '1', discCount: 1,
  totalTracks: 10, labelName: null, labelCatalogNo: null, country: 'US', format: 'CD', disambiguation: null,
  releaseGroupId: 'other-group', releaseTrackId: 't', albumArtist: 'A',
})

const ownRelease: MBReleaseDetail = {
  id: 'own-release', title: 'The White Album', date: '1968-11-22', status: 'Official', country: 'GB',
  artist: 'The Beatles', artistId: 'beatles', releaseGroupId: 'white', labelName: 'Apple', labelCatalogNo: 'PCS 7067',
  discCount: 2, totalTracks: 30,
  tracks: [{ recordingId: 'rec-own', trackId: 'trk-1', title: 'Back in the U.S.S.R.', number: '1', position: 1, discNumber: 1, discCount: 2, trackCount: 17, artist: 'The Beatles', artistId: 'beatles' }],
}

async function setup(over: Partial<MusicBrainzRouteDeps> = {}, tags: Record<string, Record<string, unknown>> = {}) {
  const calls = { recordings: [] as string[], releases: [] as string[] }
  const deps: Partial<MusicBrainzRouteDeps> = {
    guardPaths: async () => {},
    credentials: async () => undefined,
    fingerprint: async () => ({ fingerprint: 'fp', duration: 200 }),
    // AcoustID lists another recording first; the file's own recording second
    acoustid: async () => [{ acoustidId: 'aid', confidence: 0.9, recordingId: 'rec-other', recordingIds: ['rec-other', 'rec-own'] }],
    readTags: async p => tags[p] ?? {},
    tagPrefs: () => new Map(),
    musicbrainz: {
      getRecording: async (id: string): Promise<MBRecording> => {
        calls.recordings.push(id)
        return { id, title: 'Back in the U.S.S.R.', artist: 'The Beatles', artistId: 'beatles', durationMs: null, genres: [], releases: [listed(`on-${id}`)] }
      },
      getRelease: async (id: string): Promise<MBReleaseDetail> => {
        calls.releases.push(id)
        if (id === ownRelease.id) return ownRelease
        throw new MusicBrainzNotFoundError(`release/${id}`)
      },
      searchReleases: async () => [],
    },
    ...over,
  }
  const app = await routeApp(musicbrainzRoutes, deps)
  return { app, calls }
}

// The lookup is a job: 202 at once, then its result (or its error) once it ends
async function lookup(app: Awaited<ReturnType<typeof setup>>['app'], paths: string[]) {
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths } })
  assert.equal(res.statusCode, 202)
  const { jobId } = res.json()
  await waitForJob(jobId)
  const job = getJob(jobId)!
  return { job, body: job.result as any, events: (jobEvents(jobId) ?? []).map(e => e.event as any) }
}

const tagged = {
  '/lib/a/01.flac': { musicbrainz_recordingid: 'rec-own', musicbrainz_releaseid: 'own-release', musicbrainz_releasegroupid: 'white' },
  // Picard's name for the release ID is read too
  '/lib/a/02.flac': { 'name:musicbrainz_releaseid': 'own-release' },
}

test('lookup uses the album\'s own recording, release and release group IDs', async () => {
  const { app, calls } = await setup({}, tagged)
  const { job, body } = await lookup(app, Object.keys(tagged))
  assert.equal(job.status, 'done')
  // The file's own recording is looked up, not AcoustID's first one
  assert.deepEqual(calls.recordings, ['rec-own', 'rec-other'])
  assert.equal(body.perPath[0].recordingId, 'rec-own')
  assert.equal(body.perPath[1].recordingId, 'rec-other')
  assert.deepEqual(body.fileReleaseIds, ['own-release'])
  assert.deepEqual(body.fileReleaseGroupIds, ['white'])
  // The album's release wasn't on either recording's list: it is looked up once, with full counts
  assert.deepEqual(calls.releases, ['own-release'])
  assert.deepEqual(body.albumReleases.map((r: { id: string; totalTracks: number; discCount: number }) => [r.id, r.totalTracks, r.discCount]), [['own-release', 30, 2]])
})

test('lookup does not look up the album\'s release again when a recording lists it', async () => {
  const { app, calls } = await setup({}, { '/lib/a/01.flac': { musicbrainz_releaseid: 'on-rec-other' } })
  const { body } = await lookup(app, ['/lib/a/01.flac'])
  assert.deepEqual(calls.releases, [])
  assert.deepEqual(body.albumReleases, [])
  assert.deepEqual(body.fileReleaseIds, ['on-rec-other'])
})

test('lookup still offers the album\'s release when the fingerprint finds nothing', async () => {
  const { app } = await setup({ acoustid: async () => [] }, tagged)
  const { body } = await lookup(app, Object.keys(tagged))
  assert.equal(body.perPath[0].recordingId, null)
  assert.deepEqual(body.albumReleases.map((r: { id: string }) => r.id), ['own-release'])
})

test('lookup skips a release ID MusicBrainz does not know', async () => {
  const { app } = await setup({}, { '/lib/a/01.flac': { musicbrainz_releaseid: 'gone' } })
  const { job, body } = await lookup(app, ['/lib/a/01.flac'])
  assert.equal(job.status, 'done')
  assert.deepEqual(body.albumReleases, [])
})

test('lookup reports each track\'s step, then the album\'s release lookups', async () => {
  const tags = {
    '/lib/a/01.flac': { title: 'Back in the U.S.S.R.', musicbrainz_releaseid: 'own-release' },
    '/lib/a/02.flac': {},
  }
  const { app } = await setup({}, tags)
  const { job, events } = await lookup(app, Object.keys(tags))
  assert.equal(job.kind, 'lookup')
  assert.equal(job.unit, 'tracks')
  const steps = events.map(e => e.stage === 'track' ? `${e.step} ${e.index}/${e.total} ${e.name}` : `${e.stage} ${e.index}/${e.total}`)
  assert.deepEqual(steps, [
    'fingerprint 1/2 Back in the U.S.S.R.', 'acoustid 1/2 Back in the U.S.S.R.', 'musicbrainz 1/2 Back in the U.S.S.R.',
    // No title tag: the file name
    'fingerprint 2/2 02.flac', 'acoustid 2/2 02.flac', 'musicbrainz 2/2 02.flac',
    'releases 1/1',
  ])
})

test('a cancelled lookup stops before the next track', async () => {
  const fingerprinted: string[] = []
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  const { app } = await setup({
    fingerprint: async p => { fingerprinted.push(p); await held; return { fingerprint: 'fp', duration: 200 } },
  })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: ['/lib/c/01.flac', '/lib/c/02.flac'] } })
  const { jobId } = res.json()
  assert.equal(cancelJob(jobId), 'cancelling')
  release()
  await waitForJob(jobId)
  assert.equal(getJob(jobId)!.status, 'cancelled')
  assert.deepEqual(fingerprinted, ['/lib/c/01.flac'])
})

test('lookup refuses paths outside the library and inbox', async () => {
  const { app } = await setup({ guardPaths: async () => { throw Object.assign(new Error('outside'), { statusCode: 403 }) } })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: ['/etc/passwd'] } })
  assert.equal(res.statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: {} })).statusCode, 400)
})

test('preview returns current and proposed tags and saved choices', async () => {
  const { app } = await setup({ tagPrefs: () => new Map([['/lib/a/01.flac', new Set(['album'])]]) }, {
    '/lib/a/01.flac': { album: 'White Album', tracknumber: '1', discnumber: '1', title: 'Back in the USSR' },
  })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/preview', payload: { releaseId: 'own-release', paths: ['/lib/a/01.flac'] } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.release.totalTracks, 30)
  assert.equal(body.files[0].current.album, 'White Album')
  assert.equal(body.files[0].proposed.album, 'The White Album')
  assert.equal(body.files[0].proposed.title, 'Back in the U.S.S.R.')
  assert.deepEqual(body.files[0].keep, ['album'])
})

test('preview and search refuse invalid input', async () => {
  const { app } = await setup()
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/musicbrainz/preview', payload: { paths: ['/lib/a/01.flac'] } })), /releaseId/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/musicbrainz/search', payload: { artist: 42 } })), /artist must be string/)
  assert.equal(badRequest(await app.inject({ method: 'POST', url: '/api/library/musicbrainz/search', payload: {} })), 'artist or album required')
})

test('search passes artist and album to MusicBrainz', async () => {
  const seen: string[][] = []
  const { app } = await setup({ musicbrainz: { getRecording: async () => { throw new Error('unused') }, getRelease: async () => ownRelease, searchReleases: async (artist: string, album: string) => { seen.push([artist, album]); return [] } } })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/search', payload: { album: 'The White Album' } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { releases: [] })
  assert.deepEqual(seen, [['', 'The White Album']])
})

test('apply-tags writes the tags and saves the tag preferences', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(env.library, 'mb', '01.flac'), { title: 'Old' })
  const app = await routeApp(musicbrainzRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/apply-tags', payload: {
    writes: [{ path: file, tags: { title: 'New', album: 'Album' } }],
    prefsToSet: [{ path: file, tagKey: 'genre' }],
  } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true })
  assert.equal((await readTags(file)).title, 'New')
  assert.equal(getTrackByPath(getDb(), file)?.album, 'Album')
  assert.deepEqual([...(getTagPrefs(getDb(), [file]).get(file) ?? [])], ['genre'])
})

test('apply-tags refuses invalid input and paths outside the library', async () => {
  const app = await routeApp(musicbrainzRoutes)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/musicbrainz/apply-tags', payload: { writes: [{ path: join(env.library, 'x.flac'), tags: { title: 5 } }] } })), /title/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/library/musicbrainz/apply-tags', payload: { writes: 'x' } })), /writes must be array/)
  const outside = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/apply-tags', payload: { writes: [{ path: '/etc/passwd', tags: { title: 'x' } }] } })
  assert.equal(outside.statusCode, 403)
})

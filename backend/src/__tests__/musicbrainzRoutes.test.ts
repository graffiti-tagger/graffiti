// The release picker's routes with MusicBrainz, AcoustID and the files mocked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { registerMusicBrainzRoutes, type MusicBrainzRouteDeps } from '../musicbrainzRoutes.js'
import type { MBRecording, MBRelease, MBReleaseDetail } from '../musicbrainz/client.js'
import { MusicBrainzNotFoundError } from '../musicbrainz/client.js'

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

function setup(over: Partial<MusicBrainzRouteDeps> = {}, tags: Record<string, Record<string, unknown>> = {}) {
  const calls = { recordings: [] as string[], releases: [] as string[] }
  const deps: MusicBrainzRouteDeps = {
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
  const app = Fastify()
  registerMusicBrainzRoutes(app, deps)
  return { app, calls }
}

const tagged = {
  '/lib/a/01.flac': { musicbrainz_recordingid: 'rec-own', musicbrainz_releaseid: 'own-release', musicbrainz_releasegroupid: 'white' },
  // Picard's name for the release ID is read too
  '/lib/a/02.flac': { 'name:musicbrainz_releaseid': 'own-release' },
}

test('lookup uses the album\'s own recording, release and release group IDs', async () => {
  const { app, calls } = setup({}, tagged)
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: Object.keys(tagged) } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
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
  const { app, calls } = setup({}, { '/lib/a/01.flac': { musicbrainz_releaseid: 'on-rec-other' } })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: ['/lib/a/01.flac'] } })
  assert.deepEqual(calls.releases, [])
  assert.deepEqual(res.json().albumReleases, [])
  assert.deepEqual(res.json().fileReleaseIds, ['on-rec-other'])
})

test('lookup still offers the album\'s release when the fingerprint finds nothing', async () => {
  const { app } = setup({ acoustid: async () => [] }, tagged)
  const body = (await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: Object.keys(tagged) } })).json()
  assert.equal(body.perPath[0].recordingId, null)
  assert.deepEqual(body.albumReleases.map((r: { id: string }) => r.id), ['own-release'])
})

test('lookup skips a release ID MusicBrainz does not know', async () => {
  const { app } = setup({}, { '/lib/a/01.flac': { musicbrainz_releaseid: 'gone' } })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: ['/lib/a/01.flac'] } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().albumReleases, [])
})

test('lookup refuses paths outside the library and inbox', async () => {
  const { app } = setup({ guardPaths: async () => { throw Object.assign(new Error('outside'), { statusCode: 403 }) } })
  const res = await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: { paths: ['/etc/passwd'] } })
  assert.equal(res.statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/library/musicbrainz/lookup', payload: {} })).statusCode, 400)
})

test('preview returns current and proposed tags and saved choices', async () => {
  const { app } = setup({ tagPrefs: () => new Map([['/lib/a/01.flac', new Set(['album'])]]) }, {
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

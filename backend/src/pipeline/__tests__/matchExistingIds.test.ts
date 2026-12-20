// Ranking fingerprint matches by the MusicBrainz IDs a file already has.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { jsonResponse } from '../../__tests__/helpers.js'
import { lookupAcoustID } from '../acoustid.js'
import { MusicBrainzClient, type MBRecording, type MBRelease } from '../../musicbrainz/client.js'
import {
  fileIdentifiers, findLibraryDuplicate, rankAcoustIDMatches, chooseReleaseForFile, identifierMismatch, releaseFromTracklist, reviewReason,
} from '../process.js'

const client = new MusicBrainzClient({ minGapMs: 0 })
const lookupRecording = (id: string) => client.getRecording(id)
const fetchReleaseTracklist = (id: string) => client.getRelease(id)

let originalFetch: typeof globalThis.fetch
let responses: Record<string, unknown> = {}
before(() => {
  originalFetch = globalThis.fetch
  globalThis.fetch = async (url: RequestInfo | URL) => {
    const u = String(url)
    const key = Object.keys(responses).find(k => u.includes(k))
    if (!key) throw new Error(`unexpected fetch ${u}`)
    return jsonResponse(responses[key])
  }
})
after(() => { globalThis.fetch = originalFetch })

function release(id: string, title: string, group = `rg-${id}`): MBRelease {
  return {
    id, title, date: '1968', status: 'Official', trackNumber: '1', trackCount: 17, discNumber: '1',
    discCount: 2, totalTracks: 30, labelName: null, labelCatalogNo: null, country: null, format: null,
    disambiguation: null, releaseGroupId: group, releaseTrackId: `t-${id}`, albumArtist: 'The Beatles',
  }
}

const recording: MBRecording = {
  id: 'rec-a', title: 'Back in the U.S.S.R.', artist: 'The Beatles', artistId: 'beatles', durationMs: null, genres: [],
  releases: [release('uk', 'The Beatles', 'white'), release('us', 'The Beatles', 'white'), release('comp', '1967–1970', 'blue')],
}

describe('fileIdentifiers', () => {
  test('reads the IDs under the driver keys and Picard\'s names', () => {
    const ids = fileIdentifiers({
      musicbrainz_recordingid: 'rec-a', musicbrainz_albumid: 'us',
      musicbrainz_releasetrackid: 't-us', musicbrainz_releasegroupid: 'white', title: 'x',
    })
    assert.deepEqual(ids, { recordingIds: ['rec-a'], releaseIds: ['us'], releaseTrackIds: ['t-us'], releaseGroupIds: ['white'] })
  })

  test('MUSICBRAINZ_ALBUMRELEASEGROUPID is not a name for the release group ID', () => {
    assert.deepEqual(fileIdentifiers({ musicbrainz_albumreleasegroupid: 'white' }).releaseGroupIds, [])
  })

  test('Picard\'s MUSICBRAINZ_TRACKID is the recording ID, not the release track ID', () => {
    const ids = fileIdentifiers({ MUSICBRAINZ_TRACKID: 'rec-a', MUSICBRAINZ_RELEASETRACKID: 't-us' })
    assert.deepEqual(ids.recordingIds, ['rec-a'])
    assert.deepEqual(ids.releaseTrackIds, ['t-us'])
  })
})

describe('fileIdentifiers: IDs under the names older Graffiti versions wrote', () => {
  test('are used when the standard field is empty', () => {
    const ids = fileIdentifiers({ 'name:musicbrainz_recordingid': 'old-rec', 'name:musicbrainz_releaseid': 'old-rel' })
    assert.deepEqual(ids.recordingIds, ['old-rec'])
    assert.deepEqual(ids.releaseIds, ['old-rel'])
  })

  test('are not used when the standard field has a value', () => {
    const ids = fileIdentifiers({
      musicbrainz_recordingid: 'rec-a', 'name:musicbrainz_recordingid': 'old-rec',
      musicbrainz_releaseid: 'us', 'name:musicbrainz_releaseid': 'old-rel',
    })
    assert.deepEqual(ids.recordingIds, ['rec-a'])
    assert.deepEqual(ids.releaseIds, ['us'])
  })

  test('a library file tagged only under the old name is a duplicate', () => {
    const tracks = [{ path: '/lib/old.flac', tags_json: JSON.stringify({ 'name:musicbrainz_recordingid': 'rec-a' }) }]
    assert.equal(findLibraryDuplicate(tracks, 'rec-a')?.path, '/lib/old.flac')
  })
})

describe('findLibraryDuplicate', () => {
  test('finds a library track holding the recording under either name', () => {
    const tracks = [
      { path: '/lib/a.flac', tags_json: JSON.stringify({ title: 'x' }) },
      { path: '/lib/b.flac', tags_json: JSON.stringify({ MUSICBRAINZ_TRACKID: 'rec-a' }) },
      { path: '/lib/c.mp3', tags_json: JSON.stringify({ musicbrainz_recordingid: 'rec-c' }) },
      { path: '/lib/d.flac', tags_json: 'not json' },
    ]
    assert.equal(findLibraryDuplicate(tracks, 'rec-a')?.path, '/lib/b.flac')
    assert.equal(findLibraryDuplicate(tracks, 'rec-c')?.path, '/lib/c.mp3')
    assert.equal(findLibraryDuplicate(tracks, 'rec-z'), undefined)
    assert.equal(findLibraryDuplicate(tracks, undefined), undefined)
  })
})

describe('rankAcoustIDMatches', () => {
  test('lookupAcoustID keeps every recording of a result', async () => {
    responses = { 'api.acoustid.org/v2/lookup': { status: 'ok', results: [{ id: 'aid-1', score: 0.97, recordings: [{ id: 'rec-b' }, { id: 'rec-a' }] }] } }
    const matches = await lookupAcoustID('fp', 120, 'key')
    assert.equal(matches[0].recordingId, 'rec-b')
    assert.deepEqual(matches[0].recordingIds, ['rec-b', 'rec-a'])
  })

  test('the file\'s recording is preferred over the first recording of the best result', async () => {
    responses = { 'api.acoustid.org/v2/lookup': { status: 'ok', results: [{ id: 'aid-1', score: 0.97, recordings: [{ id: 'rec-b' }, { id: 'rec-a' }] }] } }
    const ranked = rankAcoustIDMatches(await lookupAcoustID('fp', 120, 'key'), ['rec-a'])
    assert.equal(ranked.usedFileRecording, true)
    assert.equal(ranked.matches[0].recordingId, 'rec-a')
    assert.equal(ranked.matches[0].acoustidId, 'aid-1')
    assert.equal(ranked.matches[0].confidence, 0.97)
  })

  test('a lower-scored result holding the file\'s recording moves first, with its own score', () => {
    const ranked = rankAcoustIDMatches([
      { acoustidId: 'aid-1', confidence: 0.97, recordingId: 'rec-b', recordingIds: ['rec-b'] },
      { acoustidId: 'aid-2', confidence: 0.6, recordingId: 'rec-a', recordingIds: ['rec-a'] },
    ], ['rec-a'])
    assert.deepEqual(ranked.matches.map(m => m.acoustidId), ['aid-2', 'aid-1'])
    assert.equal(ranked.matches[0].confidence, 0.6)
  })

  test('order is unchanged when the file has no recording ID or it is not among the results', () => {
    const matches = [{ acoustidId: 'aid-1', confidence: 0.97, recordingId: 'rec-b', recordingIds: ['rec-b'] }]
    assert.equal(rankAcoustIDMatches(matches, []).usedFileRecording, false)
    const ranked = rankAcoustIDMatches(matches, ['rec-zzz'])
    assert.equal(ranked.usedFileRecording, false)
    assert.equal(ranked.matches[0].recordingId, 'rec-b')
  })
})

describe('chooseReleaseForFile with the file\'s IDs', () => {
  const none = { recordingIds: [], releaseIds: [], releaseTrackIds: [], releaseGroupIds: [] }

  test('the file\'s release ID wins, even when the album title differs from MusicBrainz', async () => {
    responses = { '/ws/2/recording/': {
      id: 'rec-a', title: 'Back in the U.S.S.R.', 'artist-credit': [{ artist: { id: 'beatles', name: 'The Beatles' } }],
      releases: [
        { id: 'uk', title: 'The Beatles', 'release-group': { id: 'white' }, media: [{ 'track-count': 17, tracks: [{ id: 't-uk', number: '1' }] }] },
        { id: 'us', title: 'The Beatles', 'release-group': { id: 'white' }, media: [{ 'track-count': 17, tracks: [{ id: 't-us', number: '1' }] }] },
      ],
    } }
    const rec = await lookupRecording('rec-a')
    const choice = chooseReleaseForFile(rec, 'The White Album', { ...none, releaseIds: ['us'] })
    assert.equal(choice.release?.id, 'us')
    assert.equal(choice.agrees, true)
    assert.equal(choice.by, 'release')
  })

  test('then the release track ID', () => {
    const choice = chooseReleaseForFile(recording, '', { ...none, releaseTrackIds: ['t-us'] })
    assert.equal(choice.release?.id, 'us')
    assert.equal(choice.by, 'release track')
  })

  test('then the release group: the release in it whose title matches the album', () => {
    const choice = chooseReleaseForFile(recording, '1967-1970', { ...none, releaseGroupIds: ['blue'] })
    assert.equal(choice.release?.id, 'comp')
    assert.equal(choice.by, 'release group')
  })

  test('a release group with several releases and no title match picks none, but agrees', () => {
    const choice = chooseReleaseForFile(recording, 'The White Album', { ...none, releaseGroupIds: ['white'] })
    assert.equal(choice.release, undefined)
    assert.equal(choice.agrees, true)
  })

  test('without matching IDs it falls back to the album title', () => {
    const choice = chooseReleaseForFile(recording, '1967–1970', { ...none, releaseIds: ['not-here'] })
    assert.equal(choice.release?.id, 'comp')
    assert.equal(choice.by, 'album')
  })
})

describe('identifierMismatch', () => {
  const none = { recordingIds: [], releaseIds: [], releaseTrackIds: [], releaseGroupIds: [] }

  test('none when the file has no IDs or they agree', () => {
    assert.deepEqual(identifierMismatch(none, recording, recording.releases[0]), [])
    assert.deepEqual(identifierMismatch({ ...none, recordingIds: ['rec-a'], releaseIds: ['uk'] }, recording, recording.releases[0]), [])
  })

  test('a recording ID under Picard\'s MUSICBRAINZ_TRACKID that differs is a mismatch', () => {
    const m = identifierMismatch(fileIdentifiers({ MUSICBRAINZ_TRACKID: 'rec-z' }), recording, undefined)
    assert.deepEqual(m, [{ key: 'musicbrainz_recordingid', file: 'rec-z', match: 'rec-a' }])
  })

  test('the recording differs', () => {
    const m = identifierMismatch({ ...none, recordingIds: ['rec-z'] }, recording, undefined)
    assert.deepEqual(m, [{ key: 'musicbrainz_recordingid', file: 'rec-z', match: 'rec-a' }])
  })

  test('the file\'s release is not the chosen one, or none was chosen', () => {
    assert.deepEqual(identifierMismatch({ ...none, releaseIds: ['other'] }, recording, recording.releases[0]),
      [{ key: 'musicbrainz_releaseid', file: 'other', match: 'uk' }])
    assert.deepEqual(identifierMismatch({ ...none, releaseIds: ['other'] }, recording, undefined),
      [{ key: 'musicbrainz_releaseid', file: 'other', match: '' }])
  })

  test('only the release group, when the file has no release ID', () => {
    assert.deepEqual(identifierMismatch({ ...none, releaseGroupIds: ['white'] }, recording, undefined), [])
    assert.deepEqual(identifierMismatch({ ...none, releaseGroupIds: ['red'] }, recording, recording.releases[2]),
      [{ key: 'musicbrainz_releasegroupid', file: 'red', match: 'blue' }])
  })

  test('sends the file to review with the reason', () => {
    const idMismatch = identifierMismatch({ ...none, releaseIds: ['other'] }, recording, recording.releases[0])
    const reason = reviewReason({ bestMatch: recording, confidence: 0.97, isDuplicate: false, duplicatePath: null, idMismatch }, 0.85)
    assert.match(reason!, /musicbrainz_releaseid/)
    assert.match(reason!, /other/)
  })
})

describe('releaseFromTracklist', () => {
  test('builds the release for a recording found on the file\'s release', async () => {
    responses = { '/ws/2/release/': {
      id: 'deluxe', title: 'The Beatles (Deluxe)', date: '2018-11-09', 'release-group': { id: 'white' },
      'artist-credit': [{ name: 'The Beatles', artist: { id: 'beatles', name: 'The Beatles' } }],
      media: [
        { position: 1, tracks: [{ id: 't1', number: '1', position: 1, title: 'Back in the U.S.S.R.', recording: { id: 'rec-a' } }, { id: 't2', number: '2', position: 2, title: 'Dear Prudence', recording: { id: 'rec-p' } }] },
        { position: 2, tracks: [{ id: 't3', number: '1', position: 1, title: 'Birthday', recording: { id: 'rec-bd' } }] },
      ],
    } }
    const tracklist = await fetchReleaseTracklist('deluxe')
    const rel = releaseFromTracklist(tracklist, 'rec-a')
    assert.equal(rel?.id, 'deluxe')
    assert.equal(rel?.releaseGroupId, 'white')
    assert.equal(rel?.releaseTrackId, 't1')
    assert.equal(rel?.trackNumber, '1')
    assert.equal(rel?.trackCount, 2)
    assert.equal(rel?.discCount, 2)
    assert.equal(rel?.totalTracks, 3)
    assert.equal(rel?.albumArtist, 'The Beatles')
    assert.equal(releaseFromTracklist(tracklist, 'rec-zzz'), undefined)
  })
})

// Mappers against real MusicBrainz responses, recorded and trimmed (fixtures/).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mapRecording, mapReleaseDetail, mapReleaseSearch, formatArtistCredit } from '../mappers.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

describe('mapRecording (recording/0f7ab4e7…, Redemption Song)', () => {
  const rec = mapRecording(fixture('recording.json'))

  test('maps the recording', () => {
    assert.equal(rec.id, '0f7ab4e7-624c-4c42-888e-39adf1b5a2f5')
    assert.equal(rec.title, 'Redemption Song')
    assert.equal(rec.durationMs, 206773)
    assert.deepEqual(rec.genres, ['country', 'acoustic rock', 'alternative country'])
  })

  test('joins the artist credit with its join phrases', () => {
    assert.equal(rec.artist, 'Johnny Cash feat. Joe Strummer')
    assert.equal(rec.artistId, 'd43d12a1-2dc9-4257-a2fd-0a3bb1081b86')
  })

  test('takes the disc number from the medium position, not its place in the list', () => {
    // A recording lookup lists only the medium the recording is on: disc 3 of Unearthed
    const unearthed = rec.releases.find(r => r.id === '4321855e-8e8e-4786-8506-28e6d69633b9')!
    assert.equal(unearthed.discNumber, '3')
    assert.equal(unearthed.trackNumber, '3')
    assert.equal(unearthed.trackCount, 15)
    assert.equal(unearthed.releaseTrackId, '741fd2b4-3662-39ae-a7e6-74e4d40ef010')
    const vinyl = rec.releases.find(r => r.id === '97e5acc5-de1a-4d92-821b-9e7b432ac876')!
    assert.equal(vinyl.discNumber, '2')
    assert.equal(vinyl.trackNumber, 'D2')
    assert.equal(vinyl.format, '12" Vinyl')
  })

  test('maps each release', () => {
    const cd = rec.releases.find(r => r.id === '7eaa369b-53a8-4043-ad69-ff75c87bd1dc')!
    assert.deepEqual(cd, {
      id: '7eaa369b-53a8-4043-ad69-ff75c87bd1dc',
      title: 'Joe Strummer 001',
      date: '2018-09-28',
      status: 'Official',
      trackNumber: '17',
      trackCount: 20,
      discNumber: '1',
      discCount: 1,
      totalTracks: 20,
      labelName: null,
      labelCatalogNo: null,
      country: 'GB',
      format: 'CD',
      disambiguation: null,
      releaseGroupId: '043d7cc9-52a5-429e-998e-91254cc5e234',
      releaseTrackId: '456e68ba-108c-42d7-9953-10c299e92073',
      albumArtist: 'Joe Strummer',
    })
  })
})

describe('mapReleaseDetail (release/7eaa369b…, Joe Strummer 001 on CD)', () => {
  const rel = mapReleaseDetail(fixture('release.json'))

  test('maps the release', () => {
    assert.equal(rel.id, '7eaa369b-53a8-4043-ad69-ff75c87bd1dc')
    assert.equal(rel.title, 'Joe Strummer 001')
    assert.equal(rel.date, '2018-09-28')
    assert.equal(rel.country, 'GB')
    assert.equal(rel.artist, 'Joe Strummer')
    assert.equal(rel.artistId, 'af4ea2a3-c54d-40b4-8120-a1f0b838ad54')
    assert.equal(rel.releaseGroupId, '043d7cc9-52a5-429e-998e-91254cc5e234')
    assert.equal(rel.labelName, 'Ignition Records')
    assert.equal(rel.labelCatalogNo, 'IGNCD53')
    assert.equal(rel.barcode, '5052946153024')
    assert.equal(rel.discCount, 2)
    assert.equal(rel.totalTracks, 32)
  })

  test('maps tracks with their own artist credits and disc positions', () => {
    assert.deepEqual(rel.tracks.map(t => [t.discNumber, t.number, t.position, t.trackCount, t.artist]), [
      [1, '1', 1, 20, 'The 101ers'],
      [1, '5', 5, 20, 'Joe Strummer & The Latino Rockabilly War'],
      [1, '17', 17, 20, 'Johnny Cash & Joe Strummer'],
      [2, '2', 2, 12, 'Strummer, Simonon & Howard'],
      [2, '12', 12, 12, 'Mick Jones & Joe Strummer'],
    ])
    const redemption = rel.tracks[2]
    assert.equal(redemption.recordingId, '0f7ab4e7-624c-4c42-888e-39adf1b5a2f5')
    assert.equal(redemption.trackId, '456e68ba-108c-42d7-9953-10c299e92073')
    assert.equal(redemption.title, 'Redemption Song')
    assert.equal(redemption.artistId, 'd43d12a1-2dc9-4257-a2fd-0a3bb1081b86')
    assert.equal(redemption.discCount, 2)
  })

  test('uses the requested ID when the response has none', () => {
    assert.equal(mapReleaseDetail({}, 'asked-for').id, 'asked-for')
  })
})

describe('mapReleaseSearch (Joe Strummer 001)', () => {
  const results = mapReleaseSearch(fixture('release-search.json'))

  test('maps each result', () => {
    assert.equal(results.length, 4)
    assert.deepEqual(results[0], {
      id: '7eaa369b-53a8-4043-ad69-ff75c87bd1dc',
      title: 'Joe Strummer 001',
      artist: 'Joe Strummer',
      date: '2018-09-28',
      country: 'GB',
      status: 'Official',
      format: 'CD',
      totalTracks: 32,
      score: 100,
      disambiguation: null,
      releaseGroupId: '043d7cc9-52a5-429e-998e-91254cc5e234',
    })
  })

  test('joins distinct formats and adds up the tracks of every medium', () => {
    const boxSet = results.find(r => r.id === '97e5acc5-de1a-4d92-821b-9e7b432ac876')!
    assert.equal(boxSet.format, '12" Vinyl+7" Vinyl+Cassette')
    assert.equal(boxSet.totalTracks, 35)
    assert.equal(boxSet.status, '')
  })

  test('no releases: no results', () => {
    assert.deepEqual(mapReleaseSearch({}), [])
  })
})

test('formatArtistCredit handles the older string join form', () => {
  assert.equal(formatArtistCredit([{ artist: { name: 'Lennon' } }, ' & ', { artist: { name: 'McCartney' } }]), 'Lennon & McCartney')
  assert.equal(formatArtistCredit(undefined), '')
})

test('search results use the credited artist name, not the canonical one', () => {
  const [release] = mapReleaseSearch({ releases: [{
    id: 'release', title: 'Album', score: 100,
    'artist-credit': [
      { name: 'Artist Alias', joinphrase: ' & ', artist: { name: 'Canonical Artist' } },
      { artist: { name: 'Guest' } },
    ],
  }] })
  assert.equal(release.artist, 'Artist Alias & Guest')
})

test('release tracks take the disc number from the medium position', () => {
  const rel = mapReleaseDetail({ media: [
    { position: 1, tracks: [{ id: 't1', number: '1', position: 1, recording: { id: 'r1' } }] },
    { position: 3, tracks: [{ id: 't2', number: '6', position: 6, recording: { id: 'r2' } }] },
  ] })
  assert.deepEqual(rel.tracks.map(t => [t.discNumber, t.position, t.recordingId]), [[1, 1, 'r1'], [3, 6, 'r2']])
})

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { chooseReleaseForFile } from '../process.js'
import type { MBRecording, MBRelease } from '../../musicbrainz/client.js'

function release(id: string, title: string): MBRelease {
  return {
    id, title, date: '2005', status: 'Official', trackNumber: '1', trackCount: 20, discNumber: '1',
    discCount: 1, totalTracks: 20, labelName: null, labelCatalogNo: null, country: null, format: null,
    disambiguation: null, releaseGroupId: `rg-${id}`, releaseTrackId: `t-${id}`, albumArtist: 'The 101ers',
  }
}

const recording: MBRecording = {
  id: 'rec', title: 'Surf City', artist: 'The 101ers', artistId: 'a', durationMs: null, genres: [],
  releases: [release('us', 'Elgin Avenue Breakdown Revisited'), release('uk', 'Elgin Avenue Breakdown (Revisited)')],
}

describe('process — chooseReleaseForFile', () => {
  test('picks the release whose title matches the file album, ignoring punctuation and case', () => {
    const choice = chooseReleaseForFile(recording, 'elgin avenue breakdown – revisited')
    assert.equal(choice.agrees, true)
    assert.equal(choice.release?.id, 'us')
  })

  test('disagrees when the file is tagged with an album the recording is not on', () => {
    const choice = chooseReleaseForFile(recording, 'Joe Strummer 003: The 101’ers Years')
    assert.equal(choice.agrees, false)
    assert.equal(choice.release, undefined)
  })

  test('an untagged file gets no release when the recording is on several (MusicBrainz order is arbitrary, often a compilation)', () => {
    const choice = chooseReleaseForFile(recording, '')
    assert.equal(choice.agrees, true)
    assert.equal(choice.release, undefined)
  })

  test('an untagged file gets the release when the recording is on only one', () => {
    const choice = chooseReleaseForFile({ ...recording, releases: [recording.releases[1]] }, '')
    assert.equal(choice.release?.id, 'uk')
  })
})

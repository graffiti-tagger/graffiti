import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { matchFilesToTracks, parseTagNumber, type MatchableTrack } from '../trackMatch.js'

function track(discNumber: number, position: number, title: string, recordingId = `rec-${discNumber}-${position}`): MatchableTrack {
  return { discNumber, position, number: String(position), title, recordingId }
}

// Three discs; the same songs appear on several discs, as on many compilations.
const release: MatchableTrack[] = [
  track(1, 1, 'Letsagetabitarockin’'),
  track(1, 2, 'Silent Telephone'),
  track(1, 3, 'Keys To Your Heart'),
  track(2, 1, 'Motor Boys Motor'),
  track(2, 2, 'Keys To Your Heart'),
  track(2, 3, 'Sha-La-La-La-Lee'),
  track(3, 1, 'Back In The U.S.S.R.'),
  track(3, 2, 'Motor Boys Motor'),
]

describe('trackMatch — parseTagNumber', () => {
  test('reads the leading number', () => {
    assert.equal(parseTagNumber('3'), 3)
    assert.equal(parseTagNumber('03'), 3)
    assert.equal(parseTagNumber('3/11'), 3)
    assert.equal(parseTagNumber('A1'), null)
    assert.equal(parseTagNumber(''), null)
    assert.equal(parseTagNumber(undefined), null)
  })
})

describe('trackMatch — matchFilesToTracks', () => {
  test('matches by disc and track number regardless of file order', () => {
    const files = [
      { path: 'motor-3', tracknumber: '2', discnumber: '3', title: 'Motor Boys Motor' },
      { path: 'shala', tracknumber: '3', discnumber: '2', title: 'Sha-La-La-La-Lee' },
      { path: 'ussr', tracknumber: '1', discnumber: '3', title: 'Back In The U.S.S.R.' },
      { path: 'phone', tracknumber: '2', discnumber: '1', title: 'Silent Telephone' },
    ]
    assert.deepEqual(matchFilesToTracks(files, release), { 'motor-3': 7, shala: 5, ussr: 6, phone: 1 })
  })

  test('accepts "n/total" track and disc numbers', () => {
    const files = [{ path: 'keys-2', tracknumber: '2/3', discnumber: '2/3', title: 'Keys To Your Heart' }]
    assert.deepEqual(matchFilesToTracks(files, release), { 'keys-2': 4 })
  })

  test('prefers a fingerprinted recording on the release over the file numbers', () => {
    const files = [{ path: 'a', tracknumber: '1', discnumber: '1', recordingId: 'rec-2-1' }]
    assert.deepEqual(matchFilesToTracks(files, release), { a: 3 })
  })

  test('ignores a fingerprinted recording that is not on the release', () => {
    const files = [{ path: 'a', tracknumber: '2', discnumber: '1', recordingId: 'old-recording' }]
    assert.deepEqual(matchFilesToTracks(files, release), { a: 1 })
  })

  test('falls back to a unique title when numbers are missing', () => {
    const files = [{ path: 'ussr', title: 'back in the u.s.s.r' }]
    assert.deepEqual(matchFilesToTracks(files, release), { ussr: 6 })
  })

  test('leaves a file unmatched when its title is ambiguous and it has no numbers', () => {
    const files = [{ path: 'keys', title: 'Keys To Your Heart' }]
    assert.deepEqual(matchFilesToTracks(files, release), { keys: null })
  })

  test('on a multi-disc release, a track number without a disc needs the title to agree', () => {
    const files = [
      { path: 'ok', tracknumber: '3', title: 'Sha-La-La-La-Lee' },
      { path: 'unsure', tracknumber: '1', title: 'Something Else' },
    ]
    assert.deepEqual(matchFilesToTracks(files, release), { ok: 5, unsure: null })
  })

  test('ignores the disc number on a single-disc release', () => {
    const single = [track(1, 1, 'One'), track(1, 2, 'Two')]
    assert.deepEqual(matchFilesToTracks([{ path: 'two', tracknumber: '2', discnumber: '2' }], single), { two: 1 })
  })

  test('never assigns one track to two files', () => {
    const files = [
      { path: 'first', tracknumber: '2', discnumber: '1' },
      { path: 'second', tracknumber: '2', discnumber: '1' },
    ]
    assert.deepEqual(matchFilesToTracks(files, release), { first: 1, second: null })
  })

  test('leaves files unmatched rather than falling back to list order', () => {
    const files = [{ path: 'x' }, { path: 'y' }]
    assert.deepEqual(matchFilesToTracks(files, release), { x: null, y: null })
  })
})

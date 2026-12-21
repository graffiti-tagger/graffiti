import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { totalDuration, relativePath, albumFormats, plural, tagText, changeSummary, albumIssueText, albumIssueChips } from './format.js'

test('totalDuration adds up m:ss and h:mm:ss lengths', () => {
  assert.equal(totalDuration([{ dur: '3:41' }, { dur: '4:05' }, { dur: '3:28' }]), '11:14')
  assert.equal(totalDuration([{ dur: '59:30' }, { dur: '1:00:40' }]), '2:00:10')
  assert.equal(totalDuration([{ dur: '0:05' }]), '0:05')
})

test('totalDuration skips unknown lengths and is empty when none is known', () => {
  assert.equal(totalDuration([{ dur: '' }, { dur: '3:00' }, {}]), '3:00')
  assert.equal(totalDuration([{ dur: '' }]), '')
  assert.equal(totalDuration([]), '')
})

test('relativePath strips the library folder', () => {
  assert.equal(relativePath('/music/A/B/01.flac', '/music'), 'A/B/01.flac')
  assert.equal(relativePath('/music/A/B/01.flac', '/music/'), 'A/B/01.flac')
  assert.equal(relativePath('/other/01.flac', '/music'), '/other/01.flac')
  assert.equal(relativePath('/musicx/01.flac', '/music'), '/musicx/01.flac')
  assert.equal(relativePath('/music/01.flac', ''), '/music/01.flac')
})

test('albumFormats lists each format once, in order of appearance', () => {
  assert.equal(albumFormats([{ fmt: 'FLAC' }, { fmt: 'MP3' }, { fmt: 'FLAC' }]), 'FLAC, MP3')
  assert.equal(albumFormats([]), '')
})

test('plural', () => {
  assert.equal(plural(1, 'track'), '1 track')
  assert.equal(plural(3, 'track'), '3 tracks')
  assert.equal(plural(0, 'album'), '0 albums')
})

test('tagText shows lists joined and blanks as empty', () => {
  assert.equal(tagText(['Rock', 'Pop']), 'Rock; Pop')
  assert.equal(tagText(null), '')
  assert.equal(tagText(undefined), '')
  assert.equal(tagText(7), '7')
})

test('changeSummary names the changed tags', () => {
  const label = k => ({ genre: 'Genre', date: 'Date' })[k] ?? k
  assert.equal(changeSummary([], label), '')
  assert.equal(changeSummary(['genre'], label), '1 unsaved change · Genre')
  assert.equal(changeSummary(['genre', 'date'], label), '2 unsaved changes · Genre, Date')
  assert.equal(changeSummary(['a', 'b', 'c', 'd'], label), '4 unsaved changes · a, b, c and 1 more')
})

describe('albumIssueText', () => {
  const name = key => ({ genre: 'Genre', cover_art: 'Cover art' })[key] ?? key
  const gain = { key: 'album_gain_differs', kind: 'album_gain_differs', label: 'Album gain differs within album', count: 2 }
  const genre = { key: 'genre', kind: 'missing_tag', count: 1 }
  const art = { key: 'cover_art', kind: 'missing_art', label: 'Front cover', count: 3 }

  test('before the issues load', () => {
    assert.deepEqual(albumIssueText(null, name), { text: 'Album has issues', title: undefined })
  })
  test('no listed issue', () => {
    assert.deepEqual(albumIssueText([], name), { text: 'Below full health', title: undefined })
  })
  test('one missing tag or art', () => {
    assert.equal(albumIssueText([genre], name).text, 'Genre missing')
    assert.equal(albumIssueText([art], name).text, 'Cover art missing')
  })
  test('an album check reads as its label', () => {
    assert.equal(albumIssueText([gain], name).text, 'Album gain differs within album')
  })
  test('several issues are counted and listed in the title', () => {
    assert.deepEqual(albumIssueText([art, gain, genre], name), {
      text: '3 issues',
      title: 'Cover art missing; Album gain differs within album; Genre missing',
    })
  })
})

describe('albumIssueChips', () => {
  const name = key => ({ genre: 'Genre' })[key] ?? key
  const surplus = { key: 'surplus_tracks', kind: 'surplus_tracks', label: 'Surplus tracks', album: true }
  const genre = { key: 'genre', kind: 'missing_tag' }
  const missing = { key: 'missing_tracks', kind: 'missing_tracks', label: 'Missing tracks', severity: 'info', album: true }

  test('one chip per issue that counts, then the ignored ones, muted', () => {
    const chips = albumIssueChips([genre, surplus, { ...surplus, ignored: true }, { ...missing, ignored: true }], name)
    assert.deepEqual(chips.map(c => [c.name, c.ignored]), [['Genre missing', false], ['Surplus tracks', false], ['Surplus tracks', true], ['Missing tracks', true]])
  })
  test('information hits come after the scored issues, marked so, and can be ignored too', () => {
    const chips = albumIssueChips([missing, surplus], name)
    assert.deepEqual(chips.map(c => [c.name, c.info]), [['Surplus tracks', false], ['Missing tracks', true]])
  })
  test('nothing before the issues load', () => {
    assert.deepEqual(albumIssueChips(null, name), [])
  })
})

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  formatCount, compactBytes, compactHours, formatShares, sharePercent,
  artistLink, genreLink, decadeLink, healthIssueLink, albumHealth,
} from './dashboard.js'
import { filtersFromSearch } from './grid/filters.js'

test('counts get thousands separators', () => {
  assert.equal(formatCount(6830), '6,830')
  assert.equal(formatCount(12), '12')
})

test('sizes are short enough not to wrap on a phone', () => {
  assert.equal(compactBytes(164.14e9), '164 GB')
  assert.equal(compactBytes(5.87e9), '5.9 GB')
  assert.equal(compactBytes(12.4e9), '12 GB')
  assert.equal(compactBytes(1.25e12), '1.3 TB')
  assert.equal(compactBytes(640e6), '640 MB')
  assert.equal(compactBytes(0), '—')
})

test('runtimes in whole hours, minutes under an hour', () => {
  assert.equal(compactHours(348 * 3600 + 53 * 60), '349 h')
  assert.equal(compactHours(42 * 60), '42 min')
  assert.equal(compactHours(0), '0 min')
})

test('whole percents; a sliver shows as <1%, not 0%', () => {
  assert.equal(sharePercent(536, 8005), '7%')
  assert.equal(sharePercent(1, 1000), '<1%')
  assert.equal(sharePercent(0, 1000), '0%')
  assert.equal(sharePercent(5, 0), '0%')
})

test('format shares by size or by tracks, in the order given', () => {
  const formats = [{ fmt: 'FLAC', count: 6830, secs: 1, bytes: 164e9 }, { fmt: 'MP3', count: 1175, secs: 1, bytes: 6e9 }]
  assert.deepEqual(formatShares(formats, 'bytes').map(s => [s.fmt, Math.round(s.share * 100)]), [['FLAC', 96], ['MP3', 4]])
  assert.deepEqual(formatShares(formats, 'count').map(s => [s.fmt, Math.round(s.share * 100)]), [['FLAC', 85], ['MP3', 15]])
  assert.deepEqual(formatShares([{ fmt: 'FLAC', count: 0, secs: 0, bytes: 0 }], 'bytes').map(s => s.share), [0])
})

test('links: an artist opens in Library, a genre and a decade open the Grid filtered', () => {
  assert.equal(artistLink('Joe Strummer;The Mescaleros'), '/tree?artist=Joe+Strummer')
  assert.equal(artistLink('AC/DC & Co'), '/tree?artist=AC%2FDC+%26+Co')
  assert.deepEqual(filtersFromSearch(genreLink('Punk Rock').split('?')[1]), [{ key: 'genre', op: 'is', value: 'Punk Rock' }])
  assert.ok(genreLink('Punk').startsWith('/grid?'))
  // Dates start with the year, so a decade is the dates starting with its first three digits
  assert.deepEqual(filtersFromSearch(decadeLink(1990).split('?')[1]), [{ key: 'date', op: 'startsWith', value: '199' }])
  assert.equal(healthIssueLink('cover_art'), '/health?issue=cover_art')
  assert.equal(healthIssueLink('name:tenc'), '/health?issue=name%3Atenc')
})

test('album health: healthy and with issues, and the healthy share rounded down', () => {
  assert.deepEqual(albumHealth({ albums: 524, albumsWithIssues: 15 }), { total: 524, healthy: 509, withIssues: 15, percent: 97 })
  // One album with issues in 1000 is not 100%
  assert.equal(albumHealth({ albums: 1000, albumsWithIssues: 1 }).percent, 99)
  assert.equal(albumHealth({ albums: 0, albumsWithIssues: 0 }).percent, null)
})

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { matchesExpr, applyTrackQuery } from '../trackQuery.js'

describe('matchesExpr', () => {
  test('empty expression matches anything', () => {
    assert.equal(matchesExpr('anything', ''), true)
    assert.equal(matchesExpr('', '   '), true)
  })

  test('default is case-insensitive substring', () => {
    assert.equal(matchesExpr('Bad Brains', 'brain'), true)
    assert.equal(matchesExpr('Bad Brains', 'BRAINS'), true)
    assert.equal(matchesExpr('Bad Brains', 'zzz'), false)
  })

  test('negation !term excludes substring', () => {
    assert.equal(matchesExpr('Rock', '!rock'), false)
    assert.equal(matchesExpr('Jazz', '!rock'), true)
  })

  test('exact =term', () => {
    assert.equal(matchesExpr('Rock', '=Rock'), true)
    assert.equal(matchesExpr('Rock & Roll', '=Rock'), false)
  })

  test('prefix term*', () => {
    assert.equal(matchesExpr('Hardcore', 'hard*'), true)
    assert.equal(matchesExpr('Hardcore', 'core*'), false)
  })

  test('numeric comparisons', () => {
    assert.equal(matchesExpr('3/11', '>2'), true)
    assert.equal(matchesExpr('3/11', '>=3'), true)
    assert.equal(matchesExpr('3/11', '<3'), false)
    assert.equal(matchesExpr('-7.23 dB', '<-7'), true)
    assert.equal(matchesExpr('90', '<100'), true)
  })

  test('multi-value OR', () => {
    assert.equal(matchesExpr('Rock', 'jazz, rock, funk'), true)
    assert.equal(matchesExpr('Blues', 'jazz, rock, funk'), false)
  })
})

describe('applyTrackQuery', () => {
  const rows = [
    { id: 1, albumartist: 'A', album: 'X', tracknumber: '1', genre: 'Rock', health: 100, dur: '3:00' },
    { id: 2, albumartist: 'A', album: 'X', tracknumber: '2', genre: 'Jazz', health: 50, dur: '2:00' },
    { id: 3, albumartist: 'B', album: 'Y', tracknumber: '1', genre: '', health: null, dur: '' },
  ]

  test('no query returns all rows and total', () => {
    const r = applyTrackQuery(rows, {})
    assert.equal(r.total, 3)
    assert.equal(r.rows.length, 3)
  })

  test('substring filter across full set', () => {
    const r = applyTrackQuery(rows, { filters: { albumartist: 'a' } })
    assert.equal(r.total, 2)
  })

  test('emptyOnly filters blanks', () => {
    const r = applyTrackQuery(rows, { emptyOnly: ['genre'] })
    assert.equal(r.total, 1)
    assert.equal(r.rows[0].id, 3)
  })

  test('numeric sort ascending and descending', () => {
    const asc = applyTrackQuery(rows, { sortKey: 'health', sortDir: 'asc' })
    // null health sorts as empty string; localeCompare puts '' first
    assert.deepEqual(asc.rows.map(r => r.id), [3, 2, 1])
    const desc = applyTrackQuery(rows, { sortKey: 'health', sortDir: 'desc' })
    assert.deepEqual(desc.rows.map(r => r.id), [1, 2, 3])
  })

  test('duration sort compares m:ss numerically', () => {
    const rows = [
      { id: 1, dur: '10:00' },
      { id: 2, dur: '3:00' },
      { id: 3, dur: '2:59' },
    ]
    const asc = applyTrackQuery(rows, { sortKey: 'dur', sortDir: 'asc' })
    assert.deepEqual(asc.rows.map(r => r.id), [3, 2, 1])
    const desc = applyTrackQuery(rows, { sortKey: 'dur', sortDir: 'desc' })
    assert.deepEqual(desc.rows.map(r => r.id), [1, 2, 3])
  })

  test('pagination slices filtered set and total reflects filter', () => {
    const r = applyTrackQuery(rows, { filters: { genre: 'rock' }, limit: 1, offset: 0 })
    assert.equal(r.total, 1)
    assert.equal(r.rows.length, 1)
  })
})

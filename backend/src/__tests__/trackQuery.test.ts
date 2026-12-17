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

  test('search text is matched literally, never split or parsed', () => {
    assert.equal(matchesExpr('Crosby, Stills, Nash & Young', 'Crosby, Stills'), true)
    assert.equal(matchesExpr('Neil Young', 'Crosby, Stills, Nash & Young'), false)
    assert.equal(matchesExpr('!!!', '!!!'), true)
    assert.equal(matchesExpr('Rock', '!rock'), false)
    assert.equal(matchesExpr('Rock & Roll', '=Rock'), false)
    assert.equal(matchesExpr('Hardcore', 'hard*'), false)
    assert.equal(matchesExpr('3/11', '>2'), false)
    assert.equal(matchesExpr('a > b', '> b'), true)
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

  test('exact filters match the whole value, case-sensitively', () => {
    const rows = [
      { id: 1, album: 'Elgin Avenue Breakdown' },
      { id: 2, album: 'Elgin Avenue Breakdown Revisited' },
      { id: 3, album: 'elgin avenue breakdown' },
    ]
    const r = applyTrackQuery(rows, { exact: { album: 'Elgin Avenue Breakdown' } })
    assert.deepEqual(r.rows.map(x => x.id), [1])
  })

  test('equal sort values keep a stable id order, so consecutive pages do not overlap', () => {
    const rows = [5, 3, 9, 1, 7].map(id => ({ id, album: 'Same' }))
    const page1 = applyTrackQuery(rows, { sortKey: 'album', limit: 2, offset: 0 }).rows.map(x => x.id)
    const page2 = applyTrackQuery(rows, { sortKey: 'album', limit: 2, offset: 2 }).rows.map(x => x.id)
    const page3 = applyTrackQuery(rows, { sortKey: 'album', limit: 2, offset: 4 }).rows.map(x => x.id)
    assert.deepEqual([...page1, ...page2, ...page3], [1, 3, 5, 7, 9])
  })
})

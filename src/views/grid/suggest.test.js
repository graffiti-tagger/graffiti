import { test } from 'node:test'
import assert from 'node:assert/strict'
import { editDistance, closestValues } from './suggest.js'

test('edit distance counts single-character changes, ignoring case', () => {
  assert.equal(editDistance('Dov Arkady', 'Dov Arkdy'), 1)
  assert.equal(editDistance('abc', 'ABC'), 0)
  assert.equal(editDistance('', 'abc'), 3)
})

test('the values nearest the cell come first, then the most used', () => {
  const values = [
    { value: 'Orbit Satellites', count: 80 },
    { value: 'Orbit Arkay', count: 1 },
    { value: 'Orbit Arkady', count: 9 },
    { value: 'Orbit Paper', count: 38 },
  ]
  assert.deepEqual(closestValues(values, 'Orbit Arkady', 3).map(v => v.value), ['Orbit Arkady', 'Orbit Arkay', 'Orbit Paper'])
})

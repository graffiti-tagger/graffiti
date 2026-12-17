import { test } from 'node:test'
import assert from 'node:assert/strict'
import { genreOptions } from './genreOptions.js'

const LIST = ['Blues', 'Punk', 'Rock']

test('a genre missing from the list is still an option, so the dropdown can show it and keep it', () => {
  for (const current of ['Hardcore Punk', 'Rock; Pop', 'punk']) {
    const options = genreOptions(current, LIST)
    assert.ok(options.includes(current), `${current} must be selectable`)
    assert.equal(options[0], current, 'listed first, ahead of the standard genres')
    assert.deepEqual(options.slice(1), LIST)
  }
})

test('a listed or empty genre leaves the list unchanged', () => {
  assert.deepEqual(genreOptions('Punk', LIST), LIST)
  assert.deepEqual(genreOptions('', LIST), LIST)
  assert.deepEqual(genreOptions(undefined, LIST), LIST)
})

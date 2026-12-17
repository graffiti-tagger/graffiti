import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { previewPath } from './pathPreview.js'

const values = { '%albumartist%': 'Bad Brains', '%album%': 'Rock for Light', '%date%': '1983', '%tracknumber%': '03', '%title%': 'Attitude', '%extension%': 'flac' }
const T = '%albumartist%/%album% (%date%)/[%disc%-]%tracknumber% - %title%.%extension%'

test('the preview applies optional parts the way promote does', () => {
  assert.equal(previewPath(T, values), 'Bad Brains/Rock for Light (1983)/03 - Attitude.flac')
  assert.equal(previewPath(T, { ...values, '%disc%': '2' }), 'Bad Brains/Rock for Light (1983)/2-03 - Attitude.flac')
  assert.equal(previewPath('%album%/[Disc %disc%/]%title%', { ...values, '%disc%': '2' }), 'Rock for Light/Disc 2/Attitude')
  assert.equal(previewPath('\\[%date%\\] %album%', values), '[1983] Rock for Light')
  assert.equal(previewPath('%disc%%tracknumber%', values), '03')
})

test('a placeholder without an example value shows its name', () => {
  assert.equal(previewPath('%album%/%mood%', values), 'Rock for Light/mood')
})

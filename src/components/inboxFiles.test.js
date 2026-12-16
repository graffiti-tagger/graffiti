import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { filesUnder } from './inboxFiles.js'

const tree = [
  { type: 'dir', path: '/inbox/Album', children: [
    { type: 'file', path: '/inbox/Album/01.flac' },
    { type: 'dir', path: '/inbox/Album/CD2', children: [{ type: 'file', path: '/inbox/Album/CD2/01.flac' }] },
  ] },
  { type: 'file', path: '/inbox/loose.mp3' },
]

test('collects every file below a folder', () => {
  assert.deepEqual(filesUnder(tree, '/inbox/Album', '/inbox'), ['/inbox/Album/01.flac', '/inbox/Album/CD2/01.flac'])
  assert.equal(filesUnder(tree, '/inbox', '/inbox').length, 3)
})

test('"Add all" works when the inbox path is set with a trailing slash', () => {
  // The settings value is used verbatim for the dialog's current folder and its
  // breadcrumbs ("/inbox/" and "/inbox//Album"), while the inbox tree's
  // paths are normalised ("/inbox/Album")
  assert.equal(filesUnder(tree, '/inbox/', '/inbox/').length, 3)
  assert.equal(filesUnder(tree, '/inbox//Album', '/inbox/').length, 2)
  assert.equal(filesUnder(tree, '/inbox/Album/', '/inbox').length, 2)
})

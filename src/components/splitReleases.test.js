import { test } from 'node:test'
import assert from 'node:assert/strict'
import { confirmText, previewSplit, runSplit, shortPath, splitMoves, splitResultText } from './splitReleases.js'

const folders = [{
  folder: '/l/MG/Watching',
  releases: [
    { name: 'the 2007 3-track release', folder: '/l/MG/W (2007)', moves: [{ from: '/l/MG/Watching/01.flac', to: '/l/MG/W (2007)/01.flac' }], stays: [] },
    { name: 'the 2003 5-track release', folder: '/l/MG/W (2003)', added: '2003', moves: [{ from: '/l/MG/Watching/02.flac', to: '/l/MG/W (2003)/02.flac' }], stays: [] },
  ],
  conflicts: [], noRelease: [], folderFiles: [{ from: '/l/MG/Watching/cover.jpg', to: '/l/MG/W (2007)/cover.jpg', copy: false }],
}]

test('every move of the preview is sent back, as previewed, with the confirmation', async () => {
  assert.deepEqual(splitMoves(folders).map(m => m.from), ['/l/MG/Watching/01.flac', '/l/MG/Watching/02.flac'])
  const calls = []
  const send = (url, method, body) => { calls.push([url, method, body]); return Promise.resolve({ folders }) }
  await previewSplit(send, ['/l/MG/Watching/01.flac'], 'copy')
  await runSplit(send, ['/l/MG/Watching/01.flac'], folders, 'copy')
  assert.deepEqual(calls, [
    ['/api/library/split-releases/preview', 'POST', { paths: ['/l/MG/Watching/01.flac'], folderFiles: 'copy' }],
    ['/api/library/split-releases', 'POST', { paths: ['/l/MG/Watching/01.flac'], moves: splitMoves(folders), folderFiles: 'copy', folderFileMoves: folders[0].folderFiles, confirmed: true }],
  ])
})

test('paths are shown from the folder that holds the mix', () => {
  assert.equal(shortPath('/l/MG/W (2003)/02.flac', '/l/MG/Watching'), 'W (2003)/02.flac')
  assert.equal(shortPath('/other/x.flac', '/l/MG/Watching'), '/other/x.flac')
})

test('the confirmation and the result say how many files and folders', () => {
  assert.equal(confirmText(folders), 'Move 2 audio files into 2 folders, and 1 other file?')
  assert.equal(splitResultText({ moved: [1, 2], errors: [], folderFiles: { done: [1], left: [] } }), 'Moved 2 audio files and 1 other file')
  assert.equal(splitResultText({ moved: [1], errors: [{ path: '/a', error: 'Taken' }], folderFiles: { done: [], left: [{ path: '/c', reason: 'x' }] } }),
    'Moved 1 audio file; 1 not moved: Taken; 1 other file left where it was')
})

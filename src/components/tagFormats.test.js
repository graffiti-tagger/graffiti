import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  DEFAULT_TAG_FORMATS, TAG_FORMAT_SETTINGS, withTagFormat, tagFormatValue, previewTagFormats, convertTagFormats,
  fileSteps, conflicts, resultSummary, confirmText,
} from './tagFormats.js'

test('the settings read and change one value, keeping the rest', () => {
  const prefs = withTagFormat(undefined, 'mp3.id3v2', 3)
  assert.equal(prefs.mp3.id3v2, 3)
  assert.equal(prefs.mp3.id3v1, 'remove')
  assert.equal(prefs.flac.other, 'remove')
  assert.equal(tagFormatValue(prefs, 'mp3.id3v2'), 3)
  assert.equal(tagFormatValue({}, 'flac.other'), DEFAULT_TAG_FORMATS.flac.other)
  assert.equal(withTagFormat(prefs, 'conflict', 'other').conflict, 'other')
  // Every setting has its options, the default among them
  for (const s of TAG_FORMAT_SETTINGS) {
    assert.ok(s.options.some(o => o.value === tagFormatValue(DEFAULT_TAG_FORMATS, s.path)), s.path)
  }
})

test('the preview and the run send the paths and the conflict choice', async () => {
  const calls = []
  const sendJSON = async (url, method, body) => { calls.push({ url, method, body }); return { prefs: DEFAULT_TAG_FORMATS, files: [] } }
  await previewTagFormats(sendJSON, ['/m/a.flac'], 'other')
  assert.deepEqual(calls[0], { url: '/api/library/tag-formats/preview', method: 'POST', body: { paths: ['/m/a.flac'], conflict: 'other' } })
  const runs = []
  await convertTagFormats(async (url, body, opts) => { runs.push({ url, body, opts }); return { converted: [], unchanged: 0, failed: [] } }, ['/m/a.flac'], 'preferred', { tag: 't' })
  assert.deepEqual(runs[0].body, { paths: ['/m/a.flac'], conflict: 'preferred', confirmed: true })
  assert.equal(runs[0].url, '/api/library/tag-formats')
})

const FLAC = {
  path: '/m/A/01 White Riot.flac', container: 'flac',
  reasons: ['ID3v2.3 tag before the FLAC data', 'ID3v1 tag after the FLAC data'],
  remove: ['ID3v2.3', 'ID3v1'],
  fields: [
    { key: 'title', value: ['White Riot'], from: 'ID3v2.3', current: ['White Riot'], action: 'keep' },
    { key: 'artist', value: ['The Clash'], from: 'ID3v2.3', action: 'add' },
    { key: 'date', value: ['1977'], from: 'ID3v2.3', current: ['1977-04-08'], action: 'keep' },
  ],
  pictures: [{ pictureType: 3, mimeType: 'image/jpeg', bytes: 2048, from: 'ID3v2.3', action: 'add' }],
  id3v1Losses: [], notMoved: ['PRIV'],
}

test('a file plan reads as steps', () => {
  assert.deepEqual(fileSteps(FLAC), [
    'Remove ID3v2.3, ID3v1',
    'Add artist (The Clash)',
    'Add front cover (2 KB)',
    'Not moved, removed with their tag: PRIV',
  ])
  const mp3 = {
    path: '/m/b.mp3', container: 'mp3', reasons: ['ID3v2.4 tag (preferred: ID3v2.3)', 'No ID3v1 tag (preferred: add one)'], remove: [],
    id3v2Version: 3, id3v1: 'add', fields: [], pictures: [], notMoved: [],
    id3v1Losses: [{ key: 'title', value: 'A very long title that goes on and on', stored: 'A very long title that goes on' }],
  }
  assert.deepEqual(fileSteps(mp3), [
    'Write as ID3v2.3',
    'Add an ID3v1 tag',
    'ID3v1 cuts title to "A very long title that goes on"',
  ])
  assert.deepEqual(fileSteps({ ...FLAC, problem: 'Not a FLAC file' }), ['Can\'t convert: Not a FLAC file'])
})

test('conflicts are the fields both formats hold with different values', () => {
  assert.deepEqual(conflicts(FLAC).map(f => f.key), ['date'])
  const other = { ...FLAC, fields: [{ key: 'date', value: ['1977'], from: 'ID3v2.3', current: ['1977-04-08'], action: 'replace' }] }
  assert.deepEqual(conflicts(other).map(f => f.key), ['date'])
})

test('the confirmation and the result say what happens', () => {
  assert.match(confirmText([FLAC, { ...FLAC, path: '/m/x.flac', problem: 'bad' }]), /^Convert the tags of 1 file\?/)
  assert.equal(resultSummary({ converted: ['/a', '/b'], unchanged: 1, failed: [] }), 'Converted 2 files; 1 already matched')
  assert.equal(resultSummary({ converted: ['/a'], unchanged: 0, failed: [{ path: '/m/b.flac', error: 'changed since it was scanned' }] }),
    'Converted 1 file; 1 not converted: b.flac: changed since it was scanned')
})

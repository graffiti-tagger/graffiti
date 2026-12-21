import { test } from 'node:test'
import assert from 'node:assert/strict'
import { INTEGRITY_CHECKS } from '../integrityChecks.js'
import { checkLabel, healthPolicy, issueLabel, trackHealth } from '../health.js'

test('an issue is titled by its problem, not by the name of the check it fails', () => {
  assert.deepEqual(issueLabel({ kind: 'decode', key: 'decode' }), { label: 'Decode errors', severity: 'error' })
  assert.equal(checkLabel('decode'), 'Decode errors')
  for (const c of INTEGRITY_CHECKS) {
    assert.ok(c.issueTitle, c.id)
    // "Decodes cleanly", "Header length matches the audio": names of what passes
    if (!['silent', 'fake_24bit'].includes(c.id)) assert.notEqual(c.issueTitle, c.label, c.id)
  }
})

test('tag formats: a FLAC file with ID3 tags fails the check by default, and passes when ID3 is kept', () => {
  const facts = {
    pictureTypes: [3],
    probes: { structure: { size: 1, mtime: 1, at: 1, tagLayout: { container: 'flac' as const, blocks: [{ kind: 'id3v2' as const, at: 'start' as const, version: 3 }] } } },
  }
  const issues = trackHealth({}, facts, healthPolicy({ tagSettings: {} })).issues
  assert.deepEqual(issues.map(i => [i.key, i.detail, i.severity]), [['tag_formats', 'ID3v2.3 tag before the FLAC data', 'warning']])
  assert.deepEqual(issueLabel(issues[0]).label, 'Tag formats don\'t match your preference')
  assert.deepEqual(trackHealth({}, facts, healthPolicy({ tagSettings: {}, tagFormats: { flac: { other: 'keep' } } })).issues, [])
  // Off in the settings: not checked
  assert.deepEqual(trackHealth({}, facts, healthPolicy({ tagSettings: {}, healthChecks: { integrity: { tag_formats: { enabled: false } } } })).issues, [])
})

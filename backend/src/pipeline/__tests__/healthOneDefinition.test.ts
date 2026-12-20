import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeHealth, healthIssues, scoreOnceTagged, storedTrackHealth, trackHealth, type TagSettings } from '../health.js'
import { toLogicalTags } from '../../tagKeys.js'

// Health used to be worked out in four places with slightly different rules.
// These are copies of the old code, so the new single definition can be
// compared with each of them on a varied library.

/** pipeline/health.ts computeHealth, before. */
function oldComputeHealth(tagsJson: string, hasCoverArt: boolean | null, tagSettings: TagSettings): number {
  const tags = toLogicalTags(JSON.parse(tagsJson || '{}'))
  const mandatory = Object.entries(tagSettings).filter(([, v]) => v === 'mandatory').map(([k]) => k)
  if (mandatory.length === 0) return 100
  let present = 0
  for (const key of mandatory) {
    if (key === 'cover_art') {
      if (hasCoverArt === true) present++
    } else {
      const val = tags[key]
      if (val !== undefined && val !== null && val !== '') present++
    }
  }
  return Math.round((present / mandatory.length) * 100)
}

/** The keys POST /api/library/health-issues counted as missing for one track, before. */
function oldIssueKeys(row: Row, tagSettings: TagSettings): string[] {
  const mandatory = Object.entries(tagSettings).filter(([, v]) => v === 'mandatory').map(([k]) => k)
  const tags: Record<string, unknown> = JSON.parse(row.tags_json || '{}')
  return mandatory.filter(key => {
    if (key === 'cover_art') return row.has_cover_art !== 1
    const val = tags[key] ?? tags[key.toUpperCase()]
    return !val || val === ''
  })
}

/** ProcessPanel's per-file score, before: six fixed tags and cover art, whatever the settings. */
function oldProcessPanelHealth(fileTags: Record<string, unknown>, artPresent: boolean): number {
  const REQUIRED_TAGS = ['title', 'artist', 'album', 'albumartist', 'tracknumber', 'date']
  const missing = REQUIRED_TAGS.filter(k => !String(fileTags[k] ?? '').trim()).length
  return Math.round(((6 - missing) + (artPresent ? 1 : 0)) / 7 * 100)
}

interface Row { name: string; tags_json: string; has_cover_art: number | null }

const full = { title: 'T', artist: 'A', albumartist: 'A', album: 'Al', tracknumber: '1', date: '2001' }
const row = (name: string, tags: Record<string, unknown>, art: number | null = 1): Row =>
  ({ name, tags_json: JSON.stringify(tags), has_cover_art: art })

const library: Row[] = [
  row('complete', full),
  row('complete, no art', full, 0),
  row('complete, art unknown', full, null),
  row('no tags at all', {}, 0),
  row('missing date and title', { ...full, date: undefined, title: '' }),
  row('genre present', { ...full, genre: 'Rock' }),
  row('ReplayGain under its file key', { ...full, replaygain_track_gain: '-7 dB' }),
  row('upper-case keys', { TITLE: 'T', ARTIST: 'A', ALBUMARTIST: 'A', ALBUM: 'Al', TRACKNUMBER: '1', DATE: '2001', GENRE: 'Pop' }),
  row('Picard alias for the recording ID', { ...full, MUSICBRAINZ_TRACKID: 'rec' }),
  row('empty key with a filled upper-case twin', { ...full, genre: '', GENRE: 'Jazz' }),
  row('tag under another name', { ...full, 'name:musicbrainz_recordingid': 'old' }),
  row('whitespace-only title', { ...full, title: '   ' }),
  row('multi-valued artist', { ...full, artist: ['A', 'B'] }),
  row('empty list for genre', { ...full, genre: [] }),
  row('null value', { ...full, date: null }),
]

const defaults: TagSettings = {
  title: 'mandatory', artist: 'mandatory', albumartist: 'mandatory', album: 'mandatory',
  tracknumber: 'mandatory', date: 'mandatory', cover_art: 'mandatory', genre: 'optional',
}
const settings: Record<string, TagSettings> = {
  defaults,
  'genre mandatory': { ...defaults, genre: 'mandatory' },
  'cover art optional': { ...defaults, cover_art: 'optional' },
  'ReplayGain mandatory': { title: 'mandatory', rg_track_gain: 'mandatory' },
  'recording ID mandatory': { musicbrainz_recordingid: 'mandatory', 'name:musicbrainz_recordingid': 'mandatory' },
  'nothing mandatory': { title: 'optional', cover_art: 'ignored' },
}

test('the stored score is exactly what computeHealth gave before, for every track and setting', () => {
  for (const [label, ts] of Object.entries(settings)) {
    for (const r of library) {
      const art = r.has_cover_art === null ? null : r.has_cover_art === 1
      const before = oldComputeHealth(r.tags_json, art, ts)
      assert.equal(computeHealth(r.tags_json, art, ts), before, `${r.name} / ${label}`)
      assert.equal(storedTrackHealth(r, ts).score, before, `${r.name} / ${label} (from the row)`)
      // recompute-health passed has_cover_art === 1, so null as false: the same score
      assert.equal(computeHealth(r.tags_json, r.has_cover_art === 1, ts), before)
    }
  }
})

test('the score is the share of the missing list', () => {
  for (const ts of Object.values(settings)) {
    for (const r of library) {
      const h = storedTrackHealth(r, ts)
      const expected = h.mandatory.length ? Math.round((h.mandatory.length - h.missing.length) / h.mandatory.length * 100) : 100
      assert.equal(h.score, expected)
    }
  }
})

// Where the old health-issues route disagreed with computeHealth. The new
// route follows computeHealth: an issue is listed exactly when the stored
// score counts it.
const ISSUES_DISAGREED = [
  // The route read raw keys: ReplayGain is stored as replaygain_track_gain
  'ReplayGain under its file key / ReplayGain mandatory: rg_track_gain',
  // The route did not resolve aliases (Picard's MUSICBRAINZ_TRACKID is the recording ID)
  'Picard alias for the recording ID / recording ID mandatory: musicbrainz_recordingid',
  // The route took tags.genre ('') over GENRE ('Jazz') with ??
  'empty key with a filled upper-case twin / genre mandatory: genre',
]

test('health-issues now agrees with the stored score; the old route differed only in these cases', () => {
  const disagreed: string[] = []
  for (const [label, ts] of Object.entries(settings)) {
    for (const r of library) {
      const now = storedTrackHealth(r, ts).missing
      const before = oldIssueKeys(r, ts)
      for (const key of new Set([...now, ...before])) {
        if (now.includes(key) !== before.includes(key)) disagreed.push(`${r.name} / ${label}: ${key}`)
      }
    }
  }
  assert.deepEqual(disagreed.sort(), [...ISSUES_DISAGREED].sort())
  // In each of them the old route said "missing" and the score said "present"
  for (const r of library) {
    for (const ts of Object.values(settings)) {
      for (const key of storedTrackHealth(r, ts).missing) assert.ok(oldIssueKeys(r, ts).includes(key))
    }
  }
})

test('healthIssues counts per key over the tracks, most missing first, as the route did', () => {
  const ts = settings['genre mandatory']
  const rows = library.filter(r => ['complete', 'complete, no art', 'no tags at all', 'genre present'].includes(r.name))
  assert.deepEqual(healthIssues(rows, ts), {
    total: 4,
    ignored: [],
    issues: [
      { key: 'genre', kind: 'missing_tag', missing: 3, total: 4 },
      { key: 'cover_art', kind: 'missing_art', missing: 2, total: 4 },
      { key: 'title', kind: 'missing_tag', missing: 1, total: 4 },
      { key: 'artist', kind: 'missing_tag', missing: 1, total: 4 },
      { key: 'albumartist', kind: 'missing_tag', missing: 1, total: 4 },
      { key: 'album', kind: 'missing_tag', missing: 1, total: 4 },
      { key: 'tracknumber', kind: 'missing_tag', missing: 1, total: 4 },
      { key: 'date', kind: 'missing_tag', missing: 1, total: 4 },
    ],
  })
  assert.deepEqual(healthIssues(rows, settings['nothing mandatory']), { issues: [], ignored: [], total: 0 }, 'as before: total 0 when nothing is mandatory')
  assert.deepEqual(healthIssues([], ts), { issues: [], ignored: [], total: 0 })
})

// The Process panel used six fixed tags and cover art. With the default
// settings (those same seven keys mandatory) it agrees except where its
// presence test differed.
const PANEL_DISAGREED_ON_DEFAULTS = [
  // The panel read lower-case keys only (the drivers return lower-case keys,
  // so this is not seen with real files)
  'upper-case keys',
  // The panel trimmed values; computeHealth counts whitespace as present
  'whitespace-only title',
]

test('the Process panel score now follows the settings; with the defaults it differed only here', () => {
  const disagreed: string[] = []
  for (const r of library) {
    const tags = JSON.parse(r.tags_json)
    const now = trackHealth(tags, r.has_cover_art === 1, defaults).score
    if (now !== oldProcessPanelHealth(tags, r.has_cover_art === 1)) disagreed.push(r.name)
  }
  assert.deepEqual(disagreed, PANEL_DISAGREED_ON_DEFAULTS)
  // With other settings it ignored them: genre mandatory made no difference
  const noGenre = JSON.parse(library[0].tags_json)
  assert.equal(oldProcessPanelHealth(noGenre, true), 100)
  assert.equal(trackHealth(noGenre, true, settings['genre mandatory']).score, 88)
})

test('cover art counts only when known to be there; duration is never counted', () => {
  assert.deepEqual(trackHealth(full, null, defaults).missing, ['cover_art'])
  assert.deepEqual(trackHealth(full, false, defaults).missing, ['cover_art'])
  assert.deepEqual(trackHealth(full, true, defaults).missing, [])
  assert.deepEqual(trackHealth(full, false, { ...defaults, cover_art: 'optional' }).missing, [])
  // duration is a column, not a tag: a "duration" policy looks for a tag of that name
  assert.deepEqual(trackHealth({ ...full, duration: '3:00' }, true, { duration: 'mandatory' }).missing, [])
  assert.deepEqual(trackHealth(full, true, { duration: 'mandatory' }).missing, ['duration'])
})

test('after a release is accepted the panel showed every tag as present; that stays, from the same settings', () => {
  // Before: (6 + art) / 7, so 86 without art and 100 with it
  assert.equal(scoreOnceTagged(trackHealth({}, false, defaults)), 86)
  assert.equal(scoreOnceTagged(trackHealth({}, true, defaults)), 100)
  // Now from the settings: four mandatory keys, cover art one of them
  assert.equal(scoreOnceTagged(trackHealth({}, false, { title: 'mandatory', genre: 'mandatory', date: 'mandatory', cover_art: 'mandatory' })), 75)
  assert.equal(scoreOnceTagged(trackHealth({}, false, { title: 'mandatory' })), 100)
})

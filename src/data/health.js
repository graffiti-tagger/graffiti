// Where the Health page and the nav badge get their numbers. Only this file
// knows which endpoints they come from, so moving to a dedicated health
// endpoint is a change here and nowhere else.
//
// getJSON and sendJSON are passed in (the ones from lib/api.js in the app),
// so the tests can answer for the server.

/** Whole percent of checked tracks that pass, rounded down; null when nothing is checked. */
export function healthPercent(complete, checked) {
  return checked > 0 ? Math.floor((complete / checked) * 100) : null
}

/** How many albums have an issue (a track below full health, or a failing album check). */
export async function fetchAlbumsWithIssues(getJSON) {
  return (await getJSON('/api/library/health-summary')).albumsWithIssues ?? 0
}

const albumKey = a => `${a.albumartist ?? ''}\u0000${a.album ?? ''}`

/**
 * The headline and the albums with issues. A track is complete when it
 * passes every check: its health score is 100 and no album check fails on
 * its album. Tracks not scored yet are left out of both counts. Ignored
 * issues count as passing; with showIgnored, the albums with ignored issues
 * are listed too.
 */
export async function fetchHealthSummary(getJSON, { showIgnored = false } = {}) {
  const [counts, albumData] = await Promise.all([
    getJSON('/api/library/health-summary'),
    getJSON(`/api/library/albums?unhealthy=1&paths=1${showIgnored ? '&ignored=1' : ''}`),
  ])
  const tracks = counts.checked ?? 0
  const complete = counts.passing ?? 0
  const albums = (albumData.albums ?? []).map(a => ({
    key: albumKey(a),
    album: a.album,
    albumartist: a.albumartist,
    year: a.date ? String(a.date).slice(0, 4) : '',
    tracks: a.n_tracks,
    score: a.health_score,
    paths: a.paths ?? [],
  }))
  return { tracks, complete, percent: healthPercent(complete, tracks), albumsWithIssues: counts.albumsWithIssues ?? albums.length, albums }
}

/**
 * The issues of a set of tracks: [{ key, missing, total, label? }], most
 * missing first. With showIgnored, then the ignored ones, marked ignored
 * and with the reasons given and when (since, Unix seconds).
 */
export async function fetchAlbumIssues(sendJSON, paths, { showIgnored = false } = {}) {
  const data = await sendJSON('/api/library/health-issues', 'POST', showIgnored ? { paths, ignored: true } : { paths })
  if (!Array.isArray(data?.issues)) throw new Error('Unexpected response from /api/library/health-issues')
  return showIgnored ? [...data.issues, ...(data.ignored ?? []).map(i => ({ ...i, ignored: true }))] : data.issues
}

/**
 * Ignores an issue where it occurs on these tracks (an album check: on their
 * album). reason is optional. always: an album check stays ignored on the
 * album whatever its facts become (files added, moved or retagged).
 */
export function ignoreIssue(sendJSON, paths, key, reason, { always = false } = {}) {
  return sendJSON('/api/library/health-ignores', 'POST', { paths, key, reason: reason?.trim() || null, ...(always ? { always: true } : {}) })
}

// Album checks whose facts change with the files the user chose to keep (a
// box set split into albums): "keep ignoring" starts ticked for these. For
// the others (a new copy, a changed gain) a change is new information.
const KEEP_IGNORING = new Set(['surplus_tracks', 'missing_tracks'])

/** Whether the Ignore form's "keep ignoring when files change" starts ticked for this issue. */
export const keepIgnoringByDefault = issue => !!issue?.album && KEEP_IGNORING.has(issue.key)

/** Un-ignores an issue on these tracks (or their album): it counts again. */
export function unignoreIssue(sendJSON, paths, key) {
  return sendJSON('/api/library/health-ignores/remove', 'POST', { paths, key })
}

/** The issues that count: not the ignored ones. */
export const countedIssues = issues => (issues ?? []).filter(i => !i.ignored)

/**
 * The albums to list: an album whose issues have loaded and are none (its
 * ignore no longer applies, or it was fixed) is left out.
 */
export function albumsWithIssues(albums, issuesByAlbum) {
  return albums.filter(a => {
    const issues = issuesByAlbum.get(a.key)
    return !Array.isArray(issues) || issues.length > 0
  })
}

const IGNORED_STORE = 'gt:health:showIgnored'

/** Whether ignored issues are shown, as last chosen; off by default. */
export const loadShowIgnored = storage => storage.getItem(IGNORED_STORE) === '1'
export const saveShowIgnored = (storage, on) => storage.setItem(IGNORED_STORE, on ? '1' : '0')

/**
 * The integrity hits of a set of tracks, by file: [{ path, key, detail, severity }].
 * Tag and art issues are not in it (they are not about the file's audio).
 */
export async function fetchTrackHits(sendJSON, paths) {
  const data = await sendJSON('/api/library/health-issues', 'POST', { paths })
  return Array.isArray(data?.tracks) ? data.tracks : []
}

/** The URL of a file's spectrogram (a PNG the server draws with ffmpeg). */
export const spectrogramUrl = path => `/api/integrity/spectrogram?path=${encodeURIComponent(path)}`

const NAMES = { cover_art: 'Cover art' }

/**
 * What to call an issue. Issues are rendered by kind: a label from the
 * server wins, then a known name, then the tag's name, then the key made
 * readable, so a new check shows up without a UI change.
 */
export function issueLabel(issue, tagByKey = {}) {
  if (issue.label) return issue.label
  if (NAMES[issue.key]) return NAMES[issue.key]
  if (tagByKey[issue.key]?.label) return tagByKey[issue.key].label
  const text = String(issue.key).replace(/[_:]+/g, m => (m.includes(':') ? ': ' : ' ')).trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Per issue, across albums: tracks and albums hit. Most tracks first, ties by first seen. */
export function issueTotals(issuesByAlbum) {
  const totals = new Map()
  for (const issues of issuesByAlbum.values()) {
    for (const issue of countedIssues(issues)) {
      const t = totals.get(issue.key) ?? { key: issue.key, label: issue.label, tracks: 0, albums: 0 }
      t.tracks += issue.missing
      t.albums += 1
      totals.set(issue.key, t)
    }
  }
  return [...totals.values()].sort((a, b) => b.tracks - a.tracks)
}

/** The albums that have this issue; every album when key is null. */
export function albumsWithIssue(albums, issuesByAlbum, key) {
  if (!key) return albums
  return albums.filter(a => (issuesByAlbum.get(a.key) ?? []).some(i => i.key === key))
}

/** Like Promise.all over items.map(fn), with at most `limit` calls running at once. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * Albums worst first: lowest health score, then most issues, else in the
 * order given. Albums not scored yet go last.
 */
export function albumsWorstFirst(albums, issuesByAlbum) {
  const score = a => (typeof a.score === 'number' ? a.score : Infinity)
  const count = a => countedIssues(issuesByAlbum.get(a.key)).length
  return albums.map((a, i) => ({ a, i }))
    .sort((x, y) => score(x.a) - score(y.a) || count(y.a) - count(x.a) || x.i - y.i)
    .map(x => x.a)
}

/**
 * One section per issue, in the order of totals (issueTotals), each with the
 * albums that have it, in the order given. An album with several issues is in
 * each of their sections. With pick, only that issue's section.
 */
export function albumsByIssue(albums, issuesByAlbum, totals, pick = null) {
  return totals
    .filter(t => !pick || t.key === pick)
    .map(t => ({ key: t.key, label: t.label, albums: albumsWithIssue(albums, issuesByAlbum, t.key) }))
}

export const GROUP_BY = ['album', 'type']
const GROUP_STORE = 'gt:health:groupBy'

/** How the album list is grouped: 'album' (default) or 'type', as last chosen. */
export function loadGroupBy(storage) {
  const saved = storage.getItem(GROUP_STORE)
  return GROUP_BY.includes(saved) ? saved : 'album'
}

export function saveGroupBy(storage, value) {
  if (GROUP_BY.includes(value)) storage.setItem(GROUP_STORE, value)
}

/** What a link asks for: ?issue=cover_art picks an issue, ?group=album|type the grouping. */
export function healthLinkState(search) {
  const p = new URLSearchParams(search)
  const group = p.get('group')
  return { issue: p.get('issue') || null, group: GROUP_BY.includes(group) ? group : null }
}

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
 * its album. Tracks not scored yet are left out of both counts.
 */
export async function fetchHealthSummary(getJSON) {
  const [counts, albumData] = await Promise.all([
    getJSON('/api/library/health-summary'),
    getJSON('/api/library/albums?unhealthy=1&paths=1'),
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
  return { tracks, complete, percent: healthPercent(complete, tracks), albumsWithIssues: albums.length, albums }
}

/** The issues of a set of tracks: [{ key, missing, total, label? }], most missing first. */
export async function fetchAlbumIssues(sendJSON, paths) {
  const data = await sendJSON('/api/library/health-issues', 'POST', { paths })
  if (!Array.isArray(data?.issues)) throw new Error('Unexpected response from /api/library/health-issues')
  return data.issues
}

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
    for (const issue of issues) {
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
  const count = a => issuesByAlbum.get(a.key)?.length ?? 0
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

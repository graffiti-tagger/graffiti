// Where the Health page and the nav badge get their numbers. Only this file
// knows which endpoints they come from, so moving to a dedicated health
// endpoint is a change here and nowhere else.
//
// getJSON and sendJSON are passed in (the ones from lib/api.js in the app),
// so the tests can answer for the server.

const tracksTotal = async (getJSON, query = '') =>
  (await getJSON(`/api/library/tracks?limit=1${query}`)).total ?? 0

/** Whole percent of checked tracks that pass, rounded down; null when nothing is checked. */
export function healthPercent(complete, checked) {
  return checked > 0 ? Math.floor((complete / checked) * 100) : null
}

/** How many albums have at least one track below full health. */
export async function fetchAlbumsWithIssues(getJSON) {
  const data = await getJSON('/api/library/albums?unhealthy=1')
  return data.total ?? data.albums?.length ?? 0
}

const albumKey = a => `${a.albumartist ?? ''}\u0000${a.album ?? ''}`

/**
 * The headline and the albums with issues. A track is complete when its
 * health score is 100 (every mandatory check passes); tracks not scored yet
 * are left out of both counts.
 */
export async function fetchHealthSummary(getJSON) {
  const [all, complete, unscored, albumData] = await Promise.all([
    tracksTotal(getJSON),
    tracksTotal(getJSON, `&exact=${encodeURIComponent(JSON.stringify({ health: '100' }))}`),
    tracksTotal(getJSON, '&empty=health'),
    getJSON('/api/library/albums?unhealthy=1&paths=1'),
  ])
  const tracks = all - unscored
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

// The Library page's tree, read a level at a time: artists, then one
// artist's albums, then one album's tracks. The whole tree with every track
// in it was megabytes for a large library; each level is small.
//
// Artists are the album artist, else the artist (blank counts as missing),
// split on ";" not followed by a space ("Bach;Handel" is two artists, "Simon;
// Garfunkel" one). Albums are grouped by album name under each artist.
import type Database from 'better-sqlite3'
import { foldText, type TrackRow } from './db.js'
import { toLogicalTags } from './tagKeys.js'
import { albumHasIssuesSql, healthPolicy, type HealthPolicy } from './pipeline/health.js'
import { albumSqlContext } from './healthIgnores.js'

export const SEARCH_LIMIT = 200

export interface ArtistNode {
  artist: string
  albumCount: number
  trackCount: number
  /** Albums with issues (see AlbumNode.unhealthy). */
  unhealthyAlbums: number
}

export interface AlbumNode {
  name: string
  /** The earliest year of its tracks. */
  year: string | null
  genre: string | null
  trackCount: number
  /** Average health of the scored tracks, rounded down; null when none is scored. */
  health: number | null
  /**
   * The album has issues, as on the Health page: a track below 100, or an
   * album check that fails (such as album gain differing between tracks).
   */
  unhealthy: boolean
  /** A FLAC or MP3 track to read the album's cover art from. */
  artPath: string | null
}

export interface TreeTrack {
  id: number
  path: string
  n: number
  /** Disc number; 1 when the file has none. */
  disc: number
  title: string
  fmt: string
  dur: string
  health: number | null
}

export interface AlbumTrack extends TreeTrack {
  /** The track's own artist tag. */
  artist: string
  /** Its tags under logical keys, as indexed. */
  tags: Record<string, unknown>
}

export interface SearchResult {
  artists: Array<ArtistNode & { albums: Array<AlbumNode & { tracks?: TreeTrack[] }> }>
  /** Artists to open so every match shows. */
  openArtists: string[]
  /** [artist, album] pairs to open so every track match shows. */
  openAlbums: Array<[string, string]>
  matches: number
  capped: boolean
}

const WHO_SQL = "COALESCE(NULLIF(albumartist, ''), NULLIF(artist, ''), 'Unknown Artist')"
const ALBUM_SQL = "COALESCE(NULLIF(album, ''), 'Unknown Album')"

// Health policy when none is given: the default checks
const DEFAULT_POLICY = healthPolicy({})

export function splitArtists(who: string): string[] {
  const parts = who.split(/;(?! )/).map(s => s.trim()).filter(Boolean)
  return parts.length > 0 ? parts : ['Unknown Artist']
}

function parseTrackNum(tn: string | null): number {
  if (!tn) return 0
  return parseInt(tn.split('/')[0]) || 0
}

interface AlbumGroup {
  who: string
  album: string
  year: string | null
  genre: string | null
  n: number
  scored: number
  healthSum: number
  unhealthy: number
  artPath: string | null
}

// One row per album artist (before splitting) and album
function albumGroups(db: Database.Database, policy: HealthPolicy, where = '', params: unknown[] = []): AlbumGroup[] {
  return db.prepare(`
    SELECT ${WHO_SQL} AS who, ${ALBUM_SQL} AS album,
      MIN(NULLIF(substr(date, 1, 4), '')) AS year,
      MIN(NULLIF(genre, '')) AS genre,
      COUNT(*) AS n,
      COUNT(health_score) AS scored,
      COALESCE(SUM(health_score), 0) AS healthSum,
      COALESCE(${albumHasIssuesSql(albumSqlContext(db, policy), { album: "NULLIF(album, '')" })}, 0) AS unhealthy,
      MIN(CASE WHEN lower(format) IN ('flac', 'mp3') THEN path END) AS artPath
    FROM tracks ${where}
    GROUP BY who, album
  `).all(...params) as AlbumGroup[]
}

const minOf = (a: string | null, b: string | null) => a === null ? b : b === null ? a : (a < b ? a : b)

// Albums per artist, after splitting; groups that land on the same album are merged
function albumsByArtist(groups: AlbumGroup[]): Map<string, Map<string, AlbumGroup>> {
  const out = new Map<string, Map<string, AlbumGroup>>()
  for (const g of groups) {
    for (const artist of splitArtists(g.who)) {
      if (!out.has(artist)) out.set(artist, new Map())
      const albums = out.get(artist)!
      const had = albums.get(g.album)
      albums.set(g.album, !had ? g : {
        ...had,
        year: minOf(had.year, g.year),
        genre: minOf(had.genre, g.genre),
        n: had.n + g.n,
        scored: had.scored + g.scored,
        healthSum: had.healthSum + g.healthSum,
        unhealthy: had.unhealthy || g.unhealthy,
        artPath: minOf(had.artPath, g.artPath),
      })
    }
  }
  return out
}

function albumNode(g: AlbumGroup): AlbumNode {
  return {
    name: g.album,
    year: g.year,
    genre: g.genre,
    trackCount: g.n,
    health: g.scored > 0 ? Math.floor(g.healthSum / g.scored) : null,
    unhealthy: !!g.unhealthy,
    artPath: g.artPath,
  }
}

// By year (no year first), then name
const byYear = (a: AlbumNode, b: AlbumNode) => (a.year ?? '').localeCompare(b.year ?? '') || a.name.localeCompare(b.name)

function artistNode(artist: string, albums: Map<string, AlbumGroup>): ArtistNode {
  let trackCount = 0, unhealthyAlbums = 0
  for (const g of albums.values()) { trackCount += g.n; if (g.unhealthy) unhealthyAlbums++ }
  return { artist, albumCount: albums.size, trackCount, unhealthyAlbums }
}

/** Every artist with its counts, A-Z, and the library's album and track totals. */
export function libraryArtists(db: Database.Database, policy = DEFAULT_POLICY): { artists: ArtistNode[]; albums: number; tracks: number } {
  const groups = albumGroups(db, policy)
  const artists = [...albumsByArtist(groups)]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([artist, albums]) => artistNode(artist, albums))
  return { artists, albums: groups.length, tracks: groups.reduce((n, g) => n + g.n, 0) }
}

// Rows whose album artist could split into this artist (checked again after splitting)
const ARTIST_WHERE = `WHERE instr(${WHO_SQL}, ?) > 0`

/** An artist's albums, by year; null when there is no such artist. */
export function artistAlbums(db: Database.Database, artist: string, policy = DEFAULT_POLICY): AlbumNode[] | null {
  const albums = albumsByArtist(albumGroups(db, policy, ARTIST_WHERE, [artist])).get(artist)
  return albums ? [...albums.values()].map(albumNode).sort(byYear) : null
}

const byDiscAndTrack = (a: TreeTrack, b: TreeTrack) => a.disc - b.disc || a.n - b.n || a.path.localeCompare(b.path)

function treeTrack(t: TrackRow): TreeTrack {
  return {
    id: t.id,
    path: t.path,
    n: parseTrackNum(t.tracknumber),
    disc: parseTrackNum(t.discnumber) || 1,
    title: t.title ?? '',
    fmt: t.format.toUpperCase(),
    dur: t.duration ?? '',
    health: t.health_score ?? null,
  }
}

/** An album's tracks by disc and track number; null when the artist has no such album. */
export function albumTracks(db: Database.Database, artist: string, album: string): AlbumTrack[] | null {
  const rows = (db.prepare(`SELECT * FROM tracks ${ARTIST_WHERE} AND ${ALBUM_SQL} = ?`).all(artist, album) as TrackRow[])
    .filter(t => splitArtists(t.albumartist || t.artist || 'Unknown Artist').includes(artist))
  if (rows.length === 0) return null
  return rows
    .map(t => ({ ...treeTrack(t), artist: t.artist ?? '', tags: toLogicalTags(JSON.parse(t.tags_json || '{}')) }))
    .sort(byDiscAndTrack)
}

/**
 * Every file of an artist, album by album (by year), each by disc and track,
 * with its album artist and artist tags as text (empty when missing), so an
 * artist edit can tell filling an empty tag from replacing a value.
 */
export function artistFiles(db: Database.Database, artist: string): Array<{ path: string; tags: { albumartist: string; artist: string } }> {
  const text = (v: unknown) => Array.isArray(v) ? v.join('; ') : typeof v === 'string' ? v : ''
  const albums = artistAlbums(db, artist, DEFAULT_POLICY) ?? []
  return albums.flatMap(al => albumTracks(db, artist, al.name) ?? [])
    .map(t => ({ path: t.path, tags: { albumartist: text(t.tags.albumartist), artist: text(t.tags.artist) } }))
}

/** Every file of an artist, in artistFiles order. */
export function artistPaths(db: Database.Database, artist: string): string[] {
  return artistFiles(db, artist).map(f => f.path)
}

/**
 * Artists, albums and track titles containing the query, ignoring case and
 * accents. An artist match lists all its albums (closed); an album match is
 * listed closed under its open artist; a track match is listed under its
 * album, with both open. At most `limit` matches are shown; `matches` counts
 * them all. Null for a blank query.
 */
export function searchTree(db: Database.Database, query: string, limit = SEARCH_LIMIT, policy = DEFAULT_POLICY): SearchResult | null {
  const q = foldText(query).trim()
  if (!q) return null
  const byArtist = albumsByArtist(albumGroups(db, policy))
  // Title matches; grid_fold holds a title's folded text where it isn't lower()
  const titleRows = db.prepare(`
    SELECT *, ${WHO_SQL} AS who_, ${ALBUM_SQL} AS album_ FROM tracks
    WHERE instr(COALESCE(grid_fold ->> 'title', lower(COALESCE(title, ''))), ?) > 0
  `).all(q) as Array<TrackRow & { who_: string; album_: string }>
  const titleHits = new Map<string, TreeTrack[]>()
  for (const row of titleRows) {
    for (const artist of splitArtists(row.who_)) {
      const key = `${artist}\u0000${row.album_}`
      titleHits.set(key, [...(titleHits.get(key) ?? []), treeTrack(row)])
    }
  }

  const result: SearchResult = { artists: [], openArtists: [], openAlbums: [], matches: 0, capped: false }
  let shown = 0
  const take = () => { result.matches++; if (shown < limit) { shown++; return true } return false }

  for (const [artist, albumMap] of [...byArtist].sort(([a], [b]) => a.localeCompare(b))) {
    const artistHit = foldText(artist).includes(q) && take()
    const albums: SearchResult['artists'][number]['albums'] = []
    let open = false
    for (const node of [...albumMap.values()].map(albumNode).sort(byYear)) {
      const albumHit = foldText(node.name).includes(q) && take()
      const tracks = (titleHits.get(`${artist}\u0000${node.name}`) ?? []).sort(byDiscAndTrack).filter(() => take())
      if (!albumHit && !artistHit && tracks.length === 0) continue
      albums.push(tracks.length && !albumHit ? { ...node, tracks } : node)
      if (albumHit || tracks.length) open = true
      if (tracks.length) result.openAlbums.push([artist, node.name])
    }
    if (open) result.openArtists.push(artist)
    if (artistHit || albums.length) result.artists.push({ ...artistNode(artist, albumMap), albums })
  }
  result.capped = result.matches > shown
  return result
}

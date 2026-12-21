import type Database from 'better-sqlite3'
import { getTrackByPath, healthAlbumRows, type TrackRow } from '../db.js'
import { listIgnores, removeIgnores, saveIgnores, trackIgnores, type IgnoreRecord } from '../healthIgnores.js'
import { ALBUM_CHECKS, ANY_INSTANCE, PER_FILE_ALBUM_CHECKS, albumHealth, albumIdentity, issueFingerprint, storedTrackHealth, type HealthPolicy } from './health.js'

// Ignoring and un-ignoring a health issue where it occurs on some tracks.
// An album check is ignored per album (as Health groups it), any other check
// per track. An album check about some files (surplus tracks) is ignored per
// file: "keep it" for each of these tracks that is one of its files. Only current instances are ignored: tracks or albums that pass
// the check get no ignore. Each ignore keeps the issue's fingerprint, so it
// holds only while the facts stay the same (health.ts).
// With always, an album check is ignored on the album as a whole, whatever
// its facts become (ANY_INSTANCE): surplus tracks too, not per file. Track
// checks stay per track.

export const isAlbumCheck = (key: string): boolean => ALBUM_CHECKS.some(c => c.id === key)

const rowsOf = (db: Database.Database, paths: string[]): TrackRow[] => [...new Set(paths)].flatMap(p => getTrackByPath(db, p) ?? [])

/** Stores the tracks' scores again, with their ignores. */
function rescore(db: Database.Database, rows: TrackRow[], policy: HealthPolicy): void {
  const update = db.prepare('UPDATE tracks SET health_score = ? WHERE path = ?')
  db.transaction(() => {
    for (const row of rows) update.run(storedTrackHealth(row, policy, trackIgnores(db, row.path)).score, row.path)
  })()
}

/** Ignores the issue `key` on these tracks (or their albums). How many instances were ignored. */
export function ignoreIssue(db: Database.Database, policy: HealthPolicy, req: { paths: string[]; key: string; reason?: string | null; always?: boolean }): { ignored: number } {
  const reason = req.reason?.trim() || null
  const records: Array<Omit<IgnoreRecord, 'createdAt'>> = []
  if (req.always && isAlbumCheck(req.key)) {
    for (const rows of healthAlbumRows(db, req.paths)) {
      if (!rows.length) continue
      if (albumHealth(rows, policy).issues.some(i => i.key === req.key)) records.push({ scope: 'album', target: albumIdentity(rows[0]), key: req.key, fingerprint: ANY_INSTANCE, reason })
    }
    saveIgnores(db, records)
    return { ignored: records.length }
  }
  if (PER_FILE_ALBUM_CHECKS.includes(req.key)) {
    const asked = new Set(req.paths)
    for (const rows of healthAlbumRows(db, req.paths)) {
      const issue = albumHealth(rows, policy).issues.find(i => i.key === req.key)
      for (const f of issue?.files ?? []) {
        if (asked.has(f.path)) records.push({ scope: 'track', target: f.path, key: req.key, fingerprint: f.fingerprint, reason })
      }
    }
    saveIgnores(db, records)
    return { ignored: records.length }
  }
  if (isAlbumCheck(req.key)) {
    for (const rows of healthAlbumRows(db, req.paths)) {
      if (!rows.length) continue
      const issue = albumHealth(rows, policy).issues.find(i => i.key === req.key)
      if (issue) records.push({ scope: 'album', target: albumIdentity(rows[0]), key: req.key, fingerprint: issueFingerprint(issue), reason })
    }
    saveIgnores(db, records)
    return { ignored: records.length }
  }
  const rows = rowsOf(db, req.paths)
  for (const row of rows) {
    const issue = storedTrackHealth(row, policy).issues.find(i => i.key === req.key)
    if (issue) records.push({ scope: 'track', target: row.path, key: req.key, fingerprint: issueFingerprint(issue), reason })
  }
  saveIgnores(db, records)
  rescore(db, rows, policy)
  return { ignored: records.length }
}

/** Removes the ignores of `key` on these tracks (or their albums). How many went. */
export function unignoreIssue(db: Database.Database, policy: HealthPolicy, req: { paths: string[]; key: string }): { removed: number } {
  if (isAlbumCheck(req.key)) {
    const albums = healthAlbumRows(db, req.paths).flatMap(rows => rows.length ? [albumIdentity(rows[0])] : [])
    // Surplus tracks: the files kept among these too
    const files = PER_FILE_ALBUM_CHECKS.includes(req.key) ? removeIgnores(db, 'track', req.paths, req.key) : 0
    return { removed: files + removeIgnores(db, 'album', albums, req.key) }
  }
  const rows = rowsOf(db, req.paths)
  const removed = removeIgnores(db, 'track', rows.map(r => r.path), req.key)
  rescore(db, rows, policy)
  return { removed }
}

/** The ignores that apply to these tracks and their albums, by key: the reasons given and the first date. */
export function ignoreNotes(db: Database.Database, paths: string[]): Map<string, { reasons: string[]; since: number }> {
  const albums = healthAlbumRows(db, paths).flatMap(rows => rows.length ? [albumIdentity(rows[0])] : [])
  const records = [...listIgnores(db, 'track', paths), ...listIgnores(db, 'album', albums)]
  const out = new Map<string, { reasons: string[]; since: number }>()
  for (const r of records) {
    const n = out.get(r.key) ?? { reasons: [], since: r.createdAt }
    if (r.reason && !n.reasons.includes(r.reason)) n.reasons.push(r.reason)
    n.since = Math.min(n.since, r.createdAt)
    out.set(r.key, n)
  }
  return out
}

import { test, after, mock } from 'node:test'
import fsp from 'node:fs/promises'
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setupEnv, routeApp, finishedJob } from './routeHelpers.js'
import { integrityRoutes } from '../integrity.js'
import { libraryRoutes } from '../library.js'
import { getDb, getTrackByPath, upsertTrack } from '../../db.js'
import { readConfig } from '../../config.js'
import { rescanFile } from '../../scanner.js'
import { driverFor } from '../../drivers/index.js'
import { damagedFlacFixtures, damagedFlacProblem } from '../../__tests__/damagedFlac.js'

const env = await setupEnv('decode-repair')
after(() => env.cleanup())

const post = (url: string, payload?: unknown) => ({ method: 'POST' as const, url, payload: payload as object })

/** A copy of a fixture in the library, indexed and decoded as the Health page has it. */
async function indexed(src: string, name: string): Promise<string> {
  const dir = join(env.library, 'Artist', 'Album')
  await mkdir(dir, { recursive: true })
  const file = join(dir, name)
  await copyFile(src, file)
  await rescanFile(file, driverFor(file))
  return file
}

test('health issues carry the cause and advice per file, the raw line kept', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const file = await indexed(f.junkAfter, 'advice.flac')
  const lib = await routeApp(libraryRoutes)
  const integrity = await routeApp(integrityRoutes)
  await finishedJob(await integrity.inject(post('/api/integrity/recheck', { paths: [file], checks: ['decode'] })))
  const res = (await lib.inject(post('/api/library/health-issues', { paths: [file] }))).json()
  const hit = res.tracks.find((h: { key: string }) => h.key === 'decode')
  // Extra data, or "unreadable data" where ffmpeg words it as damage (decodeErrors.ts): Repair is offered either way
  assert.ok(['extra_data', 'lost_sync'].includes(hit.advice.cause), hit.advice.cause)
  assert.notEqual(hit.advice.audio, 'damaged')
  assert.equal(hit.advice.repair, true)
  assert.ok(hit.advice.raw)
  assert.ok(hit.advice.title && hit.advice.actionText)
  const issue = res.issues.find((i: { key: string }) => i.key === 'decode')
  assert.match(issue.hint, /^1 file (can be repaired without changing the audio|needs? a closer look)/)
  assert.ok(issue.actions.includes('repair_file'))
})

test('health issues: a tag block after the audio is non-standard tags, left to Convert tag formats…', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const file = await indexed(f.id3v1, 'tagged.flac')
  const lib = await routeApp(libraryRoutes)
  const integrity = await routeApp(integrityRoutes)
  await finishedJob(await integrity.inject(post('/api/integrity/recheck', { paths: [file], checks: ['decode'] })))
  const res = (await lib.inject(post('/api/library/health-issues', { paths: [file] }))).json()
  const hit = res.tracks.find((h: { key: string }) => h.key === 'decode')
  // A decode that sends the tag to the decoders fails on it; one that leaves it out passes
  if (!hit) return
  assert.equal(hit.advice.cause, 'nonstandard_tags')
  assert.equal(hit.advice.title, 'Non-standard tags (audio intact)')
  assert.equal(hit.advice.repair, false)
  const issue = res.issues.find((i: { key: string }) => i.key === 'decode')
  assert.match(issue.hint, /^1 file has non-standard tags/)
})

test('health issues: a stored decode error from tags after the audio follows the Tag formats setting', async () => {
  // As stored by a decode that sent the tag block to the decoders
  const file = join(env.library, 'Artist', 'Kept', 'kept.flac')
  upsertTrack(getDb(), {
    path: file, format: 'flac', file_size: 10, file_mtime: 5, file_birthtime: 1, title: null, artist: null,
    albumartist: 'Artist', album: 'Kept', tracknumber: null, discnumber: null, date: null, genre: null, duration: '0:20', tags_json: '{}',
    health_score: 0, has_cover_art: 0, picture_types: '[]',
    integrity_json: JSON.stringify({
      decode: { size: 10, mtime: 5, at: 1, error: 'Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC', headerSec: 20, decodedSec: 20 },
      structure: { size: 10, mtime: 5, at: 1, tagLayout: { container: 'flac', blocks: [{ kind: 'id3v1', at: 'end' }] } },
    }),
  })
  const config = await readConfig()
  const issuesWith = async (flac: 'keep' | 'remove') => {
    const lib = await routeApp(libraryRoutes, { config: async () => ({ ...config, tagFormats: { ...config.tagFormats, flac: { other: flac } } }) })
    return (await lib.inject(post('/api/library/health-issues', { paths: [file] }))).json()
  }
  // Removed by the setting: Convert tag formats… for the file, from the decode issue
  const removed = await issuesWith('remove')
  const hit = removed.tracks.find((h: { key: string }) => h.key === 'decode')
  assert.equal(hit.advice.cause, 'nonstandard_tags')
  assert.equal(hit.advice.convert, true)
  assert.ok(hit.actions.includes('convert_file_tags'))
  assert.ok(removed.fixes.find((g: { fix: string }) => g.fix === 'file').actions.includes('convert_file_tags'))
  assert.equal(removed.issues.find((i: { key: string }) => i.key === 'decode').severity, 'error')
  // Kept by the setting: no action needed, and not scored
  const kept = await issuesWith('keep')
  const keptHit = kept.tracks.find((h: { key: string }) => h.key === 'decode')
  assert.equal(keptHit.advice.cause, 'kept_tags')
  assert.equal(keptHit.advice.convert, false)
  assert.equal(keptHit.severity, 'info')
  const issue = kept.issues.find((i: { key: string }) => i.key === 'decode')
  assert.equal(issue.severity, 'info')
  assert.match(issue.hint, /kept by your Tag formats setting/)
})

test('repair: previewed, confirmed, run as a job; the index and the decode follow', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const file = await indexed(f.zerosAfter, 'repair.flac')
  const app = await routeApp(integrityRoutes, { rescanFile: p => rescanFile(p, driverFor(p)) })
  const preview = (await app.inject(post('/api/integrity/repair/preview', { paths: [file], mode: 'lossless' }))).json().files
  assert.equal(preview[0].refused, null)
  const files = preview.map(({ path, size, mtime, token }: { path: string; size: number; mtime: number; token: string }) => ({ path, size, mtime, token }))
  // Confirmation is required, and each file's preview token; paths outside the library are refused
  assert.equal((await app.inject(post('/api/integrity/repair', { files, mode: 'lossless' }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/integrity/repair', { files: files.map(({ token: _t, ...rest }: { token: string }) => rest), mode: 'lossless', confirmed: true }))).statusCode, 400)
  assert.equal((await app.inject(post('/api/integrity/repair', { files: [{ path: '/etc/passwd', size: 1, mtime: 1, token: 'a'.repeat(64) }], mode: 'lossless', confirmed: true }))).statusCode, 403)
  // A preview reads whole files: at most 50 at a time
  const many = Array.from({ length: 51 }, (_, i) => join(env.library, `x${i}.flac`))
  assert.equal((await app.inject(post('/api/integrity/repair/preview', { paths: many, mode: 'lossless' }))).statusCode, 400)
  const job = await finishedJob(await app.inject(post('/api/integrity/repair', { files, mode: 'lossless', confirmed: true })))
  assert.equal(job.kind, 'repair')
  const result = job.result as { repaired: Array<{ heldAt: string }>; refused: unknown[] }
  assert.deepEqual(result.refused, [])
  assert.equal((await readFile(file)).length, (await readFile(f.good)).length)
  // Kept in the holding folder by default
  assert.equal(result.repaired[0].heldAt, join(env.library, '.graffiti-duplicates', 'Artist', 'Album', 'repair.flac'))
  // The index has the new file, decoded clean
  const row = getTrackByPath(getDb(), file)!
  assert.equal(row.file_size, (await readFile(f.good)).length)
  assert.equal(JSON.parse(row.integrity_json!).decode.error, undefined)
})

test('repair: a file changed since the preview is left alone', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const file = await indexed(f.zerosAfter, 'changed.flac')
  const app = await routeApp(integrityRoutes)
  const preview = (await app.inject(post('/api/integrity/repair/preview', { paths: [file], mode: 'lossless' }))).json().files
  await writeFile(file, Buffer.concat([await readFile(file), Buffer.from('x')]))
  const job = await finishedJob(await app.inject(post('/api/integrity/repair', {
    files: preview.map(({ path, size, mtime, token }: { path: string; size: number; mtime: number; token: string }) => ({ path, size, mtime, token })), mode: 'lossless', confirmed: true,
  })))
  const result = job.result as { repaired: unknown[]; refused: Array<{ error: string }> }
  assert.deepEqual(result.repaired, [])
  assert.match(result.refused[0].error, /changed since/)
})

test('repair: a swap that fails after the holding copy names the copy in the job result', async t => {
  const why = await damagedFlacProblem(); if (why) return t.skip(why)
  const f = (await damagedFlacFixtures())!
  const file = await indexed(f.zerosAfter, 'swap.flac')
  const app = await routeApp(integrityRoutes, { rescanFile: p => rescanFile(p, driverFor(p)) })
  const preview = (await app.inject(post('/api/integrity/repair/preview', { paths: [file], mode: 'lossless' }))).json().files
  const before = await readFile(file)
  const rename = mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }) })
  let job
  try {
    job = await finishedJob(await app.inject(post('/api/integrity/repair', {
      files: preview.map(({ path, size, mtime, token }: { path: string; size: number; mtime: number; token: string }) => ({ path, size, mtime, token })), mode: 'lossless', confirmed: true,
    })))
  } finally {
    rename.mock.restore()
  }
  const result = job.result as { repaired: unknown[]; refused: Array<{ error: string; heldAt?: string }> }
  const held = join(env.library, '.graffiti-duplicates', 'Artist', 'Album', 'swap.flac')
  assert.deepEqual(result.repaired, [])
  assert.equal(result.refused[0].heldAt, held)
  assert.ok(result.refused[0].error.includes(held), result.refused[0].error)
  assert.deepEqual(await readFile(file), before)
  assert.deepEqual(await readFile(held), before)
})

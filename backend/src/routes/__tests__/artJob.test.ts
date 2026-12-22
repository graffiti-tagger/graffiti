// Embedding one image into many tracks, and removing art from them, as a job:
// the image is sent once, the files are written one at a time. Real FLACs.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { artRoutes } from '../art.js'
import { BINS, execFileP } from '../../__tests__/helpers.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest, finishedJob } from './routeHelpers.js'
import { getDb, getTrackByPath } from '../../db.js'
import { addEmbeddedArt, extractAllArt } from '../../art.js'
import { rescanFile } from '../../scanner.js'
import { driverFor } from '../../drivers/index.js'
import { startJob, cancelJob, onJobMessage, jobEvents } from '../../jobs.js'

const env = await setupEnv('art-job')
after(env.cleanup)

const colour = async (name: string, c: string) => {
  const file = join(env.dir, `${name}.png`)
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${c}:s=8x8`, '-frames:v', '1', file])
  return readFile(file)
}

async function album(name: string, n: number) {
  const dir = join(env.library, 'Jobs', name)
  const tracks: string[] = []
  for (let i = 1; i <= n; i++) tracks.push(await flacFile(join(dir, `0${i}.flac`), { album: name }))
  return { dir, tracks }
}

const row = (p: string) => getTrackByPath(getDb(), p)!
const pictures = async (p: string) => (await extractAllArt(p, BINS)).map(a => ({ type: a.pictureType, data: a.data }))

test('POST /api/art/embed-job: one image into every track, as one job; onlyMissing skips tracks with art unless listed in replace', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks } = await album('Embed', 4)
  const red = await colour('red', 'red')
  const green = await colour('green', 'green')
  // 03 already has a front cover (kept), 04 has one that is replaced after review
  await addEmbeddedArt(tracks[2], red, 'image/png', 3, BINS)
  await addEmbeddedArt(tracks[3], red, 'image/png', 3, BINS)
  for (const p of tracks.slice(2)) await rescanFile(p, driverFor(p))
  const app = await routeApp(artRoutes)
  const res = await app.inject({
    method: 'POST', url: '/api/art/embed-job',
    payload: { trackPaths: tracks, data: `data:image/png;base64,${green.toString('base64')}`, mimeType: 'image/png', onlyMissing: true, replace: [tracks[3]] },
  })
  assert.equal(res.statusCode, 202)
  assert.equal(res.json().job.kind, 'art')
  assert.equal(res.json().job.unit, 'files')
  const job = await finishedJob(res)
  assert.equal(job.status, 'done')
  assert.equal(job.done, 4)
  assert.equal(job.total, 4)
  assert.deepEqual(job.result, { embedded: [tracks[0], tracks[1], tracks[3]], skipped: [tracks[2]], unreadable: [], failed: [] })
  assert.deepEqual(await pictures(tracks[0]), [{ type: 3, data: green }])
  assert.deepEqual(await pictures(tracks[2]), [{ type: 3, data: red }], 'onlyMissing keeps the art a track has')
  assert.deepEqual(await pictures(tracks[3]), [{ type: 3, data: green }], 'a reviewed track is replaced')
  // The library index is up to date, so the Library and Health follow
  for (const p of tracks) assert.equal(row(p).has_cover_art, 1)
  assert.equal(row(tracks[0]).picture_types, '[3]')
  // Each file is announced before it is written ("n of N · file"), then its outcome
  const events = jobEvents(job.id)!.map(e => e.event as { type: string; path: string; outcome?: string })
  assert.deepEqual(events.filter(e => e.type === 'file').map(e => e.path), tracks)
  assert.deepEqual(events.filter(e => e.type === 'result').map(e => [e.path, e.outcome]),
    [[tracks[0], 'embedded'], [tracks[1], 'embedded'], [tracks[2], 'skipped'], [tracks[3], 'embedded']])
})

test('POST /api/art/embed-job: from a folder image; unreadable and failed files are reported and the rest go on', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { dir, tracks } = await album('Mixed', 1)
  const unreadable = join(dir, '02.ogg')
  await writeFile(unreadable, 'not an ogg file')
  const broken = join(dir, '03.flac')
  await writeFile(broken, 'not a flac file')
  const image = join(dir, 'cover.png')
  await writeFile(image, await colour('blue', 'blue'))
  const app = await routeApp(artRoutes)
  const job = await finishedJob(await app.inject({
    method: 'POST', url: '/api/art/embed-job',
    payload: { trackPaths: [unreadable, broken, tracks[0]], fromFilePath: image, mimeType: 'image/png', onlyMissing: true, replace: [broken] },
  }))
  assert.equal(job.status, 'done')
  const result = job.result as { embedded: string[]; skipped: string[]; unreadable: Array<{ path: string }>; failed: Array<{ path: string; error: string }> }
  assert.deepEqual(result.embedded, [tracks[0]])
  assert.deepEqual(result.unreadable.map(u => u.path), [unreadable])
  assert.deepEqual(result.failed.map(f => f.path), [broken])
  assert.match(job.warning ?? '', /1 file failed/)
  assert.equal(await readFile(unreadable, 'utf8'), 'not an ogg file', 'an unreadable file is not written')
})

test('POST /api/art/embed-job: cancel stops between files; the files already done keep their art', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks } = await album('Cancel', 4)
  const green = await colour('green', 'green')
  const app = await routeApp(artRoutes)
  // Cancel as soon as the second file is announced: it is still written, the others are not
  let jobId = ''
  const stop = onJobMessage(m => {
    if (m.type === 'event' && m.jobId === jobId && (m.event as { type: string; path: string }).path === tracks[1] && (m.event as { type: string }).type === 'file') cancelJob(jobId)
  })
  try {
    const res = await app.inject({ method: 'POST', url: '/api/art/embed-job', payload: { trackPaths: tracks, data: green.toString('base64'), mimeType: 'image/png' } })
    jobId = res.json().jobId
    const job = await finishedJob(res)
    assert.equal(job.status, 'cancelled')
    assert.equal(job.done, 2)
    assert.deepEqual((job.result as { embedded: string[] }).embedded, tracks.slice(0, 2))
  } finally { stop() }
  assert.deepEqual(await pictures(tracks[0]), [{ type: 3, data: green }])
  assert.deepEqual(await pictures(tracks[1]), [{ type: 3, data: green }])
  assert.deepEqual(await pictures(tracks[2]), [])
  // The files written before the cancel are refreshed in the index too
  assert.equal(row(tracks[1]).has_cover_art, 1)
  assert.equal(row(tracks[2]).has_cover_art, 0)
})

test('POST /api/art/embed-job: refused (409) while another job writes the same files', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks } = await album('Busy', 1)
  let release!: () => void
  const held = startJob({ kind: 'batch', label: 'Holding', paths: tracks }, () => new Promise<void>(r => { release = r }))
  const app = await routeApp(artRoutes)
  try {
    const res = await app.inject({ method: 'POST', url: '/api/art/embed-job', payload: { trackPaths: tracks, data: (await colour('red', 'red')).toString('base64'), mimeType: 'image/png' } })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().job.label, 'Holding')
    const removing = await app.inject({ method: 'POST', url: '/api/art/remove-job', payload: { trackPaths: tracks } })
    assert.equal(removing.statusCode, 409)
  } finally { release(); await held.done }
  assert.deepEqual(await pictures(tracks[0]), [])
})

test('POST /api/art/embed-job refuses invalid input before starting', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks } = await album('Invalid', 1)
  const app = await routeApp(artRoutes)
  const embed = (payload: object) => app.inject({ method: 'POST', url: '/api/art/embed-job', payload })
  const png = (await colour('red', 'red')).toString('base64')
  assert.equal(badRequest(await embed({ trackPaths: tracks, mimeType: 'image/png' })), 'data or fromFilePath required')
  assert.match(badRequest(await embed({ trackPaths: tracks, data: Buffer.from('not an image').toString('base64'), mimeType: 'image/png' })), /not an image/i)
  assert.match(badRequest(await embed({ trackPaths: [], data: png, mimeType: 'image/png' })), /trackPaths must NOT have fewer than 1 items/)
  assert.match(badRequest(await embed({ trackPaths: tracks, data: png, mimeType: 'image/png', replace: ['/elsewhere/x.flac'] })), /replace/)
  assert.match(badRequest(await embed({ trackPaths: tracks, data: png, mimeType: 'image/png', pictureType: 21 })), /pictureType/)
  assert.equal((await embed({ trackPaths: ['/tmp/x.flac'], data: png, mimeType: 'image/png' })).statusCode, 403)
})

test('POST /api/art/remove-job: removes every embedded picture, one file at a time, as a job', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks } = await album('Remove', 2)
  const red = await colour('red', 'red')
  for (const p of tracks) await addEmbeddedArt(p, red, 'image/png', 3, BINS)
  for (const p of tracks) await rescanFile(p, driverFor(p))
  const app = await routeApp(artRoutes)
  assert.equal(row(tracks[0]).has_cover_art, 1)
  const job = await finishedJob(await app.inject({ method: 'POST', url: '/api/art/remove-job', payload: { trackPaths: tracks } }))
  assert.equal(job.status, 'done')
  assert.deepEqual(job.result, { removed: tracks, failed: [] })
  for (const p of tracks) {
    assert.deepEqual(await pictures(p), [])
    assert.equal(row(p).has_cover_art, 0)
  }
})

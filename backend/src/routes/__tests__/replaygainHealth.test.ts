// ReplayGain run to fix "Album gain differs within album" must leave the
// album passing Health: real MP3s, the real rsgain runner and rescan, with a
// fake rsgain that writes a different album gain on every run (so a run that
// splits the album shows up). Real rsgain gives the same gain to identical
// test files, which would hide the split.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replayGainRoutes } from '../replaygain.js'
import { libraryRoutes } from '../library.js'
import { setupEnv, routeApp, finishedJob } from './routeHelpers.js'
import { appDeps } from '../index.js'
import { BINS, hasBin, makeSilentMp3 } from '../../__tests__/helpers.js'
import { readConfig, writeConfig } from '../../config.js'
import { getDb, getUnhealthyAlbums } from '../../db.js'
import { driverFor } from '../../drivers/index.js'
import { rescanFile } from '../../scanner.js'
import { healthPolicy } from '../../pipeline/health.js'

const env = await setupEnv('replaygain-health')
after(env.cleanup)

const RUNS = join(env.dir, 'rsgain-runs.log')

// rsgain custom -a -s i [-l -23] FILE...: every run writes its own album gain
// (from a counter) to its files, as TXXX frames like rsgain's. It leaves
// files named "*skip*" alone, as rsgain does a file it can't write.
const stub = join(env.dir, 'rsgain')
await writeFile(stub, `#!/bin/sh
shift 4; if [ "$1" = "-l" ]; then shift 2; fi
n=$(wc -l < "${RUNS}" 2>/dev/null || echo 0); n=$((n + 1))
echo "$*" >> "${RUNS}"
for f in "$@"; do
  case "$f" in *skip*) continue;; esac
  "${BINS.ffmpeg}" -v error -y -i "$f" -map 0 -c copy -map_metadata 0 \\
    -metadata REPLAYGAIN_TRACK_GAIN="-1.00 dB" -metadata REPLAYGAIN_ALBUM_GAIN="-$n.00 dB" "$f.tmp.mp3" && mv "$f.tmp.mp3" "$f" || exit 1
done
`)
await chmod(stub, 0o755)
await writeConfig({ ...(await readConfig()), bins: { ...(await readConfig()).bins, rsgain: stub } })

const canRun = () => hasBin(BINS.ffmpeg)

/** MP3s in the library index with these tags and a differing album gain each. */
async function mp3s(specs: Array<{ dir: string; name: string; tags: Record<string, string> }>): Promise<string[]> {
  const paths: string[] = []
  let i = 0
  for (const s of specs) {
    const p = join(env.library, s.dir, s.name)
    await mkdir(join(p, '..'), { recursive: true })
    await makeSilentMp3(p)
    await driverFor(p).writeTags(p, { ...s.tags, replaygain_album_gain: `-${++i}.50 dB` })
    await rescanFile(p, driverFor(p))
    paths.push(p)
  }
  return paths
}

const albumGainDiffers = (album: string) => getUnhealthyAlbums(getDb(), healthPolicy({}))
  .find(a => a.album === album)?.issues.some(i => i.key === 'album_gain_differs') ?? false

/** The album's tracks as Health lists them (what the Health page sends). */
async function healthAlbumPaths(app: Awaited<ReturnType<typeof routeApp>>, album: string): Promise<string[]> {
  const res = await app.inject({ url: '/api/library/albums?unhealthy=1&paths=1' })
  const found = res.json().albums.find((a: { album: string }) => a.album === album)
  assert.ok(found, `${album} is on Health`)
  return found.paths
}

const tags = (album: string, n: number, extra: Record<string, string> = {}) =>
  ({ artist: 'Morning Glory', albumartist: 'Morning Glory', album, title: `Track ${n}`, tracknumber: String(n), ...extra })

async function app() {
  const a = await routeApp(replayGainRoutes)
  await a.register(libraryRoutes, appDeps())
  return a
}

test('album fix-run: MP3s with two release IDs in one folder get one album gain', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg')
  const album = 'The Whole World Is Watching'
  await mp3s(Array.from({ length: 10 }, (_, i) => ({
    dir: 'Morning Glory/2003 - The Whole World Is Watching', name: `${String(i + 1).padStart(2, '0')}.mp3`,
    tags: tags(album, i + 1, { musicbrainz_releaseid: i < 5 ? 'release-a' : 'release-b' }),
  })))
  assert.equal(albumGainDiffers(album), true)
  const a = await app()
  const paths = await healthAlbumPaths(a, album)
  assert.equal(paths.length, 10)
  const job = await finishedJob(await a.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths, album: true } }))
  assert.equal(job.status, 'done', job.error)
  assert.equal(job.warning, undefined)
  assert.equal(albumGainDiffers(album), false)
})

test('album fix-run: one album across two folders gets one album gain', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg')
  const album = 'Two Folders'
  await mp3s([
    { dir: 'Morning Glory/Two Folders', name: '01.mp3', tags: tags(album, 1) },
    { dir: 'Morning Glory/Two Folders', name: '02.mp3', tags: tags(album, 2) },
    { dir: 'Morning Glory/Two Folders (1)', name: '03.mp3', tags: tags(album, 3) },
    { dir: 'Morning Glory/Two Folders (1)', name: '04.mp3', tags: tags(album, 4) },
  ])
  assert.equal(albumGainDiffers(album), true)
  const a = await app()
  // Only part of the album is sent (the Library page of one folder): the
  // fix-run still covers every track Health counts as the album
  const paths = (await healthAlbumPaths(a, album)).filter(p => !p.includes('(1)'))
  const job = await finishedJob(await a.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths, album: true } }))
  assert.equal(job.status, 'done', job.error)
  assert.equal(job.warning, undefined)
  assert.equal(albumGainDiffers(album), false)
})

/** Health's issues for these tracks (POST /api/library/health-issues). */
async function healthIssuesOf(a: Awaited<ReturnType<typeof app>>, paths: string[]) {
  return (await a.inject({ method: 'POST', url: '/api/library/health-issues', payload: { paths } })).json().issues as Array<{ key: string; hint: string; detail?: string }>
}

test('a run on chosen files still splits by release ID; Health says why the gain differs', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg')
  const album = 'Two Releases'
  const paths = await mp3s(Array.from({ length: 4 }, (_, i) => ({
    dir: 'Morning Glory/Two Releases', name: `${i + 1}.mp3`,
    tags: tags(album, i + 1, { musicbrainz_releaseid: i < 2 ? 'release-c' : 'release-d' }),
  })))
  const a = await app()
  const job = await finishedJob(await a.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths } }))
  assert.equal(job.status, 'done', job.error)
  assert.equal(albumGainDiffers(album), true)
  const issue = (await healthIssuesOf(a, paths)).find(i => i.key === 'album_gain_differs')
  assert.equal(issue?.detail, '2 different album gains. Tracks have 2 release IDs, so ReplayGain on a folder or the whole library treats them as separate albums.')
  assert.equal(issue?.hint, `${issue?.detail} Run ReplayGain (rsgain) on the whole album.`)
  // The album fix then gives it one gain
  assert.equal((await finishedJob(await a.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths, album: true } }))).warning, undefined)
  assert.equal(albumGainDiffers(album), false)
})

test('album fix-run that leaves the gain differing ends with a warning, and Health keeps the issue', async t => {
  if (!(await canRun())) return t.skip('needs ffmpeg')
  const album = 'Not Written'
  const paths = await mp3s([
    { dir: 'Morning Glory/Not Written', name: '01.mp3', tags: tags(album, 1) },
    { dir: 'Morning Glory/Not Written', name: '02.mp3', tags: tags(album, 2) },
    { dir: 'Morning Glory/Not Written CD2', name: '03 skip.mp3', tags: tags(album, 3) },
  ])
  const a = await app()
  const job = await finishedJob(await a.inject({ method: 'POST', url: '/api/library/replaygain', payload: { paths: paths.slice(0, 1), album: true } }))
  assert.equal(job.status, 'done', job.error)
  const why = '2 different album gains. Tracks are in 2 folders, so ReplayGain on a folder or the whole library treats them as separate albums.'
  assert.equal(job.warning, `"${album}": album gain still differs. ${why}`)
  assert.deepEqual(job.result, { warning: job.warning })
  assert.equal(job.label, `ReplayGain: ${album}`)
  assert.equal(albumGainDiffers(album), true)
  assert.equal((await healthIssuesOf(a, paths)).find(i => i.key === 'album_gain_differs')?.detail, why)
})

// Cover art routes, on real FLAC files and a small PNG.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { artRoutes } from '../art.js'
import { BINS, execFileP } from '../../__tests__/helpers.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('art')
after(env.cleanup)

const album = join(env.library, 'Artist', 'Album')
let png: Buffer

async function setup() {
  const tracks = [await flacFile(join(album, '01.flac')), await flacFile(join(album, '02.flac'))]
  const pngPath = join(env.dir, 'cover.png')
  await execFileP(BINS.ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=red:s=8x8', '-frames:v', '1', pngPath])
  png = await readFile(pngPath)
  return tracks
}

test('embed, list, read and remove embedded art', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const tracks = await setup()
  const app = await routeApp(artRoutes)
  const embed = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: tracks, data: `data:image/png;base64,${png.toString('base64')}`, mimeType: 'image/png' } })
  assert.equal(embed.statusCode, 204)

  const list = (await app.inject({ url: `/api/art/list?folder=${encodeURIComponent(album)}&sampleTrack=${encodeURIComponent(tracks[0])}` })).json()
  assert.equal(list.embedded.length, 1)
  assert.equal(list.embedded[0].pictureType, 3)

  const art = await app.inject({ url: `/api/art?path=${encodeURIComponent(tracks[0])}&index=0` })
  assert.equal(art.statusCode, 200)
  assert.equal(art.headers['content-type'], 'image/png')
  assert.deepEqual(art.rawPayload, png)

  assert.equal((await app.inject({ method: 'DELETE', url: '/api/art/embed', payload: { trackPaths: tracks } })).statusCode, 204)
  assert.equal((await app.inject({ url: `/api/art?path=${encodeURIComponent(tracks[0])}` })).statusCode, 404)
})

test('save, read and delete a folder image', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(artRoutes)
  const saved = await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: album, filename: 'cover.png', data: png.toString('base64'), mimeType: 'image/png' } })
  assert.equal(saved.statusCode, 201)
  const filePath = join(album, 'cover.png')
  assert.deepEqual(saved.json(), { filePath, name: 'cover.png' })

  const file = await app.inject({ url: `/api/art/file?path=${encodeURIComponent(filePath)}` })
  assert.equal(file.headers['content-type'], 'image/png')
  assert.deepEqual(file.rawPayload, png)
  // No embedded art: the folder image is the cover
  assert.equal((await app.inject({ url: `/api/art?path=${encodeURIComponent(join(album, '01.flac'))}` })).statusCode, 200)

  assert.equal((await app.inject({ method: 'DELETE', url: '/api/art/file', payload: { filePath } })).statusCode, 204)
  await assert.rejects(access(filePath))
})

test('embed from a folder image', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(artRoutes)
  const image = join(album, 'front.png')
  await writeFile(image, png)
  const res = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [join(album, '01.flac')], fromFilePath: image, mimeType: 'image/png' } })
  assert.equal(res.statusCode, 204)
})

test('GET /api/art/fetch returns the downloaded cover', async () => {
  const sizes: string[] = []
  const app = await routeApp(artRoutes, {
    fetchCoverArt: async (_ids, size) => { sizes.push(size ?? ''); return { data: Buffer.from('img'), mimeType: 'image/jpeg', source: 'release' } },
  })
  const res = await app.inject({ url: '/api/art/fetch?releaseId=abc&size=500' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-cover-source'], 'release')
  assert.equal(res.body, 'img')
  assert.deepEqual(sizes, ['-500'])
})

test('art routes refuse invalid input', async () => {
  const app = await routeApp(artRoutes, { fetchCoverArt: async () => null })
  const track = join(album, '01.flac')
  assert.match(badRequest(await app.inject({ url: '/api/art' })), /path/)
  assert.match(badRequest(await app.inject({ url: `/api/art?path=${encodeURIComponent(track)}&index=first` })), /index must match pattern/)
  assert.match(badRequest(await app.inject({ url: '/api/art/list' })), /folder/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [], data: 'x', mimeType: 'image/png' } })), /trackPaths must NOT have fewer than 1 items/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [track], data: 'x' } })), /mimeType/)
  assert.equal(badRequest(await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [track], mimeType: 'image/png' } })), 'data or fromFilePath required')
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [track], data: 'x', mimeType: 'image/png', pictureType: 99 } })), /pictureType must be <= 20/)
  assert.match(badRequest(await app.inject({ url: '/api/art/fetch?releaseId=abc&size=huge' })), /size/)
  assert.equal(badRequest(await app.inject({ url: '/api/art/fetch' })), 'releaseId or releaseGroupId required')
  assert.match(badRequest(await app.inject({ method: 'DELETE', url: '/api/art/embed', payload: { trackPaths: 'all' } })), /trackPaths must be array/)
  assert.match(badRequest(await app.inject({ url: '/api/art/file' })), /path/)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: album, filename: 'x.png' } })), /data/)
  assert.match(badRequest(await app.inject({ method: 'DELETE', url: '/api/art/file', payload: { filePath: '' } })), /filePath must NOT have fewer than 1 characters/)
  // Shape is fine, but the folder is outside the library and inbox
  assert.equal((await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: '/tmp', filename: 'x.png', data: 'eA==' } })).statusCode, 403)
})

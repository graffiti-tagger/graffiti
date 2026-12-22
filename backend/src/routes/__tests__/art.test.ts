// Cover art routes, on real FLAC files and a small PNG.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { artRoutes } from '../art.js'
import { BINS, execFileP } from '../../__tests__/helpers.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'
import { getDb, getTrackByPath } from '../../db.js'
import { addEmbeddedArt, extractAllArt } from '../../art.js'
import { readConfig, writeConfig } from '../../config.js'
import { makeSilentM4a, hasBin } from '../../__tests__/helpers.js'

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
  const row = (p: string) => getTrackByPath(getDb(), p)!
  assert.equal(row(tracks[0]).has_cover_art, 0)
  const embed = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: tracks, data: `data:image/png;base64,${png.toString('base64')}`, mimeType: 'image/png' } })
  assert.equal(embed.statusCode, 200)
  assert.deepEqual(embed.json(), { embedded: tracks, skipped: [] })
  // The library index is brought up to date, so health follows
  assert.equal(row(tracks[0]).has_cover_art, 1)
  assert.equal(row(tracks[0]).picture_types, '[3]')

  const list = (await app.inject({ url: `/api/art/list?folder=${encodeURIComponent(album)}&sampleTrack=${encodeURIComponent(tracks[0])}` })).json()
  assert.equal(list.embedded.length, 1)
  assert.equal(list.embedded[0].pictureType, 3)

  const art = await app.inject({ url: `/api/art?path=${encodeURIComponent(tracks[0])}&index=0` })
  assert.equal(art.statusCode, 200)
  assert.equal(art.headers['content-type'], 'image/png')
  assert.deepEqual(art.rawPayload, png)

  assert.equal((await app.inject({ method: 'DELETE', url: '/api/art/embed', payload: { trackPaths: tracks } })).statusCode, 204)
  assert.equal((await app.inject({ url: `/api/art?path=${encodeURIComponent(tracks[0])}` })).statusCode, 404)
  assert.equal(row(tracks[0]).has_cover_art, 0)
})

test('save, read and delete a folder image', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const app = await routeApp(artRoutes)
  const saved = await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: album, filename: 'cover.png', data: png.toString('base64'), mimeType: 'image/png' } })
  assert.equal(saved.statusCode, 201)
  const filePath = join(album, 'cover.png')
  assert.deepEqual(saved.json(), { filePath, name: 'cover.png' })
  // An existing image is not replaced without asking
  const again = await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: album, filename: 'cover.png', data: Buffer.from('other').toString('base64') } })
  assert.equal(again.statusCode, 409)
  assert.equal(again.json().exists, true)
  assert.deepEqual(await readFile(filePath), png)
  assert.equal((await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: album, filename: 'cover.png', data: png.toString('base64'), replace: true } })).statusCode, 201)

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
  assert.equal(res.statusCode, 200)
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

// --- The album art step ------------------------------------------------------

const colour = async (name: string, c: string) => {
  const file = join(env.dir, `${name}.png`)
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${c}:s=8x8`, '-frames:v', '1', file])
  return readFile(file)
}

async function mixedAlbum(name: string) {
  const dir = join(env.library, 'Mixed', name)
  const tracks = [
    await flacFile(join(dir, '01.flac'), { album: name }),
    await flacFile(join(dir, '02.flac'), { album: name }),
    await flacFile(join(dir, '03.flac'), { album: name }),
  ]
  const red = await colour('red', 'red')
  const blue = await colour('blue', 'blue')
  await addEmbeddedArt(tracks[0], red, 'image/png', 3, BINS)
  await addEmbeddedArt(tracks[1], blue, 'image/png', 3, BINS)
  await addEmbeddedArt(tracks[1], red, 'image/png', 4, BINS)
  return { dir, tracks, red, blue }
}

test('POST /api/art/album: which tracks lack art, the different images the others carry, and the folder images', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { dir, tracks } = await mixedAlbum('Mixed One')
  await writeFile(join(dir, 'Folder.JPG'), png ?? Buffer.from('x'))
  await writeFile(join(dir, 'back.jpg'), 'x')
  const app = await routeApp(artRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/art/album', payload: { trackPaths: tracks } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.deepEqual(body.tracks.map((t: { path: string; has: boolean }) => [t.path, t.has]), [[tracks[0], true], [tracks[1], true], [tracks[2], false]])
  // Front covers only: the red back cover on 02 is another type
  assert.equal(body.images.length, 2)
  assert.deepEqual(body.images.map((i: { paths: string[] }) => i.paths), [[tracks[0]], [tracks[1]]])
  assert.equal(body.tracks[0].image, body.images[0].key)
  assert.equal(body.tracks[2].image, null)
  const img = await app.inject({ url: body.images[1].url })
  assert.equal(img.headers['content-type'], 'image/png')
  assert.deepEqual(body.folderImages.map((f: { name: string; cover: boolean }) => [f.name, f.cover]), [['back.jpg', false], ['Folder.JPG', true]])
  assert.deepEqual(body.cannotHold, [])
})

test('POST /api/art/embed with onlyMissing fills the tracks without art and leaves the others', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks, red, blue } = await mixedAlbum('Mixed Two')
  const green = await colour('green', 'green')
  const app = await routeApp(artRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: tracks, data: green.toString('base64'), mimeType: 'image/png', onlyMissing: true } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { embedded: [tracks[2]], skipped: [tracks[0], tracks[1]] })
  const front = async (p: string) => (await extractAllArt(p, BINS)).filter(a => a.pictureType === 3).map(a => a.data)
  assert.deepEqual(await front(tracks[0]), [red])
  assert.deepEqual(await front(tracks[1]), [blue])
  assert.deepEqual(await front(tracks[2]), [green])
  assert.equal(getTrackByPath(getDb(), tracks[2])!.has_cover_art, 1)
})

test('POST /api/art/album: M4A files can only take a front cover', async t => {
  if (!(await canTagFlac()) || !(await hasBin(BINS.AtomicParsley))) return t.skip('needs ffmpeg and AtomicParsley')
  const dir = join(env.library, 'M4A', 'Album')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
  const m4a = join(dir, '01.m4a')
  await makeSilentM4a(m4a)
  const flac = await flacFile(join(dir, '02.flac'))
  const app = await routeApp(artRoutes)
  const back = (await app.inject({ method: 'POST', url: '/api/art/album', payload: { trackPaths: [m4a, flac], pictureType: 4 } })).json()
  assert.deepEqual(back.cannotHold, [{ path: m4a, reason: 'M4A files hold a front cover only: covr has no picture types' }])
  const front = (await app.inject({ method: 'POST', url: '/api/art/album', payload: { trackPaths: [m4a, flac] } })).json()
  assert.deepEqual(front.cannotHold, [])
})

test('POST /api/art/file: the name comes from the setting, the extension from the image; folder covers count in health when set', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const dir = join(env.library, 'Folder Art', 'Album')
  const track = await flacFile(join(dir, '01.flac'), { album: 'Album' })
  await writeConfig({ ...(await readConfig()), folderImageCountsAsCover: true, folderArtFileName: 'Folder.jpg' })
  try {
    const app = await routeApp(artRoutes)
    assert.equal(getTrackByPath(getDb(), track)!.has_folder_cover, 0)
    const before = getTrackByPath(getDb(), track)!.health_score!
    const saved = await app.inject({ method: 'POST', url: '/api/art/file', payload: { folder: dir, data: (png ?? Buffer.from('x')).toString('base64'), mimeType: 'image/png' } })
    assert.equal(saved.statusCode, 201)
    assert.deepEqual(saved.json(), { filePath: join(dir, 'Folder.png'), name: 'Folder.png' })
    assert.equal(getTrackByPath(getDb(), track)!.has_folder_cover, 1)
    assert.ok(getTrackByPath(getDb(), track)!.health_score! > before)
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/art/file', payload: { filePath: join(dir, 'Folder.png') } })).statusCode, 204)
    assert.equal(getTrackByPath(getDb(), track)!.has_folder_cover, 0)
    assert.equal(getTrackByPath(getDb(), track)!.health_score, before)
  } finally {
    await writeConfig({ ...(await readConfig()), folderImageCountsAsCover: false, folderArtFileName: 'cover.jpg' })
  }
})

const RID = '11111111-2222-3333-4444-555555555555'
const GID = '66666666-7777-8888-9999-aaaaaaaaaaaa'
const OTHER = '99999999-2222-3333-4444-555555555555'

test('GET /api/art/candidates: the release\'s images; when it has none, says so and lists the release group\'s', async () => {
  const asked: string[] = []
  const app = await routeApp(artRoutes, {
    listCoverArt: async (kind, id) => {
      asked.push(`${kind}:${id}`)
      if (kind === 'release') return id === RID ? { releaseId: RID, images: [{ imageId: '1', types: ['Front'], front: true, comment: '', pictureType: 3 }] } : null
      return { releaseId: OTHER, images: [{ imageId: '7', types: ['Front'], front: true, comment: '', pictureType: 3 }] }
    },
  })
  const hit = (await app.inject({ url: `/api/art/candidates?releaseId=${RID}&releaseGroupId=${GID}` })).json()
  assert.equal(hit.release.images[0].imageId, '1')
  assert.equal(hit.release.images[0].thumbUrl, `/api/art/caa?release=${RID}&image=1&size=250`)
  assert.equal(hit.releaseGroup, null)
  assert.deepEqual(asked, [`release:${RID}`])

  const miss = (await app.inject({ url: `/api/art/candidates?releaseId=${OTHER}&releaseGroupId=${GID}` })).json()
  assert.equal(miss.release, null)
  assert.equal(miss.releaseGroup.releaseId, OTHER)
  assert.equal(miss.releaseGroup.images[0].thumbUrl, `/api/art/caa?release=${OTHER}&image=7&size=250`)
  // Asked for, the release group is listed too
  const both = (await app.inject({ url: `/api/art/candidates?releaseId=${RID}&releaseGroupId=${GID}&group=1` })).json()
  assert.equal(both.releaseGroup.images.length, 1)
  assert.match(badRequest(await app.inject({ url: '/api/art/candidates' })), /releaseId or releaseGroupId required/)
})

test('GET /api/art/caa returns one archive image', async () => {
  const calls: string[] = []
  const app = await routeApp(artRoutes, {
    fetchCoverImage: async (release, image, size) => { calls.push(`${release}/${image}${size}`); return image === '1' ? { data: Buffer.from('img'), mimeType: 'image/jpeg', source: 'release' } : null },
  })
  const res = await app.inject({ url: `/api/art/caa?release=${RID}&image=1&size=1200` })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body, 'img')
  assert.equal((await app.inject({ url: `/api/art/caa?release=${RID}&image=2` })).statusCode, 404)
  assert.deepEqual(calls, [`${RID}/1-1200`, `${RID}/2`])
  assert.match(badRequest(await app.inject({ url: `/api/art/caa?release=${RID}&image=abc` })), /image/)
})

test('POST /api/art/fetch-missing: after a match is accepted, the release\'s cover goes into the tracks without one', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { tracks, red } = await mixedAlbum('Mixed Three')
  const green = await colour('green', 'green')
  const asked: unknown[] = []
  let found = true
  const app = await routeApp(artRoutes, {
    fetchCoverArt: async ids => { asked.push(ids); return found ? { data: green, mimeType: 'image/png', source: 'release' } : null },
  })
  const res = await app.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: tracks, releaseId: RID, releaseGroupId: GID } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { added: [tracks[2]], had: [tracks[0], tracks[1]], source: 'release', notFound: false })
  assert.deepEqual(asked, [{ releaseId: RID, releaseGroupId: GID }])
  const front = async (p: string) => (await extractAllArt(p, BINS)).filter(a => a.pictureType === 3).map(a => a.data)
  assert.deepEqual(await front(tracks[0]), [red])
  assert.deepEqual(await front(tracks[2]), [green])
  assert.equal(getTrackByPath(getDb(), tracks[2])!.has_cover_art, 1)

  // Every track has art now: nothing is downloaded
  asked.length = 0
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: tracks, releaseId: RID } })).json(),
    { added: [], had: tracks, source: null, notFound: false })
  assert.equal(asked.length, 0)

  // The archive has nothing for the release
  const bare = await flacFile(join(env.library, 'Mixed', 'Bare', '01.flac'))
  found = false
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: [bare], releaseId: RID } })).json(),
    { added: [], had: [], source: null, notFound: true })
})

test('POST /api/art/fetch-missing does nothing when the setting is off', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const bare = await flacFile(join(env.library, 'Mixed', 'Off', '01.flac'))
  await writeConfig({ ...(await readConfig()), fetchArtOnAccept: false })
  try {
    let asked = 0
    const app = await routeApp(artRoutes, { fetchCoverArt: async () => { asked++; return null } })
    assert.deepEqual((await app.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: [bare], releaseId: RID } })).json(),
      { added: [], had: [], source: null, notFound: false, off: true })
    assert.equal(asked, 0)
  } finally {
    await writeConfig({ ...(await readConfig()), fetchArtOnAccept: true })
  }
})

// --- Data safety: onlyMissing never replaces art it could not see -------------

test('POST /api/art/embed with onlyMissing keeps an existing M4A cover when asked for type 0', async t => {
  if (!(await canTagFlac()) || !(await hasBin(BINS.AtomicParsley))) return t.skip('needs ffmpeg and AtomicParsley')
  const { mkdir } = await import('node:fs/promises')
  const dir = join(env.library, 'M4A', 'Other type')
  await mkdir(dir, { recursive: true })
  const m4a = join(dir, '01.m4a')
  await makeSilentM4a(m4a)
  const red = await colour('red', 'red')
  await addEmbeddedArt(m4a, red, 'image/png', 3, BINS)
  const blue = await colour('blue', 'blue')
  const app = await routeApp(artRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [m4a], data: blue.toString('base64'), mimeType: 'image/png', pictureType: 0, onlyMissing: true } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().skipped, [m4a])
  assert.deepEqual((await extractAllArt(m4a, BINS)).map(a => a.data), [red])
})

test('POST /api/art/embed with onlyMissing skips and reports a file whose pictures cannot be read', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { mkdir } = await import('node:fs/promises')
  const dir = join(env.library, 'Unreadable', 'Album')
  await mkdir(dir, { recursive: true })
  const bad = join(dir, '01.ogg')
  await writeFile(bad, 'not an ogg file')
  const good = await flacFile(join(dir, '02.flac'))
  const app = await routeApp(artRoutes)
  const res = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [bad, good], data: png.toString('base64'), mimeType: 'image/png', onlyMissing: true } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.deepEqual(body.embedded, [good])
  assert.deepEqual(body.skipped, [])
  assert.equal(body.unreadable.length, 1)
  assert.equal(body.unreadable[0].path, bad)
  assert.equal(await readFile(bad, 'utf8'), 'not an ogg file', 'the file is not written')
})

test('POST /api/art/embed with onlyMissing checks inside the file lock: two at once add one picture', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const track = await flacFile(join(env.library, 'Race', 'Album', '01.flac'))
  const red = await colour('red', 'red')
  const blue = await colour('blue', 'blue')
  const app = await routeApp(artRoutes)
  const embed = (img: Buffer) => app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [track], data: img.toString('base64'), mimeType: 'image/png', onlyMissing: true } })
  const [a, b] = await Promise.all([embed(red), embed(blue)])
  // Either request may take the lock first: one embeds, the other then sees its picture
  const [won, lost, image] = a.json().embedded.length ? [a, b, red] : [b, a, blue]
  assert.deepEqual(won.json(), { embedded: [track], skipped: [] })
  assert.deepEqual(lost.json(), { embedded: [], skipped: [track] })
  assert.deepEqual((await extractAllArt(track, BINS)).map(x => x.data), [image])
})

test('POST /api/art/search: releases found by artist and album, with their archive images, best fit first', async () => {
  const searched: string[] = []
  const listed: string[] = []
  const rel = (id: string, date: string, totalTracks: number, score: number) => ({
    id, title: 'Album', artist: 'Artist', date, country: 'US', format: 'CD', totalTracks, status: 'Official', score, disambiguation: null, releaseGroupId: GID,
  })
  const NOART = '00000000-2222-3333-4444-555555555555'
  const app = await routeApp(artRoutes, {
    musicbrainz: {
      searchReleases: async (artist: string, album: string) => { searched.push(`${artist}/${album}`); return [rel(OTHER, '2000', 4, 100), rel(NOART, '2002', 14, 100), rel(RID, '2002', 14, 90)] },
      getRecording: async () => { throw new Error('unused') },
      getRelease: async () => { throw new Error('unused') },
    },
    listCoverArt: async (kind, id) => {
      listed.push(`${kind}:${id}`)
      return id === NOART || kind === 'release-group' ? null : { releaseId: id, images: [{ imageId: '5', types: ['Front'], front: true, comment: '', pictureType: 3 }] }
    },
  })
  const res = await app.inject({ method: 'POST', url: '/api/art/search', payload: { artist: 'Artist', album: 'Album', year: '2002', trackCount: 14 } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.deepEqual(searched, ['Artist/Album'])
  // Only the archive is asked about each release; a release without art is left out
  assert.deepEqual(listed.sort(), [`release-group:${GID}`, `release:${NOART}`, `release:${OTHER}`, `release:${RID}`].sort())
  // Same track count and year first, then the others
  assert.deepEqual(body.releases.map((r: { id: string }) => r.id), [RID, OTHER])
  assert.equal(body.releases[0].images[0].thumbUrl, `/api/art/caa?release=${RID}&image=5&size=250`)
  assert.equal(body.releases[0].releaseGroupId, GID)
  assert.equal(body.searched, 3)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/search', payload: {} })), /artist or album required/)
})

test('POST /api/art/search: a release without art of its own offers its release group\'s, once per group', async () => {
  const NOART = '00000000-2222-3333-4444-555555555555'
  const NOART2 = '00000000-3333-3333-4444-555555555555'
  const listed: string[] = []
  const rel = (id: string) => ({ id, title: 'Album', artist: 'Artist', date: '2002', country: 'US', format: 'CD', totalTracks: 14, status: 'Official', score: 100, disambiguation: null, releaseGroupId: GID })
  const app = await routeApp(artRoutes, {
    musicbrainz: {
      searchReleases: async () => [rel(NOART), rel(NOART2)],
      getRecording: async () => { throw new Error('unused') },
      getRelease: async () => { throw new Error('unused') },
    },
    listCoverArt: async (kind, id) => {
      listed.push(`${kind}:${id}`)
      return kind === 'release-group' ? { releaseId: OTHER, images: [{ imageId: '9', types: ['Front'], front: true, comment: '', pictureType: 3 }] } : null
    },
  })
  const body = (await app.inject({ method: 'POST', url: '/api/art/search', payload: { artist: 'Artist', album: 'Album' } })).json()
  assert.equal(body.releases.length, 1)
  assert.equal(body.releases[0].id, NOART)
  assert.equal(body.releases[0].artFrom, 'release-group')
  assert.equal(body.releases[0].images[0].thumbUrl, `/api/art/caa?release=${OTHER}&image=9&size=250`)
  assert.equal(body.releases[0].imageReleaseId, OTHER)
  assert.deepEqual(listed, [`release:${NOART}`, `release-group:${GID}`, `release:${NOART2}`])
})

test('POST /api/art/search: a MusicBrainz failure is a 502', async () => {
  const app = await routeApp(artRoutes, {
    musicbrainz: {
      searchReleases: async () => { throw new Error('down') },
      getRecording: async () => { throw new Error('unused') },
      getRelease: async () => { throw new Error('unused') },
    },
  })
  const res = await app.inject({ method: 'POST', url: '/api/art/search', payload: { artist: 'A', album: 'B' } })
  assert.equal(res.statusCode, 502)
})

// --- Edition words, and Apple iTunes as an art source -------------------------

const mbStub = (searchReleases: (artist: string, album: string) => Promise<unknown[]>, getRelease: (id: string) => Promise<unknown> = async () => { throw new Error('unused') }) => ({
  searchReleases, getRecording: async () => { throw new Error('unused') }, getRelease,
}) as unknown as import('../musicbrainz.js').MusicBrainzRouteDeps['musicbrainz']

test('POST /api/art/search: nothing found, so it searches again without the edition words', async () => {
  const searched: string[] = []
  const rel = { id: RID, title: 'The Singles', artist: 'The Clash', date: '2006', country: 'GB', format: 'CD', totalTracks: 19, status: 'Official', score: 100, disambiguation: null, releaseGroupId: GID }
  const app = await routeApp(artRoutes, {
    musicbrainz: mbStub(async (artist, album) => { searched.push(`${artist}/${album}`); return album === 'The Singles' ? [rel] : [] }),
    listCoverArt: async (_kind, id) => ({ releaseId: id, images: [{ imageId: '5', types: ['Front'], front: true, comment: '', pictureType: 3 }] }),
  })
  const body = (await app.inject({ method: 'POST', url: '/api/art/search', payload: { artist: 'The Clash', album: 'The Singles (Boxset)' } })).json()
  assert.deepEqual(searched, ['The Clash/The Singles (Boxset)', 'The Clash/The Singles'])
  assert.equal(body.retriedAs, 'The Singles')
  assert.deepEqual(body.releases.map((r: { id: string }) => r.id), [RID])
})

test('POST /api/art/search: no second search when the first finds art, or the title has no edition words', async () => {
  const searched: string[] = []
  const rel = { id: RID, title: 'Abbey Road', artist: 'The Beatles', date: '2009', country: 'GB', format: 'CD', totalTracks: 17, status: 'Official', score: 100, disambiguation: null, releaseGroupId: GID }
  const app = await routeApp(artRoutes, {
    musicbrainz: mbStub(async (artist, album) => { searched.push(album); return album.startsWith('Abbey') ? [rel] : [] }),
    listCoverArt: async (_kind, id) => ({ releaseId: id, images: [{ imageId: '5', types: ['Front'], front: true, comment: '', pictureType: 3 }] }),
  })
  const found = (await app.inject({ method: 'POST', url: '/api/art/search', payload: { artist: 'The Beatles', album: 'Abbey Road (Remastered 2009)' } })).json()
  assert.equal(found.retriedAs, undefined)
  assert.equal(found.releases.length, 1)
  await app.inject({ method: 'POST', url: '/api/art/search', payload: { artist: 'X', album: 'Plain' } })
  assert.deepEqual(searched, ['Abbey Road (Remastered 2009)', 'Plain'])
})

const ART100 = 'https://is1-ssl.mzstatic.com/image/thumb/Music/aa/100x100bb.jpg'
const itAlbum = (collectionId: number, match: 'upc' | 'keyword', over: Record<string, unknown> = {}) => ({
  collectionId, title: 'Album', artist: 'Artist', year: '2002', trackCount: 3, country: 'USA', artworkUrl100: ART100.replace('aa', `a${collectionId}`), viewUrl: null, match, ...over,
})

/** A fake iTunes client that records what was asked. */
function fakeITunes(opts: { upc?: ReturnType<typeof itAlbum> | null; keyword?: ReturnType<typeof itAlbum>[]; image?: Buffer } = {}) {
  const calls: string[] = []
  return {
    calls,
    itunes: {
      lookupUpc: async (upc: string, country: string) => { calls.push(`upc:${upc}:${country}`); return opts.upc ?? null },
      search: async (artist: string, album: string, country: string) => { calls.push(`search:${artist}/${album}:${country}`); return opts.keyword ?? [] },
      fetchArtwork: async (url: string, size: string) => {
        calls.push(`art:${size}`)
        return opts.image ? { data: opts.image, mimeType: 'image/png', size: size === 'thumb' ? 100 : 3000, url } : null
      },
    },
  }
}

async function withITunes<T>(on: boolean, fn: () => Promise<T>, country = 'US'): Promise<T> {
  const before = await readConfig()
  await writeConfig({ ...before, itunesArt: on, itunesCountry: country })
  try { return await fn() } finally { await writeConfig({ ...(await readConfig()), itunesArt: false, itunesCountry: 'US' }) }
}

test('POST /api/art/itunes: off by default, and Apple is not asked', async () => {
  const fake = fakeITunes({ keyword: [itAlbum(1, 'keyword')] })
  const app = await routeApp(artRoutes, { itunes: fake.itunes })
  const res = await app.inject({ method: 'POST', url: '/api/art/itunes', payload: { artist: 'Artist', album: 'Album', barcode: '0602527290444' } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { enabled: false, albums: [] })
  assert.deepEqual(fake.calls, [])
  // The image proxy is off too
  assert.equal((await app.inject({ url: `/api/art/itunes/image?url=${encodeURIComponent(ART100)}&size=thumb` })).statusCode, 404)
})

test('POST /api/art/itunes: the barcode match first (exact), then keyword candidates, without duplicates', async () => {
  await withITunes(true, async () => {
    const fake = fakeITunes({ upc: itAlbum(7, 'upc'), keyword: [itAlbum(7, 'keyword'), itAlbum(8, 'keyword', { title: 'Album (Deluxe)' })] })
    const app = await routeApp(artRoutes, { itunes: fake.itunes })
    const body = (await app.inject({ method: 'POST', url: '/api/art/itunes', payload: { artist: 'Artist', album: 'Album', barcode: '0602527290444', year: '2002', trackCount: 3 } })).json()
    assert.equal(body.enabled, true)
    assert.equal(body.country, 'GB')
    assert.deepEqual(body.albums.map((a: { collectionId: number; exact: boolean }) => [a.collectionId, a.exact]), [[7, true], [8, false]])
    assert.equal(body.albums[0].thumbUrl, `/api/art/itunes/image?url=${encodeURIComponent(itAlbum(7, 'upc').artworkUrl100)}&size=thumb`)
    assert.deepEqual(fake.calls, ['upc:0602527290444:GB', 'search:Artist/Album:GB'])
  }, 'GB')
})

test('POST /api/art/itunes: without a barcode tag, the release\'s barcode from MusicBrainz', async () => {
  await withITunes(true, async () => {
    const fake = fakeITunes({ upc: itAlbum(7, 'upc') })
    const app = await routeApp(artRoutes, {
      itunes: fake.itunes,
      musicbrainz: mbStub(async () => [], async id => ({ id, barcode: '5052946153024' })),
    })
    const body = (await app.inject({ method: 'POST', url: '/api/art/itunes', payload: { artist: 'Artist', album: 'Album', releaseId: RID } })).json()
    assert.equal(body.albums[0].exact, true)
    assert.equal(fake.calls[0], 'upc:5052946153024:US')
  })
})

test('POST /api/art/itunes: an Apple failure is a 502', async () => {
  await withITunes(true, async () => {
    const app = await routeApp(artRoutes, {
      itunes: { ...fakeITunes().itunes, search: async () => { throw new Error('iTunes Search API returned 429') } },
    })
    const res = await app.inject({ method: 'POST', url: '/api/art/itunes', payload: { artist: 'Artist', album: 'Album' } })
    assert.equal(res.statusCode, 502)
    assert.match(res.json().error, /iTunes/)
  })
})

test('GET /api/art/itunes/image: Apple artwork URLs only, at the asked size', async () => {
  await withITunes(true, async () => {
    const img = Buffer.from('png-bytes')
    const fake = fakeITunes({ image: img })
    const app = await routeApp(artRoutes, { itunes: fake.itunes })
    const res = await app.inject({ url: `/api/art/itunes/image?url=${encodeURIComponent(ART100)}&size=original` })
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['content-type'], 'image/png')
    assert.equal(res.headers['x-image-size'], '3000')
    assert.deepEqual(res.rawPayload, img)
    assert.deepEqual(fake.calls, ['art:original'])
    for (const bad of ['http://is1-ssl.mzstatic.com/x/100x100bb.jpg', 'https://169.254.169.254/latest/meta-data', 'https://evil.example/100x100bb.jpg', 'https://is1-ssl.mzstatic.com.evil.example/a.jpg']) {
      assert.equal((await app.inject({ url: `/api/art/itunes/image?url=${encodeURIComponent(bad)}&size=thumb` })).statusCode, 400, bad)
    }
    assert.match(badRequest(await app.inject({ url: `/api/art/itunes/image?url=${encodeURIComponent(ART100)}&size=huge` })), /size/)
    const none = await routeApp(artRoutes, { itunes: fakeITunes().itunes })
    assert.equal((await none.inject({ url: `/api/art/itunes/image?url=${encodeURIComponent(ART100)}&size=thumb` })).statusCode, 404)
  })
})

test('POST /api/art/fetch-missing: with iTunes on, the barcode match fills in when the archive has nothing; keywords are never used', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const bare = await flacFile(join(env.library, 'ITunes', 'Exact', '01.flac'))
  const green = await colour('green', 'green')
  await withITunes(true, async () => {
    const fake = fakeITunes({ upc: itAlbum(7, 'upc'), keyword: [itAlbum(8, 'keyword')], image: green })
    const app = await routeApp(artRoutes, {
      fetchCoverArt: async () => null, itunes: fake.itunes,
      musicbrainz: mbStub(async () => { throw new Error('no keyword search') }, async id => ({ id, barcode: '0602527290444' })),
    })
    const res = await app.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: [bare], releaseId: RID } })
    assert.deepEqual(res.json(), { added: [bare], had: [], source: 'itunes', notFound: false })
    assert.deepEqual(fake.calls, ['upc:0602527290444:US', 'art:1200'])
    assert.deepEqual((await extractAllArt(bare, BINS)).map(a => a.data), [green])
  })
})

test('POST /api/art/fetch-missing: no barcode, or iTunes off, means not found; never a keyword match', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const bare = await flacFile(join(env.library, 'ITunes', 'NoUpc', '01.flac'))
  const fake = fakeITunes({ upc: itAlbum(7, 'upc'), keyword: [itAlbum(8, 'keyword')], image: Buffer.from('x') })
  const deps = {
    fetchCoverArt: async () => null, itunes: fake.itunes,
    musicbrainz: mbStub(async () => { throw new Error('no keyword search') }, async (id: string) => ({ id, barcode: null })),
  }
  await withITunes(true, async () => {
    const app = await routeApp(artRoutes, deps)
    assert.deepEqual((await app.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: [bare], releaseId: RID } })).json(),
      { added: [], had: [], source: null, notFound: true })
  })
  const off = await routeApp(artRoutes, { ...deps, musicbrainz: mbStub(async () => [], async id => ({ id, barcode: '0602527290444' })) })
  assert.deepEqual((await off.inject({ method: 'POST', url: '/api/art/fetch-missing', payload: { trackPaths: [bare], releaseId: RID } })).json(),
    { added: [], had: [], source: null, notFound: true })
  assert.ok(!fake.calls.some(c => c.startsWith('search:')), 'no keyword search')
  assert.ok(!fake.calls.some(c => c.startsWith('upc:')), 'no barcode lookup without a barcode or with iTunes off')
})

test('POST /api/art/embed logs where the image came from', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const track = await flacFile(join(env.library, 'ITunes', 'Logged', '01.flac'))
  const logged: Array<{ message: string; details?: unknown }> = []
  const { log } = await import('../../eventLog.js')
  const app = await routeApp(artRoutes, { log: { ...log, info: (_s: string, message: string, extra?: { details?: unknown }) => { logged.push({ message, details: extra?.details }) } } as typeof log })
  const source = { kind: 'itunes', url: 'https://is1-ssl.mzstatic.com/image/thumb/Music/aa/3000x3000bb.jpg' }
  const res = await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [track], data: (await colour('red', 'red')).toString('base64'), mimeType: 'image/png', source } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual((logged.find(l => l.message.startsWith('Cover art embedded'))?.details as { source?: unknown })?.source, source)
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/embed', payload: { trackPaths: [track], data: 'eA==', mimeType: 'image/png', source: { kind: 'ftp' } } })), /source/)
})

// --- The Artwork panel: every image an album has ------------------------------

test('POST /api/art/inventory: embedded pictures grouped by type, description and image; folder and Scans images; unreadable tracks', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { mkdir } = await import('node:fs/promises')
  const dir = join(env.library, 'Inventory', 'Album')
  const tracks = [
    await flacFile(join(dir, '01.flac'), { album: 'Album' }),
    await flacFile(join(dir, '02.flac'), { album: 'Album' }),
    await flacFile(join(dir, '03.flac'), { album: 'Album' }),
  ]
  const red = await colour('red', 'red')
  const blueFile = join(env.dir, 'blue-16x8.png')
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=16x8', '-frames:v', '1', blueFile])
  const blue = await readFile(blueFile)
  const redFile = join(env.dir, 'red.png')
  for (const p of tracks) await addEmbeddedArt(p, red, 'image/png', 3, BINS)
  // A back cover described "Inlay" in two tracks, without a description in the third
  for (const p of tracks.slice(0, 2)) await execFileP(BINS.metaflac, [`--import-picture-from=4|image/png|Inlay||${blueFile}`, p])
  await execFileP(BINS.metaflac, [`--import-picture-from=4|image/png|||${blueFile}`, tracks[2]])
  // The front cover's image again, as "Other" described scan2, in one track
  await execFileP(BINS.metaflac, [`--import-picture-from=0|image/png|scan2||${redFile}`, tracks[0]])
  const bad = join(dir, '04.ogg')
  await writeFile(bad, 'not an ogg file')

  await writeFile(join(dir, 'cover.png'), red)
  await execFileP(BINS.ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=green:s=24x12', '-frames:v', '1', join(dir, 'back.jpg')])
  await writeFile(join(dir, 'notes.txt'), 'not an image')
  await mkdir(join(dir, 'Scans'))
  await writeFile(join(dir, 'Scans', 'booklet 1.png'), blue)

  const app = await routeApp(artRoutes)
  const before = await Promise.all(tracks.map(p => readFile(p)))
  const res = await app.inject({ method: 'POST', url: '/api/art/inventory', payload: { trackPaths: [...tracks, bad] } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.total, 4)

  type Entry = { pictureType: number; pictureTypeLabel: string; description: string; paths: string[]; count: number; width: number; height: number; size: number; mimeType: string; url: string }
  const rows = body.embedded.map((e: Entry) => [e.pictureTypeLabel, e.description, e.paths, e.count, `${e.width}x${e.height}`])
  assert.deepEqual(rows, [
    ['Front cover', '', tracks, 3, '8x8'],
    ['Back cover', '', [tracks[2]], 1, '16x8'],
    ['Back cover', 'Inlay', tracks.slice(0, 2), 2, '16x8'],
    ['Other', 'scan2', [tracks[0]], 1, '8x8'],
  ])
  const front: Entry = body.embedded[0]
  assert.equal(front.pictureType, 3)
  assert.equal(front.mimeType, 'image/png')
  assert.equal(front.size, red.length)
  // Each URL serves that picture
  const inlay: Entry = body.embedded[2]
  assert.deepEqual((await app.inject({ url: inlay.url })).rawPayload, blue)
  assert.deepEqual((await app.inject({ url: body.embedded[3].url })).rawPayload, red)

  assert.equal(body.unreadable.length, 1)
  assert.equal(body.unreadable[0].path, bad)
  assert.match(body.unreadable[0].error, /Could not read the pictures in 04\.ogg/)

  type FolderEntry = { name: string; filePath: string; mimeType: string; width: number; height: number; size: number; isCover: boolean; url: string }
  assert.deepEqual(body.folder.map((f: FolderEntry) => [f.name, f.mimeType, `${f.width}x${f.height}`, f.isCover]), [
    ['back.jpg', 'image/jpeg', '24x12', false],
    ['cover.png', 'image/png', '8x8', true],
    ['Scans/booklet 1.png', 'image/png', '16x8', false],
  ])
  const booklet: FolderEntry = body.folder[2]
  assert.equal(booklet.filePath, join(dir, 'Scans', 'booklet 1.png'))
  assert.equal(booklet.size, blue.length)
  assert.deepEqual((await app.inject({ url: booklet.url })).rawPayload, blue)
  assert.equal(body.folderImageCountsAsCover, false)

  // Read only: no file changed
  assert.deepEqual(await Promise.all(tracks.map(p => readFile(p))), before)
})

test('POST /api/art/inventory: one track; the setting that counts folder covers; paths outside the library refused', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const dir = join(env.library, 'Inventory', 'Single')
  const track = await flacFile(join(dir, '01.flac'), { album: 'Single' })
  await writeFile(join(dir, 'Single.png'), png)
  await writeConfig({ ...(await readConfig()), folderImageCountsAsCover: true })
  try {
    const app = await routeApp(artRoutes)
    const body = (await app.inject({ method: 'POST', url: '/api/art/inventory', payload: { trackPaths: [track] } })).json()
    assert.deepEqual(body.embedded, [])
    assert.equal(body.total, 1)
    // An image named after the album is the folder cover
    assert.deepEqual(body.folder.map((f: { name: string; isCover: boolean }) => [f.name, f.isCover]), [['Single.png', true]])
    assert.equal(body.folderImageCountsAsCover, true)
    assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/art/inventory', payload: { trackPaths: [] } })), /trackPaths must NOT have fewer than 1 items/)
    assert.equal((await app.inject({ method: 'POST', url: '/api/art/inventory', payload: { trackPaths: ['/etc/passwd'] } })).statusCode, 403)
  } finally {
    await writeConfig({ ...(await readConfig()), folderImageCountsAsCover: false })
  }
})

test('POST /api/art/inventory: tracks in disc subfolders also list the parent folder and its art subfolders', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const { mkdir } = await import('node:fs/promises')
  const album = join(env.library, 'Inventory', 'Two Discs')
  const tracks = [
    await flacFile(join(album, 'CD1', '01.flac'), { album: 'Two Discs' }),
    await flacFile(join(album, 'Disc 2', '01.flac'), { album: 'Two Discs' }),
  ]
  await writeFile(join(album, 'cover.png'), png)
  await mkdir(join(album, 'scans'))
  await writeFile(join(album, 'scans', 'back.png'), png)
  await writeFile(join(album, 'CD1', 'disc.png'), png)
  const app = await routeApp(artRoutes)
  const body = (await app.inject({ method: 'POST', url: '/api/art/inventory', payload: { trackPaths: tracks } })).json()
  assert.deepEqual(body.folder.map((f: { name: string; isCover: boolean }) => [f.name, f.isCover]), [
    ['cover.png', true],
    ['scans/back.png', false],
    ['CD1/disc.png', false],
  ])

  // Not every folder is a disc folder: the parent is not listed
  const other = join(env.library, 'Inventory', 'Mixed Folders')
  const mixed = [
    await flacFile(join(other, 'CD1', '01.flac'), { album: 'Mixed Folders' }),
    await flacFile(join(other, 'Bonus', '01.flac'), { album: 'Mixed Folders' }),
  ]
  await writeFile(join(other, 'cover.png'), png)
  const none = (await app.inject({ method: 'POST', url: '/api/art/inventory', payload: { trackPaths: mixed } })).json()
  assert.deepEqual(none.folder, [])
})

import { test, expect } from '@playwright/test'

// Embedding a cover into an album's tracks is one request: the image is sent
// once and the server writes the files one at a time as a job, whose
// progress comes over the shared job stream. The archive is answered here.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const FOUND = '55555555-5555-5555-5555-555555555555'
const search = {
  searched: 1,
  releases: [{
    id: FOUND, title: 'Embed Album', artist: 'Band 5', date: '2005-01-01', country: 'GB', format: 'CD', totalTracks: 3,
    releaseGroupId: null, disambiguation: null, artFrom: 'release', imageReleaseId: FOUND,
    images: [{ imageId: '9', types: ['Front'], front: true, comment: '', pictureType: 3, thumbUrl: `/api/art/caa?release=${FOUND}&image=9&size=250` }],
  }],
}

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

/** Starts an art job through the API and waits for it to finish. */
async function runJob(request, url, data) {
  const res = await request.post(url, { data })
  expect(res.status()).toBe(202)
  const { jobId } = await res.json()
  await expect.poll(async () => (await (await request.get(`/api/jobs/${jobId}`)).json()).status).toBe('done')
}

test('the cover goes up once and the server embeds it in every track', async ({ page, request }) => {
  await page.route('**/api/art/search', r => r.fulfill({ json: search }))
  await page.route('**/api/art/caa?*', r => r.fulfill({ body: PNG, contentType: 'image/png' }))
  const writes = []
  page.on('request', r => { if (/\/api\/art\/(embed|remove)/.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname}`) })

  await page.goto('/tree?artist=Band%205&album=Embed%20Album')
  await page.getByRole('button', { name: 'Cover art missing Add cover art' }).click()
  const panel = page.getByRole('region', { name: /^Use Cover Art Archive/ })
  await expect(panel.getByTestId('art-preview-size')).toContainText('1×1')
  await panel.getByRole('button', { name: 'Add to 3 tracks without art' }).click()
  await expect(page.getByText('Front cover added to 3 tracks').first()).toBeVisible()
  expect(writes).toEqual(['POST /api/art/embed-job'])

  // Every track of the album has the front cover now
  const { tracks } = await (await request.get('/api/library/tracks?search=Embed%20Album')).json()
  const paths = tracks.filter(t => t.album === 'Embed Album').map(t => t.path)
  const art = await (await request.post('/api/art/album', { data: { trackPaths: paths, pictureType: 3 } })).json()
  expect(art.tracks.map(t => t.has)).toEqual([true, true, true])
  // Take the art out again, so the album is the same for the next browser
  await runJob(request, '/api/art/remove-job', { trackPaths: paths })
})

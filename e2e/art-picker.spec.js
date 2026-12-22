import { test, expect } from '@playwright/test'

// The art step pre-selects the best online match and shows it with its
// source, pixel size and warnings. "Show more options" lists every candidate
// by source (Cover Art Archive releases, Apple iTunes) so another edition can
// be picked. No online service is called: the art routes are answered here.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const FOUND = '33333333-3333-3333-3333-333333333333'
const search = {
  searched: 1,
  releases: [{
    id: FOUND, title: 'Album 3', artist: 'Band 3', date: '2003-05-01', country: 'GB', format: 'CD', totalTracks: 6,
    releaseGroupId: null, disambiguation: null, artFrom: 'release', imageReleaseId: FOUND,
    images: [{ imageId: '5', types: ['Front'], front: true, comment: '', pictureType: 3, thumbUrl: `/api/art/caa?release=${FOUND}&image=5&size=250` }],
  }],
}
const itunes = {
  enabled: true, country: 'US',
  albums: [{
    collectionId: 77, title: 'Album 3 (Deluxe Edition)', artist: 'Band 3', year: '2013', trackCount: 9, country: 'USA', match: 'keyword', exact: false,
    artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg', viewUrl: null,
    thumbUrl: '/api/art/itunes/image?url=x&size=thumb',
  }],
}

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

test('the best match is pre-selected; Show more options lists the other sources', async ({ page }) => {
  await page.route('**/api/settings', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), itunesArt: true } })
  })
  await page.route('**/api/art/search', r => r.fulfill({ json: search }))
  await page.route('**/api/art/itunes', r => r.fulfill({ json: itunes }))
  await page.route('**/api/art/itunes/image?*', r => r.fulfill({ body: PNG, contentType: 'image/png' }))
  await page.route('**/api/art/caa?*', r => r.fulfill({ body: PNG, contentType: 'image/png' }))

  await page.goto('/tree?artist=Band%203&album=Album%203')
  await page.getByRole('button', { name: 'Cover art missing Add cover art' }).click()

  // The archive's release found by artist and album beats Apple's keyword match
  const best = page.getByTestId('art-best')
  await expect(best).toContainText('Cover Art Archive · found by artist and album')
  await expect(best).toContainText('Album 3 · Band 3 · 2003 · GB · CD · 6 tracks')
  await expect(best).toContainText('Not an exact match')
  // Pre-selected: its panel is open, with the pixel size and the warnings
  const panel = page.getByRole('region', { name: /^Use Cover Art Archive/ })
  await expect(panel.getByTestId('art-preview-size')).toContainText('1×1')
  await expect(panel.getByRole('note').filter({ hasText: 'Smaller than 1200 px' })).toBeVisible()

  // The other sources wait behind Show more options
  await expect(page.getByText('Apple iTunes', { exact: true })).toHaveCount(0)
  const more = page.getByRole('button', { name: /^Show more options/ })
  await expect(more).toHaveText('Show more options (2 online)')
  await more.click()
  await expect(page.getByRole('button', { name: 'Show fewer options' })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('Found by artist and album', { exact: true })).toBeVisible()
  const apple = page.locator('section').filter({ has: page.getByText('Apple iTunes', { exact: true }) })
  await expect(apple).toContainText('Album 3 (Deluxe Edition) · Band 3 · 2013 · USA · 9 tracks')

  // Picking the iTunes edition instead
  await apple.getByRole('button', { name: /^Choose / }).click()
  await expect(page.getByRole('region', { name: 'Use Apple iTunes: Album 3 (Deluxe Edition)' })).toBeVisible()
})

import { test, expect } from '@playwright/test'

// Every online art source behaves the same: all of them search when the art
// dialog opens (the "Search online for cover art when the dialog opens"
// setting), or all of them wait for Search online. Each source says where it
// is, and the best match waits for every source. Album 3 has no release IDs,
// so the Cover Art Archive is searched by artist and album. No online service
// is called: the art routes are answered here.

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

/** Answers the settings and art routes; the keyword search waits for release(). Counts the searches asked for. */
async function mock(page, { searchArtOnOpen, itunesArt = true, found = search }) {
  const asked = { search: 0, itunes: 0 }
  let release
  const gate = new Promise(r => { release = r })
  await page.route('**/api/settings', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), itunesArt, searchArtOnOpen } })
  })
  await page.route('**/api/art/search', async r => { asked.search++; await gate; await r.fulfill({ json: found }) })
  await page.route('**/api/art/itunes', r => { asked.itunes++; return r.fulfill({ json: itunes }) })
  await page.route('**/api/art/itunes/image?*', r => r.fulfill({ body: PNG, contentType: 'image/png' }))
  await page.route('**/api/art/caa?*', r => r.fulfill({ body: PNG, contentType: 'image/png' }))
  return { asked, release }
}

const open = async page => {
  await page.goto('/tree?artist=Band%203&album=Album%203')
  await page.getByRole('button', { name: 'Cover art missing Add cover art' }).click()
}

test('searching on open: every source searches at once; the best match waits for all of them', async ({ page }) => {
  const { asked, release } = await mock(page, { searchArtOnOpen: true })
  await open(page)

  // The search by artist and album runs without asking, alongside Apple
  await expect(page.getByTestId('art-best-status')).toHaveText('Searching…')
  await expect(page.getByTestId('art-status-caa')).toHaveText('Searching…')
  await expect(page.getByTestId('art-status-itunes')).toHaveText('1 image found')
  expect(asked.itunes).toBe(1)
  await expect.poll(() => asked.search).toBe(1)
  // No "not found" while a source is still searching
  await expect(page.getByText(/No online art found/)).toHaveCount(0)

  release()
  const best = page.getByTestId('art-best')
  await expect(best).toContainText('Cover Art Archive · found by artist and album')
  await expect(page.getByRole('button', { name: /^Show more options/ })).toHaveText('Show more options (2 online)')
  await page.getByRole('button', { name: /^Show more options/ }).click()
  await expect(page.getByTestId('art-status-caa')).toHaveText('1 image found')
  await expect(page.getByTestId('art-status-itunes')).toHaveText('1 image found')
  expect(asked.search).toBe(1)
})

test('not searching on open: nothing is fetched until Search online, which searches every source', async ({ page }) => {
  const { asked, release } = await mock(page, { searchArtOnOpen: false })
  release()
  await open(page)

  const status = page.getByTestId('art-best-status')
  await expect(status).toContainText('Not searched yet')
  await expect(page.getByTestId('art-status-caa')).toHaveText('Not searched yet')
  await expect(page.getByTestId('art-status-itunes')).toHaveText('Not searched yet')
  expect(asked).toEqual({ search: 0, itunes: 0 })

  await status.getByRole('button', { name: 'Search online' }).click()
  await expect(page.getByTestId('art-best')).toContainText('Cover Art Archive · found by artist and album')
  expect(asked).toEqual({ search: 1, itunes: 1 })
})

test('nothing found: each source says what it searched; Apple turned off links to Settings', async ({ page }) => {
  const { release } = await mock(page, { searchArtOnOpen: true, itunesArt: false, found: { searched: 2, releases: [] } })
  release()
  await open(page)

  await expect(page.getByTestId('art-best-status')).toHaveText('No online art found: no release IDs, and the keyword search found nothing. Use the options below.')
  await expect(page.getByTestId('art-status-caa')).toHaveText('Nothing found (searched: Band 3 – Album 3)')
  const apple = page.getByTestId('art-status-itunes')
  await expect(apple).toContainText('Turned off in Settings')
  await expect(apple.getByRole('link')).toHaveAttribute('href', '/settings')
  // Fits a phone screen
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

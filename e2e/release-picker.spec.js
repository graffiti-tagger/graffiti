import { test, expect } from '@playwright/test'

// #12: tapping a release row on a phone opened MusicBrainz in the browser,
// because the "MB" link was inside the row's label. The row now selects
// wherever it is tapped; the link is a separate button at its right edge.

const release = (id, date, tracks) => ({ id, title: 'Album 1', artist: 'Band 1', date, country: 'US', format: 'CD', trackCount: tracks, totalTracks: tracks, status: 'Official' })
const releases = [release('11111111-1111-1111-1111-111111111111', '2002-01-01', 6), release('22222222-2222-2222-2222-222222222222', '2000-01-01', 4)]

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

test('tapping a release row selects it; only the link button opens MusicBrainz', async ({ page, context }) => {
  // MusicBrainz itself is not called: the lookups are answered here
  await page.route('**/api/library/musicbrainz/lookup', r => r.fulfill({ json: { perPath: [], albumReleases: [], fileReleaseIds: [], fileReleaseGroupIds: [], totalPaths: 6 } }))
  await page.route('**/api/library/musicbrainz/search', r => r.fulfill({ json: { releases } }))
  await page.route('**/api/library/musicbrainz/preview', r => r.fulfill({ status: 500, json: { error: 'not in this test' } }))
  await context.route('https://musicbrainz.org/**', r => r.fulfill({ body: 'MusicBrainz' }))

  await page.goto('/tree?artist=Band%201&album=Album%201')
  await page.getByRole('button', { name: /^Refetch/ }).first().click()
  const rows = page.getByTestId('release-candidate')
  await expect(rows).toHaveCount(2)
  const second = rows.nth(1)

  const popups = []
  context.on('page', p => popups.push(p))

  // Tap the row away from the radio: on the year, then the empty space at the end of the text
  await second.getByText('2000').tap()
  await expect(second.getByRole('radio')).toBeChecked()
  await rows.nth(0).getByText('2002').tap()
  await expect(rows.nth(0).getByRole('radio')).toBeChecked()
  const pick = await second.locator('label').boundingBox()
  await page.touchscreen.tap(pick.x + pick.width - 4, pick.y + pick.height / 2)
  await expect(second.getByRole('radio')).toBeChecked()
  expect(popups).toHaveLength(0)

  // The link: an icon button outside the label, with a 44 px target on a phone
  const link = second.getByRole('link', { name: 'Open on MusicBrainz' })
  await expect(link).toHaveAttribute('title', 'Open on MusicBrainz')
  await expect(link).toHaveAttribute('href', `https://musicbrainz.org/release/${releases[1].id}`)
  await expect(link).not.toHaveText(/MB/)
  expect(await link.evaluate(a => !!a.closest('label'))).toBe(false)
  const lb = await link.boundingBox()
  expect(lb.width).toBeGreaterThanOrEqual(44)
  expect(lb.height).toBeGreaterThanOrEqual(44)
  // At the right edge of the row
  const rb = await second.boundingBox()
  expect(Math.abs(lb.x + lb.width - (rb.x + rb.width))).toBeLessThanOrEqual(2)

  const popup = context.waitForEvent('page')
  await link.tap()
  await expect((await popup)).toHaveURL(`https://musicbrainz.org/release/${releases[1].id}`)
  await expect(second.getByRole('radio')).toBeChecked()
})

import { test, expect } from '@playwright/test'

// The Artwork panel lists every image an album or track has, read only:
// embedded pictures by tag key with how many tracks carry each, and the
// folder's images (Scans/ too) with the folder cover marked. A thumbnail
// opens the image full size. Band 4's album is made with art (serve-backend.js).

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

const fitsScreen = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

test('album page: the Artwork section lists embedded and folder images, opens one full size', async ({ page }) => {
  await page.goto('/tree?artist=Band%204&album=Artwork%20Album')
  const toggle = page.getByRole('button', { name: 'Artwork · 2 embedded · 2 folder files' })
  // Collapsed until opened
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('list', { name: 'Embedded' })).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')

  const embedded = page.getByRole('list', { name: 'Embedded' }).getByRole('listitem').filter({ has: page.getByRole('button', { name: /full size$/ }) })
  await expect(embedded).toHaveCount(2)
  await expect(embedded.nth(0)).toContainText('Front cover')
  await expect(embedded.nth(0)).toContainText('8×8')
  await expect(embedded.nth(0)).toContainText('PNG')
  await expect(embedded.nth(0)).toContainText('3 of 3 tracks')
  await expect(embedded.nth(1)).toContainText('Back cover · Inlay')
  await expect(embedded.nth(1)).toContainText('16×8')

  // The count lists the tracks that carry the picture
  const count = embedded.nth(1).getByRole('button', { name: '2 of 3 tracks' })
  await count.click()
  await expect(count).toHaveAttribute('aria-expanded', 'true')
  const carriers = page.getByRole('list', { name: 'Tracks with Back cover · Inlay' })
  await expect(carriers.getByRole('listitem')).toHaveText(['Song 1', 'Song 2'])

  const folder = page.getByRole('list', { name: 'Folder' }).getByRole('listitem')
  await expect(folder).toHaveCount(2)
  await expect(folder.nth(0)).toContainText('cover.png')
  await expect(folder.nth(0)).toContainText('Folder cover')
  await expect(folder.nth(1)).toContainText('Scans/booklet 1.png')
  await expect(folder.nth(1)).toContainText('16×8')
  await expect(folder.nth(1)).not.toContainText('cover')
  expect(await fitsScreen(page)).toBe(true)

  // Read only: nothing to remove, embed or save
  const panel = page.getByRole('region', { name: 'Artwork' })
  await expect(panel.getByRole('button', { name: /\b(remove|delete|embed|save)\b/i })).toHaveCount(0)

  // Full size, on the screen, and closed again
  await page.getByRole('button', { name: 'View Back cover · Inlay full size' }).click()
  const view = page.getByRole('dialog', { name: 'Back cover · Inlay' })
  await expect(view).toBeVisible()
  const img = view.getByRole('img', { name: 'Back cover · Inlay' })
  await expect.poll(() => img.evaluate(el => el.naturalWidth)).toBe(16)
  const box = await view.boundingBox()
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1)
  await view.getByRole('button', { name: /Close/ }).click()
  await expect(view).toHaveCount(0)

  await page.getByRole('button', { name: 'View Scans/booklet 1.png full size' }).click()
  await expect(page.getByRole('dialog', { name: 'Scans/booklet 1.png' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('track editor: the same section for one track, without track counts', async ({ page }) => {
  await page.goto('/tree?artist=Band%204&album=Artwork%20Album')
  await page.getByRole('button', { name: /Song 3/ }).click()
  const toggle = page.getByRole('button', { name: 'Artwork · 1 embedded · 2 folder files' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  const embedded = page.getByRole('list', { name: 'Embedded' }).getByRole('listitem')
  await expect(embedded).toHaveCount(1)
  await expect(embedded).toContainText('Front cover')
  await expect(embedded).not.toContainText('tracks')
  expect(await fitsScreen(page)).toBe(true)
  await page.getByRole('button', { name: 'View Front cover full size' }).click()
  await expect(page.getByRole('dialog', { name: 'Front cover' })).toBeVisible()
})

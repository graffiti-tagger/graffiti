import { test, expect } from '@playwright/test'

// #14: on a phone the Grid showed only Title. With no explicit table width,
// browsers ignored table-layout: fixed and sized the pinned Title from its
// longest value, so it covered the screen and hid every other column.

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

const savedColumns = ['albumartist', 'artist', 'album', 'tracknumber', 'discnumber', 'title', 'date', 'genre', 'health', 'dur', 'fmt']

for (const saved of [false, true]) {
  test(`phone Grid shows several columns and scrolls sideways with Title pinned (${saved ? 'saved columns' : 'no saved state'})`, async ({ page, browserName }) => {
    await page.addInitScript(cols => {
      if (sessionStorage.getItem('e2e-init')) return
      sessionStorage.setItem('e2e-init', '1')
      localStorage.clear()
      if (cols) localStorage.setItem('gt:grid:visible', JSON.stringify(cols))
    }, saved ? savedColumns : null)
    await page.goto('/grid')
    const scroller = page.locator('.grid-scroll')
    await expect(page.getByRole('gridcell', { name: /Hear Ryan/ }).first()).toBeVisible()

    const header = name => page.locator('.grid-table thead th', { hasText: name }).first()
    const box = async name => (await header(name).boundingBox())
    const viewport = page.viewportSize()

    // Title plus at least one more column fit on screen
    const title = await box('Title')
    expect(title.x + title.width).toBeLessThan(viewport.width - 150)
    const second = await box('Album Artist')
    expect(second.x).toBeGreaterThanOrEqual(title.x + title.width - 1)
    expect(second.x).toBeLessThan(viewport.width)

    // The table is wider than the screen and scrolls sideways
    const { scrollWidth, clientWidth } = await scroller.evaluate(el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }))
    expect(scrollWidth).toBeGreaterThan(clientWidth + 200)
    const format = header('Format')
    expect((await box('Format')).x).toBeGreaterThan(viewport.width)

    // Swipe left across the rows. Chromium takes real touch events; Playwright
    // can't send a touch drag to WebKit, so there the scroller is moved directly.
    const sb = await scroller.boundingBox()
    const y = sb.y + sb.height / 2
    const distance = scrollWidth - clientWidth + 50
    if (browserName === 'chromium') {
      const cdp = await page.context().newCDPSession(page)
      const startX = viewport.width - 10
      const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x == null ? [] : [{ x, y }] })
      await touch('touchStart', startX)
      for (let i = 1; i <= 20; i++) await touch('touchMove', startX - i * 15)
      await touch('touchEnd')
      await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(200)
    }
    await scroller.evaluate((el, d) => el.scrollBy({ left: d }), distance)
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(scrollWidth - clientWidth - 20)

    // Format scrolled into view beside Title, which stayed where it was
    const fmt = await format.boundingBox()
    expect(fmt.x).toBeGreaterThanOrEqual(title.x + title.width - 1)
    expect(fmt.x + fmt.width).toBeLessThanOrEqual(viewport.width + 1)
    expect((await box('Title')).x).toBe(title.x)
  })
}

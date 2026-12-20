import { test, expect } from '@playwright/test'

// The Library names an album by album artist and album. A write that renamed
// it left the page on the old name, which said the album was missing. It now
// follows the album to its new name.

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

// Each project runs on the same library: give the band's one album this name first
async function nameAlbum(request, artist, name) {
  const q = new URLSearchParams({ artist })
  const [album] = (await (await request.get(`/api/library/tree/albums?${q}`)).json()).albums
  q.set('album', album.name)
  const tracks = (await (await request.get(`/api/library/tree/tracks?${q}`)).json()).tracks
  for (const t of tracks) {
    if (album.name !== name) expect((await request.put(`/api/tags?path=${encodeURIComponent(t.path)}`, { data: { album: name } })).ok()).toBe(true)
  }
  return tracks
}

// Other specs expect the generated names
test.afterEach(async ({ request }) => {
  for (const n of [1, 2, 3]) await nameAlbum(request, `Band ${n}`, `Album ${n}`)
})

test('renaming an album in the album editor lands on the new name', async ({ page, request }, info) => {
  const name = `Album 2 (${info.project.name})`
  await nameAlbum(request, 'Band 2', 'Album 2')
  await page.goto('/tree?artist=Band%202&album=Album%202')
  await page.getByRole('button', { name: 'Edit album tags' }).click()
  const entries = await page.evaluate(() => history.length)
  await page.getByRole('textbox', { name: 'Album', exact: true }).fill(name)
  await page.getByRole('button', { name: /^Review & save/ }).click()
  await page.getByRole('button', { name: /^Write \d+ changes?/ }).click()

  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  await expect.poll(() => new URL(page.url()).searchParams.get('album')).toBe(name)
  // Replaced, not pushed: Back leaves the Library rather than return to the old name
  expect(await page.evaluate(() => history.length)).toBe(entries)
  await expect(page.getByText('This album is no longer in the library.')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Song 6/ })).toBeVisible()
})

test('an album renamed elsewhere (the Grid) is found again', async ({ page, request }, info) => {
  await nameAlbum(request, 'Band 3', 'Album 3')
  await page.goto('/tree?artist=Band%203&album=Album%203')
  await expect(page.getByRole('button', { name: /Song 6/ })).toBeVisible()

  // Rename it behind the page's back, as a Grid edit would
  const name = `Album 3 (${info.project.name})`
  await nameAlbum(request, 'Band 3', name)

  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  await expect(page.getByText(`This album is now "${name}" by Band 3`)).toBeVisible()
  await expect(page.getByText('This album is no longer in the library.')).toHaveCount(0)
})

test('a write that says nothing of the new name (refetch, Fix) still follows the album', async ({ page, request }, info) => {
  await nameAlbum(request, 'Band 1', 'Album 1')
  await page.goto('/tree?artist=Band%201&album=Album%201')
  await expect(page.getByRole('button', { name: /Song 6/ })).toBeVisible()

  // As the release picker and Fix dialog do: write, then tell the page the library changed
  const name = `Album 1 (${info.project.name})`
  await nameAlbum(request, 'Band 1', name)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('gt:library-refresh')))

  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  await expect.poll(() => new URL(page.url()).searchParams.get('album')).toBe(name)
  await expect(page.getByText('This album is no longer in the library.')).toHaveCount(0)
})

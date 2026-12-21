import { test, expect } from '@playwright/test'

// Each issue on the Library album page has Ignore next to Fix. An album check
// is ignored on the album as a whole; the ignored issue stays on the page,
// muted, with Undo.

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

async function albumTracks(request) {
  const q = new URLSearchParams({ artist: 'Band 2', album: 'Album 2' })
  return (await (await request.get(`/api/library/tree/tracks?${q}`)).json()).tracks
}

// Six files tagged as a 5-track release: the sixth is a surplus track
async function setTotals(request, total) {
  const tracks = await albumTracks(request)
  expect(tracks.length).toBe(6)
  for (const [i, t] of tracks.entries()) {
    const n = String(i + 1)
    const res = await request.put(`/api/tags?path=${encodeURIComponent(t.path)}`, { data: { tracknumber: total ? `${n}/${total}` : n } })
    expect(res.ok()).toBe(true)
  }
  return tracks.map(t => t.path)
}

test.afterEach(async ({ request }) => {
  const paths = await setTotals(request, null)
  await request.post('/api/library/health-ignores/remove', { data: { paths, key: 'surplus_tracks' } })
})

// Whether surplus tracks counts on the album (Health and its stats)
const surplusCounts = async (request, paths) => {
  const data = await (await request.post('/api/library/health-issues', { data: { paths } })).json()
  return data.issues.some(i => i.key === 'surplus_tracks')
}

test('ignore surplus tracks on the album, then undo it', async ({ page, request }) => {
  const paths = await setTotals(request, 5)
  expect(await surplusCounts(request, paths)).toBe(true)
  await page.goto('/tree?artist=Band%202&album=Album%202')

  const health = page.getByRole('group', { name: 'Album health' })
  await expect(health.getByRole('button', { name: /^Surplus tracks/ })).toBeVisible()
  await health.getByRole('button', { name: 'Ignore Surplus tracks on Album 2…' }).click()
  const form = page.getByRole('group', { name: 'Ignore Surplus tracks on Album 2' })
  await expect(form.getByRole('checkbox', { name: /Keep ignoring it/ })).toBeChecked()
  await form.getByRole('textbox', { name: /Reason/ }).fill('Split from a box set')
  await form.getByRole('button', { name: 'Ignore', exact: true }).click()

  await expect(health.getByText('Surplus tracks · Ignored')).toBeVisible()
  await expect(health.getByRole('button', { name: /^Surplus tracks/ })).toHaveCount(0)
  expect(await surplusCounts(request, paths)).toBe(false)

  // Holds when the files change: a rescan of the album
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
  await page.reload()
  await expect(health.getByText('Surplus tracks · Ignored')).toBeVisible()

  await health.getByRole('button', { name: 'Un-ignore Surplus tracks on Album 2' }).click()
  await expect(health.getByRole('button', { name: /^Surplus tracks/ })).toBeVisible()
  expect(await surplusCounts(request, paths)).toBe(true)
})

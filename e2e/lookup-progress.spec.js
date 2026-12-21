import { test, expect } from '@playwright/test'

// The release picker's MusicBrainz lookup is a job: the dialog shows which
// track and step it is on, then the release picker once it is done. Closing
// the dialog cancels it.

const release = { id: '11111111-1111-1111-1111-111111111111', title: 'Album 1', artist: 'Band 1', date: '2002-01-01', country: 'US', format: 'CD', trackCount: 6, totalTracks: 6, status: 'Official' }
const JOB = 'lookup-e2e'
const job = over => ({ id: JOB, kind: 'lookup', label: 'MusicBrainz lookup (6 tracks)', access: 'read', unit: 'tracks', pathCount: 6, status: 'running', done: 2, total: 6, startedAt: Date.now(), finishedAt: null, cancelRequestedAt: null, ...over })
const result = { perPath: [], albumReleases: [], fileReleaseIds: [], fileReleaseGroupIds: [], totalPaths: 6 }

test.beforeAll(async ({ request }) => {
  expect((await request.post('/api/library/scan', { data: {} })).ok()).toBe(true)
})

async function mockLookup(page) {
  const state = { finished: false, cancelled: false }
  // The shared stream stays connecting, so the dialog polls the job's events
  await page.route('**/api/jobs/stream', () => new Promise(() => {}))
  await page.route('**/api/library/musicbrainz/lookup', r => r.fulfill({ status: 202, json: { jobId: JOB, job: job() } }))
  await page.route(`**/api/jobs/${JOB}/events*`, r => r.fulfill({
    json: state.finished
      ? { job: job({ status: 'done', done: 6, finishedAt: Date.now(), result }), events: [] }
      : { job: job(), events: [{ seq: 1, event: { stage: 'track', step: 'fingerprint', index: 3, total: 6, path: '/m/03.flac', name: 'Glass Onion' } }] },
  }))
  await page.route(`**/api/jobs/${JOB}/cancel`, r => { state.cancelled = true; return r.fulfill({ status: 202, json: job({ status: 'cancelling' }) }) })
  await page.route('**/api/library/musicbrainz/search', r => r.fulfill({ json: { releases: [release] } }))
  await page.route('**/api/library/musicbrainz/preview', r => r.fulfill({ status: 500, json: { error: 'not in this test' } }))
  return state
}

test('the lookup shows the track and step it is on, then the release picker', async ({ page }) => {
  const state = await mockLookup(page)
  await page.goto('/tree?artist=Band%201&album=Album%201')
  await page.getByRole('button', { name: /^Refetch/ }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Select a MusicBrainz release' })
  await expect(dialog.getByText('Fingerprinting 3 of 6 — Glass Onion')).toBeVisible()
  const bar = dialog.getByRole('progressbar')
  await expect(bar).toHaveAttribute('aria-valuenow', '2')
  await expect(bar).toHaveAttribute('aria-valuemax', '6')

  state.finished = true
  await expect(page.getByTestId('release-candidate')).toHaveCount(1)
  await expect(dialog.getByText('Fingerprinting 3 of 6')).toHaveCount(0)
})

test('closing the dialog while the lookup runs cancels it', async ({ page }) => {
  const state = await mockLookup(page)
  await page.goto('/tree?artist=Band%201&album=Album%201')
  await page.getByRole('button', { name: /^Refetch/ }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Select a MusicBrainz release' })
  await expect(dialog.getByText('Fingerprinting 3 of 6 — Glass Onion')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => state.cancelled).toBe(true)
})

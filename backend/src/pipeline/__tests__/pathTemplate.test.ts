import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig } from '../../config.js'

// A config directory of our own, so a saved config elsewhere can't change the defaults
process.env.GT_CONFIG_DIR = await mkdtemp(join(tmpdir(), 'gt-path-template-'))
import { libraryDestination } from '../promote.js'

const dest = async (pathTemplate: string, tags: Record<string, string>) =>
  libraryDestination('in.flac', tags, { ...await readConfig(), libraryPath: '/music', pathTemplate, lowercaseExtension: true, padTrackNumber: true })

const track = { albumartist: 'Joe Strummer', album: 'The 101ers Years', date: '2005', tracknumber: '1', title: "Letsagetabitarockin'" }
const DEFAULT = '%albumartist%/%album% (%date%)/[%disc%-]%tracknumber% - %title%.%extension%'

test('tracks from different discs of a multi-disc release get different paths', async () => {
  const disc1 = await dest(DEFAULT, { ...track, discnumber: '1', disctotal: '3' })
  const disc3 = await dest(DEFAULT, { ...track, discnumber: '3', disctotal: '3' })
  assert.equal(disc1, "/music/Joe Strummer/The 101ers Years (2005)/1-01 - Letsagetabitarockin'.flac")
  assert.equal(disc3, "/music/Joe Strummer/The 101ers Years (2005)/3-01 - Letsagetabitarockin'.flac")
})

test('a single-disc album has no disc number in its paths', async () => {
  assert.equal(await dest(DEFAULT, track), "/music/Joe Strummer/The 101ers Years (2005)/01 - Letsagetabitarockin'.flac")
  assert.equal(await dest(DEFAULT, { ...track, discnumber: '1', disctotal: '1' }), "/music/Joe Strummer/The 101ers Years (2005)/01 - Letsagetabitarockin'.flac")
  assert.equal(await dest(DEFAULT, { ...track, discnumber: '1/1' }), "/music/Joe Strummer/The 101ers Years (2005)/01 - Letsagetabitarockin'.flac")
})

test('%disc% reads totals in "n/m" form and the disc number without padding', async () => {
  assert.match(await dest(DEFAULT, { ...track, discnumber: '02/3' }), /\/2-01 - /)
  // No total (a file MusicBrainz did not match): disc 2 and later still show, so they never clash with disc 1
  assert.match(await dest(DEFAULT, { ...track, discnumber: '2' }), /\/2-01 - /)
  assert.match(await dest(DEFAULT, { ...track, discnumber: '1' }), /\/01 - /)
})

test('the separator is part of the template, not of %disc%', async () => {
  const tags = { ...track, discnumber: '3', disctotal: '3' }
  assert.match(await dest('[%disc%.]%tracknumber% %title%.%extension%', tags), /\/3\.01 Letsagetabitarockin'\.flac$/)
  assert.match(await dest('[%disc%]%tracknumber% %title%.%extension%', tags), /\/301 Letsagetabitarockin'\.flac$/)
  // Outside brackets, an empty %disc% is just empty (not "Unknown")
  assert.match(await dest('%disc%%tracknumber% %title%.%extension%', track), /\/01 Letsagetabitarockin'\.flac$/)
})

test('an optional part can be a folder per disc', async () => {
  const t = '%album%/[Disc %disc%/]%tracknumber% - %title%.%extension%'
  assert.equal(await dest(t, { ...track, discnumber: '3', disctotal: '3' }), "/music/The 101ers Years/Disc 3/01 - Letsagetabitarockin'.flac")
  assert.equal(await dest(t, track), "/music/The 101ers Years/01 - Letsagetabitarockin'.flac")
})

test('an optional part is dropped when any placeholder in it is empty', async () => {
  const t = '%album%[ (%date%)]/%title%.%extension%'
  assert.equal(await dest(t, track), "/music/The 101ers Years (2005)/Letsagetabitarockin'.flac")
  assert.equal(await dest(t, { ...track, date: '' }), "/music/The 101ers Years/Letsagetabitarockin'.flac")
  // Without brackets, empty placeholders still become "Unknown" as before
  assert.equal(await dest('%album% (%date%)/%title%.%extension%', { ...track, date: '' }), "/music/The 101ers Years (Unknown)/Letsagetabitarockin'.flac")
})

test('escaped brackets are kept literally', async () => {
  assert.equal(await dest('\\[%date%\\] %album%/%title%.%extension%', track), "/music/[2005] The 101ers Years/Letsagetabitarockin'.flac")
})

test('brackets inside tag values are not template syntax', async () => {
  assert.equal(await dest('%album%/%title%.%extension%', { ...track, album: '[Live] Album' }), "/music/[Live] Album/Letsagetabitarockin'.flac")
})

test('the default template separates discs', async () => {
  assert.equal((await readConfig()).pathTemplate, DEFAULT)
})

test('a saved config with the old default template is moved to the new default', async () => {
  const old = '%albumartist%/%album% (%date%)/%tracknumber% - %title%.%extension%'
  await writeFile(join(process.env.GT_CONFIG_DIR!, 'config.json'), JSON.stringify({ pathTemplate: old }))
  assert.equal((await readConfig()).pathTemplate, DEFAULT)
  // A template the user chose is kept
  const custom = '%artist%/%title%.%extension%'
  await writeFile(join(process.env.GT_CONFIG_DIR!, 'config.json'), JSON.stringify({ pathTemplate: custom }))
  assert.equal((await readConfig()).pathTemplate, custom)
})

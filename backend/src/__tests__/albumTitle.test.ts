import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withoutEdition, normalizeForMatch } from '../albumTitle.js'

test('withoutEdition drops trailing edition words in brackets and dash suffixes', () => {
  const cases: Array<[string, string]> = [
    ['The Singles (Boxset)', 'The Singles'],
    ['The Singles (Box Set)', 'The Singles'],
    ['Nevermind [Deluxe]', 'Nevermind'],
    ['Nevermind (Deluxe Edition)', 'Nevermind'],
    ['Abbey Road (Remastered 2009)', 'Abbey Road'],
    ['Abbey Road - Remastered 2009', 'Abbey Road'],
    ['Pink Moon (Expanded)', 'Pink Moon'],
    ['Up the Bracket - EP', 'Up the Bracket'],
    ['Up the Bracket EP', 'Up the Bracket'],
    ['Hey Ya! - Single', 'Hey Ya!'],
    ['Rumours (Super Deluxe) [2004 Remaster]', 'Rumours'],
    ['Blue (2011)', 'Blue'],
    ['OK Computer (OKNOTOK 1997 2017)', 'OK Computer (OKNOTOK 1997 2017)'],
  ]
  for (const [input, want] of cases) assert.equal(withoutEdition(input), want, input)
})

test('withoutEdition keeps titles that are only brackets, or have no edition words', () => {
  assert.equal(withoutEdition('(What\'s the Story) Morning Glory?'), '(What\'s the Story) Morning Glory?')
  assert.equal(withoutEdition('Live (at Leeds)'), 'Live (at Leeds)')
  assert.equal(withoutEdition('(Deluxe)'), '(Deluxe)')
  assert.equal(withoutEdition('EP'), 'EP')
  assert.equal(withoutEdition(''), '')
})

test('normalizeForMatch ignores case, accents, punctuation, "&" and edition words', () => {
  assert.equal(normalizeForMatch('Sigur Rós'), 'sigur ros')
  assert.equal(normalizeForMatch('Simon & Garfunkel'), 'simon and garfunkel')
  assert.equal(normalizeForMatch('Hey Ya! - Single'), 'hey ya')
  assert.equal(normalizeForMatch('The Singles (Remastered)'), 'the singles')
})

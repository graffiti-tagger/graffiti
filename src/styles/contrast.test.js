import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseOklchTokens, oklchToSrgb, contrastRatio, toHex } from './contrast.js'

test('oklch white and black convert to sRGB white and black', () => {
  assert.equal(toHex(oklchToSrgb([1, 0, 0])), '#ffffff')
  assert.equal(toHex(oklchToSrgb([0, 0, 0])), '#000000')
})

test('contrast of white on black is 21:1, and is symmetric', () => {
  assert.equal(contrastRatio([1, 1, 1], [0, 0, 0]), 21)
  assert.equal(contrastRatio([0, 0, 0], [1, 1, 1]), 21)
})

test('known oklch value converts to the hex the browser renders', () => {
  // Chrome renders oklch(0.42 0.015 270) as #4a4d56 (checked with axe-core).
  assert.equal(toHex(oklchToSrgb([0.42, 0.015, 270])), '#4a4d56')
})

test('parseOklchTokens reads plain tokens and skips ones with alpha', () => {
  const t = parseOklchTokens(':root { --a: oklch(0.5 0.1 200); --b: oklch(0.2 0.01 270 / 0.8); }')
  assert.deepEqual(t, { a: [0.5, 0.1, 200] })
})

const css = fs.readFileSync(new URL('./globals.css', import.meta.url), 'utf8')
const tokens = parseOklchTokens(css)
const TEXT = ['ink', 'ink-2', 'ink-3', 'ink-4', 'pink', 'green', 'cyan', 'yellow', 'orange']
const BACKGROUNDS = ['bg-0', 'bg-1', 'bg-2', 'bg-3']

for (const fg of TEXT) {
  test(`--${fg} meets WCAG AA (4.5:1) on every background token`, () => {
    for (const bg of BACKGROUNDS) {
      const r = contrastRatio(oklchToSrgb(tokens[fg]), oklchToSrgb(tokens[bg]))
      assert.ok(r >= 4.5, `--${fg} on --${bg} is ${r.toFixed(2)}:1`)
    }
  })
}

test('ink tokens keep their order from brightest to dimmest', () => {
  const L = ['ink', 'ink-2', 'ink-3', 'ink-4'].map(k => tokens[k][0])
  assert.deepEqual([...L].sort((a, b) => b - a), L)
})

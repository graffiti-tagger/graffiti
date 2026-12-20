// WCAG contrast helpers for the colour tokens in globals.css.
// Used by contrast.test.js to keep text tokens at WCAG AA (4.5:1).

// Reads `--name: oklch(L C H);` declarations from a CSS string.
// Tokens with an alpha channel are skipped: their contrast depends on what is under them.
export function parseOklchTokens(css) {
  const out = {}
  const re = /--([\w-]+):\s*oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)\s*;/g
  for (const m of css.matchAll(re)) out[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4])]
  return out
}

// OKLCH -> gamma-encoded sRGB in 0..1, clipped to gamut (as browsers do for these values).
export function oklchToSrgb([L, C, H]) {
  const h = (H * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
  return lin.map(v => {
    const c = Math.min(1, Math.max(0, v))
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  })
}

export function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(fg, bg) {
  const a = relativeLuminance(fg)
  const b = relativeLuminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

export function toHex(rgb) {
  return '#' + rgb.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('')
}

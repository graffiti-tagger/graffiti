// Secrets in the musicbrainz settings (password, acoustidUserKey). The server
// never returns them: GET gives "" plus a `<key>Set` flag. On PUT, "" keeps the
// stored value unless the flag is false, which clears it.

export const hasSecret = (mb, key) => !!mb?.[key] || !!mb?.[`${key}Set`]

// Typing replaces the stored secret. The flag is left alone so that erasing
// what was typed falls back to the stored value (or to cleared, after Clear).
export const setSecret = (mb, key, value) => ({ ...mb, [key]: value })

export const clearSecret = (mb, key) => ({ ...mb, [key]: '', [`${key}Set`]: false })

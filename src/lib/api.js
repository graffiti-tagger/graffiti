// Small fetch helpers that turn failed requests into errors the UI can show.
// Non-2xx responses and unparseable bodies throw ApiError carrying the
// server's `error` message, the HTTP status and the parsed body (for callers
// that need `errors` / `warnings`).

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

export function errorMessage(err) {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  return 'Unknown error'
}

async function request(url, opts) {
  let res
  try {
    res = await fetch(url, opts)
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new ApiError(errorMessage(err) || 'Network error', 0, null)
  }
  const text = await res.text()
  let body = null
  let parsed = true
  if (text !== '') {
    try { body = JSON.parse(text) } catch { parsed = false }
  }
  if (!res.ok) {
    const msg = (body && typeof body.error === 'string' && body.error) || `Request failed (${res.status})`
    throw new ApiError(msg, res.status, body)
  }
  if (!parsed) throw new ApiError(`Invalid response from server (${res.status})`, res.status, null)
  return body
}

export function getJSON(url, opts = {}) {
  return request(url, opts)
}

export function sendJSON(url, method, body, opts = {}) {
  const init = { ...opts, method, headers: { ...(opts.headers || {}) } }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return request(url, init)
}

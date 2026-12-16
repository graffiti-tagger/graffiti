import { useEffect, useState } from 'react'

// Release numbers get a "v" prefix ("0.2.1" -> "v0.2.1"); branch builds
// ("main-79d8b1b") and "dev" are shown as they are.
export function formatVersion(version) {
  if (!version) return ''
  return /^\d/.test(version) ? `v${version}` : version
}

// Fetched once per page load and shared by every component that asks.
let versionPromise = null

function loadVersion() {
  if (!versionPromise) {
    versionPromise = fetch('/api/version')
      .then(r => (r.ok ? r.json() : null))
      .then(d => d?.version ?? null)
      .catch(() => null)
  }
  return versionPromise
}

export function useAppVersion() {
  const [version, setVersion] = useState(null)
  useEffect(() => {
    let alive = true
    loadVersion().then(v => { if (alive) setVersion(v) })
    return () => { alive = false }
  }, [])
  return formatVersion(version)
}

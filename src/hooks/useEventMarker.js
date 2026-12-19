import React from 'react'
import { lastSeenEventId, markerTone } from '../data/events.js'

// 'error' or 'warn' when errors or warnings were logged since the user last
// opened the event log, otherwise null
export function useEventMarker() {
  const [tone, setTone] = React.useState(null)
  React.useEffect(() => {
    let cancelled = false
    const check = () => fetch(`/api/events/summary?after=${lastSeenEventId()}`)
      .then(r => r.json()).then(s => { if (!cancelled) setTone(markerTone(s)) }).catch(() => {})
    check()
    const id = setInterval(check, 30_000)
    window.addEventListener('gt:events-seen', check)
    return () => { cancelled = true; clearInterval(id); window.removeEventListener('gt:events-seen', check) }
  }, [])
  return tone
}

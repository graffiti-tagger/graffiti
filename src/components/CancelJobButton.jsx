import React from 'react'
import { cancelJob } from './jobs.js'
import { errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'

// Asks the server to stop a running job. Shows "Cancelling…" until the job
// has stopped (the parent stops rendering it, or passes cancelling). `jobId`
// may be a function that finds the job when clicked (for a job whose id the
// page doesn't have, such as a scan).
const CancelJobButton = ({ jobId, cancelling = false, label = 'Cancel', className = 'btn sm', style }) => {
  const [asked, setAsked] = React.useState(false)
  const busy = asked || cancelling
  const onClick = async () => {
    setAsked(true)
    try {
      const id = typeof jobId === 'function' ? await jobId() : jobId
      if (!id) throw new Error('The job has already finished')
      await cancelJob(id)
    } catch (e) {
      setAsked(false)
      toast(`Could not cancel: ${errorMessage(e)}`, { tone: 'error' })
    }
  }
  return (
    <button type="button" className={className} onClick={onClick} disabled={busy || !jobId} aria-live="polite" style={style}>
      {busy ? 'Cancelling…' : label}
    </button>
  )
}

export default CancelJobButton

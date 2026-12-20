import React from 'react'
import { jobClient } from '../lib/jobClient.js'

/** Every job the server knows (newest first), kept current by the shared job stream. */
export function useJobs() {
  const [jobs, setJobs] = React.useState(() => jobClient.jobs())
  React.useEffect(() => jobClient.subscribe(setJobs), [])
  return jobs
}

/** True while a job started with this tag (jobClient.run's `tag`) is running. */
export function useJobBusy(tag) {
  useJobs()
  return tag ? jobClient.busy(tag) : false
}

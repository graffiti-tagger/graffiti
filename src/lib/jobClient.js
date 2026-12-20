// Long actions run as jobs on the server (backend/src/jobs.ts). Starting one
// answers 202 with the job at once; the page then follows it on ONE shared
// event stream (GET /api/jobs/stream), whatever the number of jobs.
//
// Why: a browser opens at most 6 connections per server (HTTP/1.1). Requests
// held open for minutes (ReplayGain, one stream per job) used them all up, and
// page loads such as Settings waited behind them (#1).
import { getJSON as realGetJSON, sendJSON as realSendJSON } from './api.js'

export const isActiveJob = job => job?.status === 'running' || job?.status === 'cancelling'

/** "3 of 10 files"; the job's note while it waits ("Waiting for…"); "Starting…" before it knows its total. */
export function jobProgressText(job) {
  const note = job?.result?.note
  if (note && !job.done && job.status === 'running') return note
  const unit = job?.unit && job.unit !== 'items' ? ` ${job.unit}` : ''
  const count = job?.total ? `${job.done ?? 0} of ${job.total}${unit}` : ''
  if (job?.status === 'cancelling') return count ? `Cancelling… ${count}` : 'Cancelling…'
  return count || 'Starting…'
}

const TAGS_KEY = 'gt:job-tags'
const MAX_TAGS = 50

export function createJobClient({
  EventSource = globalThis.EventSource,
  getJSON = realGetJSON,
  sendJSON = realSendJSON,
  storage = globalThis.sessionStorage,
  pollMs = 1000,
  safetyMs = 10_000,
} = {}) {
  let source = null
  const jobs = new Map()
  const listeners = new Set()
  // jobId -> Set of followers ({ onMessage(m), resync() })
  const followers = new Map()
  // jobId -> tag ("replaygain:/music/A"), so a page knows its jobs after a reload
  const tags = new Map(readTags())

  function readTags() {
    try { return Object.entries(JSON.parse(storage?.getItem(TAGS_KEY) || '{}')) } catch { return [] }
  }
  function saveTags() {
    try { storage?.setItem(TAGS_KEY, JSON.stringify(Object.fromEntries([...tags].slice(-MAX_TAGS)))) } catch { /* storage may be unavailable */ }
  }

  const list = () => [...jobs.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  const notify = () => { const l = list(); for (const f of listeners) f(l) }

  function put(job) {
    if (job?.id) jobs.set(job.id, job)
  }

  function handle(m) {
    if (m.type === 'jobs') {
      jobs.clear()
      for (const j of m.jobs ?? []) put(j)
      notify()
      // After a reconnect: catch up on what was missed
      for (const set of followers.values()) for (const f of set) f.resync()
    } else if (m.type === 'job') {
      put(m.job)
      notify()
      for (const f of followers.get(m.job.id) ?? []) f.onJob(m.job)
    } else if (m.type === 'event') {
      for (const f of followers.get(m.jobId) ?? []) f.onEvent(m.seq, m.event)
    }
  }

  function open() {
    if (source || !EventSource) return
    source = new EventSource('/api/jobs/stream')
    source.onmessage = e => {
      try { handle(JSON.parse(e.data)) } catch { /* skip a malformed message */ }
    }
  }
  const streaming = () => source && source.readyState === 1

  /** Calls `listener(jobs)` now and on every change. Returns a function that stops it. */
  function subscribe(listener) {
    open()
    listeners.add(listener)
    listener(list())
    return () => { listeners.delete(listener) }
  }

  /**
   * Follows one job: `onEvent(event)` for each of its events in order (those
   * sent before following too), `onUpdate(job)` on each change. Resolves
   * with the job once it has finished.
   */
  function follow(jobId, { onEvent, onUpdate } = {}) {
    open()
    return new Promise((resolve, reject) => {
      let lastSeq = 0
      let loading = false
      let buffered = []
      let finished = null
      let ended = false
      let pollTimer = null
      const deliver = (seq, event) => {
        if (seq <= lastSeq) return
        lastSeq = seq
        onEvent?.(event)
      }
      const end = job => {
        if (ended) return
        ended = true
        clearTimeout(pollTimer)
        const set = followers.get(jobId)
        set?.delete(follower)
        if (set && !set.size) followers.delete(jobId)
        resolve(job)
      }
      const load = async () => {
        loading = true
        try {
          const res = await getJSON(`/api/jobs/${encodeURIComponent(jobId)}/events?after=${lastSeq}`)
          for (const e of res.events ?? []) deliver(e.seq, e.event)
          for (const e of buffered.sort((a, b) => a.seq - b.seq)) deliver(e.seq, e.event)
          buffered = []
          loading = false
          if (res.job) { put(res.job); onUpdate?.(res.job) }
          const done = finished ?? (res.job && !isActiveJob(res.job) ? res.job : null)
          if (done) end(done)
          else {
            // Without the stream, poll; with it, catch up now and then anyway,
            // in case a proxy holds the stream's messages back
            const live = streaming()
            pollTimer = setTimeout(load, live ? safetyMs : pollMs)
            if (live) pollTimer?.unref?.()
          }
        } catch (err) {
          loading = false
          if (!ended) { ended = true; followers.get(jobId)?.delete(follower); reject(err) }
        }
      }
      const follower = {
        onEvent(seq, event) { if (loading) buffered.push({ seq, event }); else deliver(seq, event) },
        onJob(job) {
          onUpdate?.(job)
          if (isActiveJob(job)) return
          if (loading) finished = job
          else end(job)
        },
        resync() { if (!loading && !ended) { clearTimeout(pollTimer); load() } },
      }
      if (!followers.has(jobId)) followers.set(jobId, new Set())
      followers.get(jobId).add(follower)
      load()
    })
  }

  /**
   * Starts a job (POST `url`, answered 202 with { jobId, job }), follows it,
   * and returns its result. Throws the server's error when it could not
   * start (409: another job holds the files), the job's error when it
   * failed, and an error with `cancelled: true` when it was cancelled. A
   * reply without a job (nothing to do) is returned as it is. `tag` marks
   * the job for busy(tag). `onStart(job)` is called once it has started.
   */
  async function run(url, body, { method = 'POST', tag, onEvent, onUpdate, onStart } = {}) {
    open()
    const res = await sendJSON(url, method, body)
    if (!res?.jobId) return res
    if (res.job) { put(res.job); notify() }
    if (tag) { tags.set(res.jobId, tag); saveTags() }
    onStart?.(res.job ?? { id: res.jobId })
    const job = await follow(res.jobId, { onEvent, onUpdate })
    if (job.status === 'failed') throw Object.assign(new Error(job.error || 'The job failed'), { job })
    if (job.status === 'cancelled') {
      const unit = job.unit && job.unit !== 'items' ? ` ${job.unit}` : ''
      throw Object.assign(new Error(`Cancelled after ${job.done ?? 0} of ${job.total ?? 0}${unit}`), { cancelled: true, job })
    }
    return job.result
  }

  /** A job with this tag (started here with it, or whose key it is) is running. */
  const busy = tag => list().some(j => isActiveJob(j) && (j.key === tag || tags.get(j.id) === tag))

  return { subscribe, follow, run, busy, jobs: list, handle }
}

/** The page's one job client. */
export const jobClient = createJobClient()

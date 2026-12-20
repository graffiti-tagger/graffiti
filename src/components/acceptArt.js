// Cover art after a release is accepted in a review (Process, Fix, Refetch).
import { sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import { addArtForAcceptedRelease, acceptedArtMessage } from '../views/library/coverArt.js'

/** Adds the accepted release's cover to tracks without one, and says what happened. Never throws. */
export async function artAfterAccept(paths, release) {
  try {
    const art = await addArtForAcceptedRelease(sendJSON, paths, release)
    const message = acceptedArtMessage(art)
    if (message) toast(message, { tone: art.notFound ? 'warn' : 'success', timeout: art.notFound ? 10000 : 4000 })
    return art
  } catch (e) {
    toast(`Tags written, but cover art was not added: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 })
    return null
  }
}

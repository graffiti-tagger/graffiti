// Application-level AcoustID API key — identifies Graffiti Tagger as the client.
// This is NOT user-configurable. Users can optionally set their own key in Settings
// which is required to submit fingerprints back to the AcoustID database.
export const ACOUSTID_APP_KEY = 'cHF58kA9nM'

// Sent with every request to MusicBrainz, AcoustID and the Cover Art Archive.
// MusicBrainz asks for an app name, version and contact.
export const USER_AGENT = 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )'

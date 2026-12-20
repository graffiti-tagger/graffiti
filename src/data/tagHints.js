// Which tags lead in the tag editor and the grid's column picker, and the
// hover text that shows where a tag is stored in each file format.

// Tags that matter while playing, or to tell releases and recordings apart.
// The tag editor and the grid's column picker list these first; every other
// tag (the whole Other group included) goes under "More tags". Edit freely:
// this only changes the order things are offered in, not tag policies or
// health. originaldate and discsubtitle have no built-in definition; they
// count when a file has them. Cover art is not a tag field, so isn't here.
export const USEFUL_TAGS = [
  // Playback
  'title', 'artist', 'album', 'albumartist',
  'tracknumber', 'tracktotal', 'discnumber', 'disctotal', 'discsubtitle',
  'date', 'originaldate', 'genre', 'composer', 'compilation', 'lyrics',
  'rg_track_gain', 'rg_track_peak', 'rg_album_gain', 'rg_album_peak',
  // Telling releases and recordings apart
  'releasetype', 'releasestatus', 'releasecountry', 'media',
  'catalognumber', 'barcode', 'label',
  'musicbrainz_recordingid', 'musicbrainz_releaseid', 'musicbrainz_releasegroupid',
  'musicbrainz_releasetrackid', 'musicbrainz_artistid', 'musicbrainz_albumartistid',
]

const USEFUL = new Set(USEFUL_TAGS)

export const isUsefulTag = key => USEFUL.has(key)

/** Tags split into the useful ones and the rest, in schema order; Other last. */
export function splitByUse(tags) {
  const useful = tags.filter(t => USEFUL.has(t.key))
  const rest = tags.filter(t => !USEFUL.has(t.key))
  return { useful, more: [...rest.filter(t => t.group !== 'other'), ...rest.filter(t => t.group === 'other')] }
}

// The tag format of a file type, as the track's fmt gives it (FLAC, MP3...)
const FORMAT_OF_TYPE = { flac: 'vorbis', ogg: 'vorbis', opus: 'vorbis', mp3: 'id3', m4a: 'mp4', mp4: 'mp4' }

export const storageFormat = fmt => FORMAT_OF_TYPE[String(fmt ?? '').toLowerCase()]

function storageEntries(tag, fmt) {
  const all = tag?.storage ?? []
  const format = storageFormat(fmt)
  return all.some(s => s.format === format) ? all.filter(s => s.format === format) : all
}

const joinEntries = entries => entries.map(s => `${s.formats}: ${s.name}`).join(' · ')

/**
 * Where a tag is stored: "FLAC/OGG: MUSICBRAINZ_TRACKID · MP3: UFID
 * (http://musicbrainz.org) · M4A: ...". With fmt (one file), only that
 * file's format. Then, for a MusicBrainz or AcoustID ID, what it holds (the
 * names in files don't always say: MUSICBRAINZ_TRACKID holds the recording
 * ID); for a tag under another name, the field that name stands for.
 */
export function tagHint(tag, { fmt, tagByKey = {} } = {}) {
  const entries = storageEntries(tag, fmt)
  if (!entries.length) return ''
  const lines = [joinEntries(entries)]
  if (tag.holds) lines.push(`${tag.label} holds ${tag.holds}.`)
  const standard = tag.alternateOf ? tagByKey[tag.alternateOf] : undefined
  const where = storageEntries(standard, fmt)
  if (where.length) {
    const names = where.length === 1 ? where[0].name : joinEntries(where)
    lines.push(`Not the standard name for ${standard.label}, which is ${names}.`)
  }
  return lines.join('\n')
}

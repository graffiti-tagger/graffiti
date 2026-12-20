import { writeFile, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import NodeID3 from 'node-id3'
import { BaseTagDriver, TagMap, FileInfo } from './ITagDriver.js'
import { SUPPORTED_AUDIO_EXTS } from '../audioFormats.js'
import { runTool, tagWriteTimeout, TAG_TOOL_TIMEOUT_MS, TAG_TOOL_PER_FILE_MS } from '../runTool.js'
import { log } from '../eventLog.js'

// One metaflac call over a whole folder gets more time per file
const batchTimeout = (files: string[]) => TAG_TOOL_TIMEOUT_MS + files.length * TAG_TOOL_PER_FILE_MS

// Internal key → node-id3 Tags property name
const KEY_TO_NODE_ID3: Record<string, string> = {
  title:         'title',
  artist:        'artist',
  albumartist:   'performerInfo',
  album:         'album',
  tracknumber:   'trackNumber',
  discnumber:    'partOfSet',
  date:          'year',
  genre:         'genre',
  bpm:           'bpm',
  composer:      'composer',
  isrc:          'ISRC',
  label:         'publisher',
  key:           'initialKey',
  grouping:      'contentGroup',
  lyricist:      'textWriter',
  conductor:     'conductor',
  remixedby:     'remixArtist',
  mood:          'mood',
  originalalbum: 'originalTitle',
  originalartist:'originalArtist',
}

// Internal key → the ID3 frames that hold it (for removal). Keys not listed
// are stored in TXXX frames named after the key.
const MP3_FRAMES: Record<string, string[]> = {
  title: ['TIT2'], artist: ['TPE1'], albumartist: ['TPE2'], album: ['TALB'],
  tracknumber: ['TRCK'], discnumber: ['TPOS'], date: ['TDRC', 'TYER', 'TDAT'],
  genre: ['TCON'], bpm: ['TBPM'], composer: ['TCOM'], isrc: ['TSRC'], label: ['TPUB'],
  compilation: ['TCMP'], key: ['TKEY'], grouping: ['TIT1'], lyricist: ['TEXT'],
  conductor: ['TPE3'], remixedby: ['TPE4'], mood: ['TMOO'], originalalbum: ['TOAL'],
  originalartist: ['TOPE'], comment: ['COMM'],
}

// iTunes MP4 atom ↔ internal key
const MP4_TO_KEY: Record<string, string> = {
  '©nam': 'title',    '©ART': 'artist',    'aART': 'albumartist',
  '©alb': 'album',    'trkn': 'tracknumber', 'disk': 'discnumber',
  '©day': 'date',     '©gen': 'genre',     '©wrt': 'composer',
  '©cmt': 'comment',  'cprt': 'copyright', 'cpil': 'compilation',
  '----:com.apple.iTunes:ISRC': 'isrc',
  '----:com.apple.iTunes:LABEL': 'label',
  '----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN': 'replaygain_track_gain',
  '----:com.apple.iTunes:REPLAYGAIN_ALBUM_GAIN': 'replaygain_album_gain',
}
const KEY_TO_MP4 = Object.fromEntries(
  Object.entries(MP4_TO_KEY).map(([atom, key]) => [key, atom])
)

const ATOM_TO_FLAG: Record<string, string> = {
  '©nam': '--title',    '©ART': '--artist',   'aART': '--albumArtist',
  '©alb': '--album',    '©day': '--year',      '©gen': '--genre',
  '©wrt': '--composer', '©cmt': '--comment',  'trkn': '--tracknum',
  'disk': '--disk',     'cprt': '--copyright', 'cpil': '--compilation',
}

export interface CliBinaries {
  metaflac?: string
  vorbiscomment?: string
  AtomicParsley?: string
}

const DEFAULTS: Required<CliBinaries> = {
  metaflac: 'metaflac',
  vorbiscomment: 'vorbiscomment',
  AtomicParsley: 'AtomicParsley',
}

const MAX_BUFFER = 50 * 1024 * 1024 // 50 MB — handles large tag batches

// metaflac uses the process locale to encode/decode tag values. Without an
// explicit UTF-8 locale, non-ASCII characters are corrupted (replaced with #
// on write, transliterated on read). Always force UTF-8 for all metaflac calls.
// C.UTF-8 is a glibc built-in on Linux (no locale-gen needed) and works on macOS.
// Plain C locale replaces each non-ASCII byte with '#', corrupting tags like "Leftöver Crack".
const METAFLAC_ENV = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }



// vorbiscomment -e escapes: \\ \n \r \0. -R keeps values in UTF-8 whatever
// the locale, so non-ASCII text is not mangled on read or write.
const VORBIS_ESCAPES: Record<string, string> = { '\\': '\\', n: '\n', r: '\r', '0': '\0' }
const escapeVorbis = (s: string) =>
  s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\0/g, '\\0')
const unescapeVorbis = (s: string) => s.replace(/\\([\\nr0])/g, (_, c: string) => VORBIS_ESCAPES[c])

function formatDuration(secs: number): string {
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export class CliTagDriver extends BaseTagDriver {
  readonly name = 'cli'
  private bins: Required<CliBinaries>
  private batchFlac: boolean

  constructor(bins: CliBinaries = {}, opts: { batchFlac?: boolean } = {}) {
    super()
    this.bins = { ...DEFAULTS, ...bins }
    this.batchFlac = opts.batchFlac ?? true
  }

  canHandle(filePath: string): boolean {
    return SUPPORTED_AUDIO_EXTS.has(this.ext(filePath))
  }

  async readTags(filePath: string): Promise<TagMap> {
    switch (this.ext(filePath)) {
      case '.flac': return this.readFlac(filePath)
      case '.ogg':  return this.readOgg(filePath)
      case '.mp3':  return this.readMp3(filePath)
      case '.m4a':  return this.readM4a(filePath)
      default: throw new Error(`Unsupported format: ${filePath}`)
    }
  }

  async writeTags(filePath: string, tags: TagMap): Promise<void> {
    switch (this.ext(filePath)) {
      case '.flac': return this.writeFlac(filePath, tags)
      case '.ogg':  return this.writeOgg(filePath, tags)
      case '.mp3':  return this.writeMp3(filePath, tags)
      case '.m4a':  return this.writeM4a(filePath, tags)
      default: throw new Error(`Unsupported format: ${filePath}`)
    }
  }

  async removeTags(filePath: string, keys: string[]): Promise<void> {
    const names = [...new Set(keys.map(k => k.toLowerCase()))]
    if (names.length === 0) return
    switch (this.ext(filePath)) {
      case '.flac': return this.removeFlac(filePath, names)
      case '.ogg':  return this.removeOgg(filePath, names)
      case '.mp3':  return this.removeMp3(filePath, names)
      case '.m4a':  return this.removeM4a(filePath, names)
      default: throw new Error(`Unsupported format: ${filePath}`)
    }
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    const ext = this.ext(filePath)
    const format = ext === '.flac' ? 'flac' : ext === '.mp3' ? 'mp3'
      : ext === '.ogg' ? 'ogg' : ext === '.m4a' ? 'm4a' : 'unknown'
    let duration: string | undefined
    if (ext === '.flac') {
      try {
        const [samplesOut, rateOut] = await Promise.all([
          runTool(this.bins.metaflac, ['--show-total-samples', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: filePath }),
          runTool(this.bins.metaflac, ['--show-sample-rate', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: filePath }),
        ])
        const totalSamples = parseInt(samplesOut.stdout.trim())
        const sampleRate = parseInt(rateOut.stdout.trim())
        if (totalSamples > 0 && sampleRate > 0) {
          duration = formatDuration(Math.round(totalSamples / sampleRate))
        }
      } catch { /* leave duration undefined */ }
    }
    return { path: filePath, format, duration }
  }

  // --- Batch overrides ---

  override async readTagsBatch(filePaths: string[]): Promise<Map<string, TagMap>> {
    if (!this.batchFlac) return super.readTagsBatch(filePaths)
    const result = new Map<string, TagMap>()

    // FLAC: group by directory so each dir is one metaflac call
    const flacFiles = filePaths.filter(p => this.ext(p) === '.flac')
    const otherFiles = filePaths.filter(p => this.ext(p) !== '.flac')

    if (flacFiles.length > 0) {
      const byDir = new Map<string, string[]>()
      for (const f of flacFiles) {
        const dir = path.dirname(f)
        if (!byDir.has(dir)) byDir.set(dir, [])
        byDir.get(dir)!.push(f)
      }
      for (const [, files] of byDir) {
        // Each file's block starts with a "<file>:METADATA block #" line, which
        // marks where each file starts. Tag order never decides boundaries.
        const stdout = await this.listFlacComments(files, batchTimeout(files), path.dirname(files[0]))
        const tagMaps = this.parseFlacCommentList(stdout, files)

        if (!tagMaps) {
          // Output not understood: read files one by one instead.
          log.warn('tags', 'metaflac batch output not understood; reading the files one by one', { path: path.dirname(files[0]) })
          const fallback = await Promise.all(files.map(f => this.readTagsOrWarn(f)))
          files.forEach((f, i) => { if (fallback[i]) result.set(f, fallback[i]) })
        } else {
          files.forEach((f, i) => result.set(f, tagMaps[i]))
        }
      }
    }

    // Other formats: concurrent per-file reads
    const CONCURRENCY = 8
    for (let i = 0; i < otherFiles.length; i += CONCURRENCY) {
      const chunk = otherFiles.slice(i, i + CONCURRENCY)
      const maps = await Promise.all(chunk.map(p => this.readTagsOrWarn(p)))
      chunk.forEach((p, j) => { if (maps[j]) result.set(p, maps[j]) })
    }

    return result
  }

  override async readDurationsBatch(filePaths: string[]): Promise<Map<string, string | null>> {
    if (!this.batchFlac) return super.readDurationsBatch(filePaths)
    const result = new Map<string, string | null>()

    const flacFiles = filePaths.filter(p => this.ext(p) === '.flac')
    const otherFiles = filePaths.filter(p => this.ext(p) !== '.flac')

    if (flacFiles.length > 0) {
      const byDir = new Map<string, string[]>()
      for (const f of flacFiles) {
        const dir = path.dirname(f)
        if (!byDir.has(dir)) byDir.set(dir, [])
        byDir.get(dir)!.push(f)
      }
      for (const [, files] of byDir) {
        try {
          const [samplesOut, rateOut] = await Promise.all([
            runTool(this.bins.metaflac, ['--show-total-samples', ...files], { timeoutMs: batchTimeout(files), maxBuffer: MAX_BUFFER, file: path.dirname(files[0]) }),
            runTool(this.bins.metaflac, ['--show-sample-rate', ...files], { timeoutMs: batchTimeout(files), maxBuffer: MAX_BUFFER, file: path.dirname(files[0]) }),
          ])
          const samplesLines = samplesOut.stdout.trim().split('\n')
          const rateLines = rateOut.stdout.trim().split('\n')
          files.forEach((f, i) => {
            // metaflac outputs "path:value" for multi-file calls, just "value" for single-file.
            // Use lastIndexOf so colons inside the path don't trip us up.
            const parseMflac = (line: string) => parseInt(line.slice(line.lastIndexOf(':') + 1), 10)
            const totalSamples = parseMflac(samplesLines[i] ?? '')
            const sampleRate = parseMflac(rateLines[i] ?? '')
            result.set(f, totalSamples > 0 && sampleRate > 0
              ? formatDuration(Math.round(totalSamples / sampleRate))
              : null)
          })
        } catch {
          files.forEach(f => result.set(f, null))
        }
      }
    }

    for (const f of otherFiles) result.set(f, null)
    return result
  }

  // --- FLAC (metaflac) ---

  private async metaflacImportStdin(filePath: string, args: string[], tagLines: string): Promise<void> {
    await runTool(this.bins.metaflac, args, {
      timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, input: tagLines, file: filePath,
    })
  }

  // Lists the Vorbis comment block of each file. Unlike --export-tags-to, this
  // prefixes every line metaflac writes with "<file>:" and gives the block's
  // byte length and comment count, so a value that spans several lines (or
  // has a line like "TITLE=x" in it) can be told apart from the next tag.
  private async listFlacComments(files: string[], timeoutMs: number, label: string): Promise<string> {
    const { stdout } = await runTool(
      this.bins.metaflac,
      ['--no-utf8-convert', '--with-filename', '--list', '--block-type=VORBIS_COMMENT', ...files],
      { timeoutMs, maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: label }
    )
    return stdout
  }

  private async readFlac(filePath: string): Promise<TagMap> {
    const tags = this.parseFlacCommentList(await this.listFlacComments([filePath], TAG_TOOL_TIMEOUT_MS, filePath), [filePath])
    if (tags) return tags[0]
    // Not expected; keep the old line-based read rather than fail the file.
    log.warn('tags', 'metaflac --list output not understood; multi-line values may be cut', { path: filePath })
    const { stdout } = await runTool(
      this.bins.metaflac, ['--export-tags-to=-', filePath],
      { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: filePath }
    )
    return this.parseVorbisComments(stdout)
  }

  private async writeFlac(filePath: string, tags: TagMap): Promise<void> {
    const removeArgs = Object.keys(tags).map(k => `--remove-tag=${k.toUpperCase()}`)
    // Write tags via stdin (--import-tags-from=-) so non-ASCII values are sent as
    // UTF-8 bytes directly, avoiding locale-dependent command-line argument encoding.
    const { tagLines, multiline } = this.splitFlacTags(tags)
    const dir = multiline.length > 0 ? await mkdtemp(path.join(tmpdir(), 'gt-tags-')) : null
    try {
      const fileArgs = dir ? await this.setTagFromFileArgs(multiline, dir) : []
      await this.metaflacImportStdin(filePath, [...removeArgs, '--import-tags-from=-', ...fileArgs, filePath], tagLines)
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  // --import-tags-from reads one NAME=VALUE per line, so the extra lines of a
  // multi-line value would become tags of their own. Those values go through
  // --set-tag-from-file instead, which stores the file's bytes as the value.
  // All values of such a key go that way so their order is kept.
  private splitFlacTags(tags: TagMap): { tagLines: string; multiline: Array<[string, string]> } {
    const lines: string[] = []
    const multiline: Array<[string, string]> = []
    for (const [k, v] of Object.entries(tags)) {
      const key = k.toUpperCase()
      const values = Array.isArray(v) ? v : [v]
      if (values.some(val => /[\r\n]/.test(val))) {
        for (const val of values) multiline.push([key, val])
      } else {
        for (const val of values) lines.push(`${key}=${val}`)
      }
    }
    return { tagLines: lines.join('\n') + '\n', multiline }
  }

  private async setTagFromFileArgs(values: Array<[string, string]>, dir: string): Promise<string[]> {
    return Promise.all(values.map(async ([key, val], i) => {
      const file = path.join(dir, `value-${i}.txt`)
      await writeFile(file, val, 'utf8')
      return `--set-tag-from-file=${key}=${file}`
    }))
  }

  private async removeFlac(filePath: string, names: string[]): Promise<void> {
    // metaflac matches field names case-insensitively
    await runTool(this.bins.metaflac, [...names.map(k => `--remove-tag=${k.toUpperCase()}`), filePath],
      { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: filePath })
  }

  // --- OGG (vorbiscomment) ---

  private async removeOgg(filePath: string, names: string[]): Promise<void> {
    // -e -R as for writes, so the comments that stay keep line breaks and UTF-8
    await runTool(this.bins.vorbiscomment, ['-e', '-R', ...names.flatMap(k => ['-d', k.toUpperCase()]), filePath],
      { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  private async readOgg(filePath: string): Promise<TagMap> {
    // -e escapes line breaks and backslashes so each comment is one line.
    const { stdout } = await runTool(this.bins.vorbiscomment, ['-l', '-e', '-R', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
    const tags: TagMap = {}
    for (const line of stdout.split('\n')) this.addVorbisComment(tags, unescapeVorbis(line))
    return tags
  }

  private async writeOgg(filePath: string, tags: TagMap): Promise<void> {
    // vorbiscomment -w replaces ALL tags — read existing first and merge so we
    // don't wipe fields the caller didn't include.
    const existing = await this.readOgg(filePath).catch(() => ({}) as TagMap)
    const merged: TagMap = { ...existing, ...tags }
    const tagArgs = Object.entries(merged).flatMap(([k, v]) =>
      (Array.isArray(v) ? v : [v]).flatMap(val => ['-t', `${k.toUpperCase()}=${escapeVorbis(val)}`])
    )
    await runTool(this.bins.vorbiscomment, ['-w', '-e', '-R', ...tagArgs, filePath], { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  // --- MP3 (id3v2) ---

  private async readMp3(filePath: string): Promise<TagMap> {
    // node-id3 handles both ID3v2.3 and ID3v2.4; the id3v2 CLI only understands
    // v2.3 and silently falls back to ID3v1 on v2.4 files, losing all v2 data.
    const tag = NodeID3.read(filePath)
    const tags: TagMap = {}

    const set = (key: string, value: string | undefined | null) => {
      if (value != null && value !== '') tags[key] = value
    }

    set('title',          tag.title)
    set('artist',         tag.artist)
    set('albumartist',    tag.performerInfo)
    set('album',          tag.album)
    set('tracknumber',    tag.trackNumber)
    set('discnumber',     tag.partOfSet)
    set('date',           (tag as Record<string, unknown>).recordingTime as string ?? tag.year)
    set('genre',          tag.genre)
    set('bpm',            tag.bpm)
    set('composer',       tag.composer)
    set('isrc',           tag.ISRC)
    set('label',          tag.publisher)
    set('compilation',    (tag as Record<string, unknown>).compilation as string)
    set('key',            tag.initialKey)
    set('grouping',       tag.contentGroup)
    set('lyricist',       tag.textWriter)
    set('conductor',      tag.conductor)
    set('remixedby',      tag.remixArtist)
    set('mood',           tag.mood)
    set('originalalbum',  tag.originalTitle)
    set('originalartist', tag.originalArtist)

    if (tag.comment) {
      const c = tag.comment as unknown
      set('comment', typeof c === 'object' && c !== null && 'text' in c
        ? (c as { text: string }).text
        : c as string)
    }

    // TXXX frames (replaygain, MusicBrainz IDs, etc.)
    const txxx = tag.userDefinedText
    if (txxx) {
      for (const frame of (Array.isArray(txxx) ? txxx : [txxx])) {
        if (frame.description != null && frame.value != null) {
          tags[frame.description.toLowerCase()] = frame.value
        }
      }
    }

    return tags
  }

  private async writeMp3(filePath: string, tags: TagMap): Promise<void> {
    const nodeTags: Record<string, unknown> = {}
    const txxxFrames: Array<{ description: string; value: string }> = []

    for (const [key, value] of Object.entries(tags)) {
      const val = Array.isArray(value) ? value[0] : value
      if (key === 'comment') {
        nodeTags['comment'] = { language: 'eng', shortText: '', text: val }
        continue
      }
      if (key === 'date') {
        // Reads prefer the recording time (TDRC, written by Picard and ID3v2.4
        // taggers) over the year (TYER), so write both: otherwise an existing
        // TDRC hides the new date and the write looks like it failed.
        nodeTags['recordingTime'] = val
        nodeTags['year'] = String(val).match(/\d{4}/)?.[0] ?? val
        continue
      }
      const nodeKey = KEY_TO_NODE_ID3[key]
      if (nodeKey) {
        nodeTags[nodeKey] = val
      } else {
        txxxFrames.push({ description: key.toUpperCase(), value: val })
      }
    }

    if (txxxFrames.length > 0) nodeTags['userDefinedText'] = txxxFrames
    NodeID3.update(nodeTags as Parameters<typeof NodeID3.update>[0], filePath)
  }

  private async removeMp3(filePath: string, names: string[]): Promise<void> {
    // Same read-modify-write as NodeID3.update, minus the removed frames
    const raw = NodeID3.read(filePath, { onlyRaw: true }) as Record<string, unknown>
    let changed = false
    for (const id of names.flatMap(k => MP3_FRAMES[k] ?? [])) {
      if (id in raw) { delete raw[id]; changed = true }
    }
    if (raw.TXXX) {
      const frames = (Array.isArray(raw.TXXX) ? raw.TXXX : [raw.TXXX]) as Array<{ description?: string }>
      const kept = frames.filter(f => !names.includes(String(f.description ?? '').toLowerCase()))
      if (kept.length !== frames.length) {
        changed = true
        if (kept.length) raw.TXXX = kept
        else delete raw.TXXX
      }
    }
    if (!changed) return
    const result = NodeID3.write(raw as Parameters<typeof NodeID3.write>[0], filePath)
    if (result instanceof Error) throw result
  }

  // --- M4A (AtomicParsley) ---

  private async removeM4a(filePath: string, names: string[]): Promise<void> {
    const args: string[] = [filePath]
    for (const atom of await this.listM4aAtoms(filePath)) {
      const freeform = atom.name === '----' ? atom.freeform?.match(/^com\.apple\.iTunes;(.+)$/)?.[1] : undefined
      if (freeform) {
        if (names.includes(freeform.toLowerCase())) args.push('--manualAtomRemove', `moov.udta.meta.ilst.----.name:[${freeform}]`)
        continue
      }
      const key = atom.name === 'gnre' ? 'genre' : MP4_TO_KEY[atom.name]
      if (key && names.includes(key)) args.push('--manualAtomRemove', `moov.udta.meta.ilst.${atom.name}`)
    }
    // Totals live in the same atom as the number: rewrite the number alone
    const existing = await this.readM4a(filePath)
    for (const [numberKey, totalKey, flag] of [['tracknumber', 'tracktotal', '--tracknum'], ['discnumber', 'disctotal', '--disk']]) {
      const number = existing[numberKey]
      if (names.includes(totalKey) && !names.includes(numberKey) && existing[totalKey] && number) {
        args.push(flag, Array.isArray(number) ? number[0] : number)
      }
    }
    if (args.length === 1) return
    args.push('--overWrite')
    await runTool(this.bins.AtomicParsley, args, { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  private async readM4a(filePath: string): Promise<TagMap> {
    const atoms = await this.listM4aAtoms(filePath)
    const tags: TagMap = {}
    for (const atom of atoms) {
      if (atom.freeform !== undefined) continue
      const key = atom.name === 'gnre' ? 'genre' : MP4_TO_KEY[atom.name]
      const value = atom.value.trim()
      if (key === 'tracknumber' || key === 'discnumber') {
        const number = value.match(/^(\d+)(?:\s+of\s+(\d+))?$/)
        if (number) {
          tags[key] = number[1]
          if (number[2] && number[2] !== '0') tags[key === 'tracknumber' ? 'tracktotal' : 'disctotal'] = number[2]
        }
      } else if (key && (atom.name !== 'gnre' || !tags.genre)) tags[key] = value
    }
    for (const atom of atoms) {
      const name = atom.name === '----' && atom.freeform?.match(/^com\.apple\.iTunes;(.+)$/)?.[1]
      if (!name) continue
      const key = name.toLowerCase()
      if (!(key in tags)) tags[key] = atom.value.trim()
    }
    return tags
  }

  private async listM4aAtoms(filePath: string): Promise<Array<{ name: string; freeform?: string; value: string }>> {
    const { stdout } = await runTool(this.bins.AtomicParsley, [filePath, '-t'], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
    // Each atom prints as `Atom "©nam" contains: value`, or for freeform atoms
    // `Atom "----" [com.apple.iTunes;NAME] contains: value`. A multi-line value
    // carries on over the following lines, so any line that does not start a
    // new atom belongs to the value before it.
    const atoms: Array<{ name: string; freeform?: string; value: string }> = []
    for (const line of stdout.replace(/^\uFEFF/, '').split('\n')) {
      const m = line.match(/^Atom "(.{4})" (?:\[([^\]]*)\] )?contains: (.*)$/)
      if (m) atoms.push({ name: m[1], freeform: m[2], value: m[3] })
      else if (atoms.length > 0) atoms[atoms.length - 1].value += '\n' + line
    }
    return atoms
  }

  private async writeM4a(filePath: string, tags: TagMap): Promise<void> {
    const args: string[] = [filePath]
    const hasNumbers = ['tracknumber', 'tracktotal', 'discnumber', 'disctotal'].some(k => k in tags)
    const existing = hasNumbers ? await this.readM4a(filePath) : {}
    const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value
    for (const [numberKey, totalKey, flag] of [
      ['tracknumber', 'tracktotal', '--tracknum'],
      ['discnumber', 'disctotal', '--disk'],
    ]) {
      if (!(numberKey in tags) && !(totalKey in tags)) continue
      const rawNumber = first(tags[numberKey]) ?? first(existing[numberKey]) ?? ''
      const [number, embeddedTotal] = rawNumber.split('/')
      const total = first(tags[totalKey]) ?? embeddedTotal ?? first(existing[totalKey])
      args.push(flag, total ? `${number}/${total}` : number)
    }
    for (const [key, value] of Object.entries(tags)) {
      if (['tracknumber', 'tracktotal', 'discnumber', 'disctotal'].includes(key)) continue
      const val = Array.isArray(value) ? value[0] : value
      const atom = KEY_TO_MP4[key]
      const flag = atom ? ATOM_TO_FLAG[atom] : null
      if (flag) {
        args.push(flag, val)
      } else {
        args.push('--rDNSatom', val, `name=${key.toUpperCase()}`, 'domain=com.apple.iTunes')
      }
    }
    if (args.length === 1) return
    args.push('--overWrite')
    await runTool(this.bins.AtomicParsley, args, { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  // --- Parsers ---

  // Parse `metaflac --with-filename --list --block-type=VORBIS_COMMENT f1 f2 …`.
  // Each block reads:
  //   <file>:METADATA block #N
  //   <file>:  type: 4 (VORBIS_COMMENT)
  //   <file>:  is last: …
  //   <file>:  length: <bytes>
  //   <file>:  vendor string: …
  //   <file>:  comments: <count>
  //   <file>:    comment[0]: KEY=value      (a value may run over several lines)
  // A comment ends where "<file>:    comment[k+1]: " starts; the last one ends
  // when the block's byte length is used up. Files without a block print
  // nothing and get an empty map. Returns null if the output does not add up.
  private parseFlacCommentList(output: string, files: string[]): TagMap[] | null {
    const results: TagMap[] = files.map(() => ({}))
    const lines = output.split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
    let i = 0
    let fi = 0
    while (i < lines.length) {
      while (fi < files.length && !lines[i].startsWith(`${files[fi]}:METADATA block #`)) fi++
      if (fi === files.length) return null
      const p = `${files[fi]}:`
      i++
      const field = (name: string): string | null => {
        const head = `${p}  ${name}: `
        return lines[i]?.startsWith(head) ? lines[i++].slice(head.length) : null
      }
      if (field('type') === null || field('is last') === null) return null
      const length = Number(field('length'))
      const vendor = field('vendor string')
      const count = Number(field('comments'))
      if (vendor === null || !Number.isInteger(length) || !Number.isInteger(count)) return null

      let used = 4 + bytes(vendor) + 4
      for (let k = 0; k < count; k++) {
        const head = `${p}    comment[${k}]: `
        if (!lines[i]?.startsWith(head)) return null
        let entry = lines[i++].slice(head.length)
        if (k < count - 1) {
          const nextHead = `${p}    comment[${k + 1}]: `
          while (i < lines.length && !lines[i].startsWith(nextHead)) entry += '\n' + lines[i++]
        } else {
          const want = length - used - 4
          while (bytes(entry) < want && i < lines.length) entry += '\n' + lines[i++]
        }
        used += 4 + bytes(entry)
        this.addVorbisComment(results[fi], entry)
      }
      if (used !== length) return null
    }
    return results
  }

  private parseVorbisComments(output: string): TagMap {
    const tags: TagMap = {}
    for (const line of output.split('\n')) this.addVorbisComment(tags, line)
    return tags
  }

  // Add one "KEY=value" comment to tags; repeated keys become arrays.
  private addVorbisComment(tags: TagMap, comment: string): void {
    const eq = comment.indexOf('=')
    if (eq === -1) return
    const key = comment.slice(0, eq).toLowerCase().trim()
    const value = comment.slice(eq + 1)
    if (!key) return
    const existing = tags[key]
    if (existing !== undefined) {
      tags[key] = Array.isArray(existing) ? [...existing, value] : [existing as string, value]
    } else {
      tags[key] = value
    }
  }

  private ext(filePath: string): string {
    return path.extname(filePath).toLowerCase()
  }
}

import { writeFile, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import NodeID3 from 'node-id3'
import { BaseTagDriver, TagMap, TagValue, FileInfo } from './ITagDriver.js'
import { customName, id3Entries, id3Spec, isKnownKey, joinPeople, mp4Entries, mp4Spec, otherNameKey, peoplePairs, vorbisEntries, vorbisNames } from './standardTags.js'
import { SUPPORTED_AUDIO_EXTS } from '../audioFormats.js'
import { runTool, tagWriteTimeout, TAG_TOOL_TIMEOUT_MS, TAG_TOOL_PER_FILE_MS } from '../runTool.js'
import { log } from '../eventLog.js'

// One metaflac call over a whole folder gets more time per file
const batchTimeout = (files: string[]) => TAG_TOOL_TIMEOUT_MS + files.length * TAG_TOOL_PER_FILE_MS

// Frames as node-id3 reads them with { onlyRaw: true }, keyed by frame ID
type RawId3 = Record<string, unknown> & {
  TXXX?: TxxxFrame | TxxxFrame[]
  UFID?: UfidFrame | UfidFrame[]
}
interface TxxxFrame { description: string; value: string }
interface UfidFrame { ownerIdentifier: string; identifier: Buffer | Uint8Array | string }

const asArray = <T>(v: T | T[] | undefined): T[] => v === undefined ? [] : Array.isArray(v) ? v : [v]
const sameName = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

interface M4aAtom { name: string; freeform?: string; value: string }
const M4A_NUMBER_ATOMS = [
  ['trkn', 'tracknumber', 'tracktotal', '--tracknum'],
  ['disk', 'discnumber', 'disctotal', '--disk'],
] as const

// AtomicParsley arguments that set trkn or disk to a number and a total, or
// remove the atom when both are empty. The atom cannot hold a total without a
// number, so a total alone is written as 0 of N, as iTunes and AtomicParsley
// store it. (Picard drops a total with no number; this keeps it.)
function m4aNumberArgs(atom: string, flag: string, number: string | undefined, total: string | undefined): string[] {
  const set = (v: string | undefined) => v !== undefined && v !== '' && Number(v) !== 0
  if (!set(number) && !set(total)) return ['--manualAtomRemove', `moov.udta.meta.ilst.${atom}`]
  if (!set(total)) return [flag, number!]
  return [flag, `${set(number) ? number : '0'}/${total}`]
}

/** NAME of a `----:com.apple.iTunes:NAME` atom */
const freeformName = (a: M4aAtom) =>
  a.name === '----' ? a.freeform?.match(/^com\.apple\.iTunes;(.+)$/)?.[1] : undefined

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

// Graffiti's key for each Picard Vorbis comment name (in lower case)
const KEY_BY_VORBIS_NAME = new Map(vorbisEntries.map(([key, [name]]) => [name.toLowerCase(), key]))

/** The Vorbis comment name a key is written under. */
const vorbisName = (key: string): string => vorbisNames(key)?.[0] ?? customName(key)

/**
 * A file's Vorbis comments (names in lower case) keyed by Graffiti's keys.
 * Each key is read from Picard's name for it. Every other comment is a tag
 * of its own: under its name, or under otherNameKey(name) when the name
 * would read as a known key (MUSICBRAINZ_RECORDINGID, REMIXEDBY...).
 */
function fromVorbis(raw: TagMap): TagMap {
  const tags: TagMap = {}
  for (const [name, value] of Object.entries(raw)) {
    const key = KEY_BY_VORBIS_NAME.get(name) ?? (isKnownKey(name, 'vorbis') ? otherNameKey(name) : name)
    tags[key] = value
  }
  return tags
}

const isEmpty = (value: TagValue) => (Array.isArray(value) ? value : [value]).every(v => v === '')

/**
 * Vorbis comments to set for a write keyed by Graffiti's keys, and the names
 * to clear first (each key's own name only). An empty value removes the tag.
 */
function toVorbis(tags: TagMap): { set: TagMap; remove: string[] } {
  const set: TagMap = {}
  const remove = new Set<string>()
  for (const [key, value] of Object.entries(tags)) {
    const name = vorbisName(key)
    if (!isEmpty(value)) set[name] = value
    remove.add(name)
  }
  return { set, remove: [...remove] }
}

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
          files.forEach((f, i) => result.set(f, fromVorbis(tagMaps[i])))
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
    if (tags) return fromVorbis(tags[0])
    // Not expected; keep the old line-based read rather than fail the file.
    log.warn('tags', 'metaflac --list output not understood; multi-line values may be cut', { path: filePath })
    const { stdout } = await runTool(
      this.bins.metaflac, ['--export-tags-to=-', filePath],
      { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: filePath }
    )
    return fromVorbis(this.parseVorbisComments(stdout))
  }

  private async writeFlac(filePath: string, tags: TagMap): Promise<void> {
    const { set, remove } = toVorbis(tags)
    const removeArgs = remove.map(name => `--remove-tag=${name}`)
    // Write tags via stdin (--import-tags-from=-) so non-ASCII values are sent as
    // UTF-8 bytes directly, avoiding locale-dependent command-line argument encoding.
    const { tagLines, multiline } = this.splitFlacTags(set)
    const dir = multiline.length > 0 ? await mkdtemp(path.join(tmpdir(), 'gt-tags-')) : null
    try {
      const fileArgs = dir ? await this.setTagFromFileArgs(multiline, dir) : []
      // An empty value only removes, so there may be nothing to import
      const importArgs = tagLines === '\n' ? [] : ['--import-tags-from=-']
      if (removeArgs.length + importArgs.length + fileArgs.length === 0) return
      await this.metaflacImportStdin(filePath, [...removeArgs, ...importArgs, ...fileArgs, filePath], importArgs.length ? tagLines : '')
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

  // Removes each key's own name only
  private vorbisRemoveNames(keys: string[]): string[] {
    return [...new Set(keys.map(vorbisName))]
  }

  private async removeFlac(filePath: string, keys: string[]): Promise<void> {
    // metaflac matches field names case-insensitively
    await runTool(this.bins.metaflac, [...this.vorbisRemoveNames(keys).map(k => `--remove-tag=${k}`), filePath],
      { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: filePath })
  }

  // --- OGG (vorbiscomment) ---

  private async removeOgg(filePath: string, keys: string[]): Promise<void> {
    // -e -R as for writes, so the comments that stay keep line breaks and UTF-8
    await runTool(this.bins.vorbiscomment, ['-e', '-R', ...this.vorbisRemoveNames(keys).flatMap(k => ['-d', k]), filePath],
      { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  private async readOgg(filePath: string): Promise<TagMap> {
    return fromVorbis(await this.readOggComments(filePath))
  }

  /** The file's comments under their own names, in lower case. */
  private async readOggComments(filePath: string): Promise<TagMap> {
    // -e escapes line breaks and backslashes so each comment is one line.
    const { stdout } = await runTool(this.bins.vorbiscomment, ['-l', '-e', '-R', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
    const tags: TagMap = {}
    for (const line of stdout.split('\n')) this.addVorbisComment(tags, unescapeVorbis(line))
    return tags
  }

  private async writeOgg(filePath: string, tags: TagMap): Promise<void> {
    // vorbiscomment -w replaces ALL tags — read existing first and merge so we
    // don't wipe fields the caller didn't include.
    const existing = await this.readOggComments(filePath).catch(() => ({}) as TagMap)
    const { set, remove } = toVorbis(tags)
    const cleared = new Set(remove.map(name => name.toLowerCase()))
    const merged: TagMap = Object.fromEntries(Object.entries(existing).filter(([name]) => !cleared.has(name)))
    Object.assign(merged, set)
    const tagArgs = Object.entries(merged).flatMap(([k, v]) =>
      (Array.isArray(v) ? v : [v]).flatMap(val => ['-t', `${k.toUpperCase()}=${escapeVorbis(val)}`])
    )
    await runTool(this.bins.vorbiscomment, ['-w', '-e', '-R', ...tagArgs, filePath], { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  // --- MP3 (id3v2) ---

  // node-id3 handles both ID3v2.3 and ID3v2.4; the id3v2 CLI only understands
  // v2.3 and silently falls back to ID3v1 on v2.4 files, losing all v2 data.
  // Tags are read from and written to the raw frames, so each key maps to
  // exactly one frame (see standardTags.ts).
  private readMp3Raw(filePath: string): RawId3 {
    return NodeID3.read(filePath, { onlyRaw: true }) as RawId3
  }

  private async readMp3(filePath: string): Promise<TagMap> {
    const raw = this.readMp3Raw(filePath)
    const tags: TagMap = {}
    const add = (key: string, value: unknown) => {
      if (typeof value !== 'string' || value === '') return
      const existing = tags[key]
      tags[key] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value]
    }
    const txxxFrames = asArray(raw.TXXX)

    for (const [key, spec] of id3Entries) {
      switch (spec.kind) {
        case 'text': add(key, raw[spec.id]); break
        case 'number': {
          // 0 means none: a total with no number is stored as 0/N
          const part = String(raw[spec.id] ?? '').split('/')[spec.part]?.trim()
          if (part && Number(part) !== 0) add(key, part)
          break
        }
        case 'date': add(key, raw.TDRC ?? raw.TYER); break
        case 'comment': add(key, (raw.COMM as { text?: string } | undefined)?.text); break
        case 'lyrics': add(key, (raw.USLT as { text?: string } | undefined)?.text); break
        case 'txxx': {
          const frame = txxxFrames.find(f => sameName(f.description, spec.desc))
          add(key, frame?.value)
          break
        }
        case 'ufid': {
          const frame = asArray(raw.UFID).find(f => f.ownerIdentifier === spec.owner)
          if (frame?.identifier) add(key, Buffer.from(frame.identifier).toString('latin1'))
          break
        }
        case 'people':
          for (const [role, name] of peoplePairs(raw[spec.id])) {
            if (spec.role !== undefined) { if (role === spec.role) add(key, name) }
            // Picard's Vorbis form of a TMCL credit is "Name (instrument)"
            else add(key, role && role !== 'performer' ? `${name} (${role})` : name)
          }
          break
      }
    }

    // Other TXXX frames are custom tags. One whose name would read as a
    // known key (TXXX:LYRICS, as older versions wrote it) is keyed
    // otherNameKey(name), next to the standard field.
    const standard = id3Entries.flatMap(([, s]) => s.kind === 'txxx' ? [s.desc] : [])
    for (const frame of txxxFrames) {
      if (frame.description == null || frame.value == null) continue
      if (standard.some(d => sameName(d, frame.description))) continue
      const name = frame.description.toLowerCase()
      const key = isKnownKey(name, 'id3') ? otherNameKey(name) : name
      if (!(key in tags)) tags[key] = frame.value
    }
    return tags
  }

  private async writeMp3(filePath: string, tags: TagMap): Promise<void> {
    const raw = this.readMp3Raw(filePath)
    this.applyMp3Tags(raw, tags)
    const result = NodeID3.write(raw as Parameters<typeof NodeID3.write>[0], filePath)
    if (result instanceof Error) throw result
  }

  /** Sets each key's frame in raw; an empty value removes it. */
  private applyMp3Tags(raw: RawId3, tags: TagMap): void {
    const first = (value: TagValue | undefined) => Array.isArray(value) ? value[0] : value
    const setText = (id: string, value: string | undefined) => {
      if (value) raw[id] = value
      else delete raw[id]
    }
    let txxxFrames = asArray(raw.TXXX)
    const setTxxx = (desc: string, value: string | undefined) => {
      // Keep the name's case as found in the file (replaygain_track_gain...)
      const found = txxxFrames.find(f => sameName(f.description, desc))
      txxxFrames = txxxFrames.filter(f => !sameName(f.description, desc))
      if (value) txxxFrames.push({ description: found?.description ?? desc, value })
    }

    // Number and total share one frame: "n/total". A number given as "n/total"
    // sets the total too, unless the total is given on its own.
    const numbers: Partial<Record<'TRCK' | 'TPOS', Array<string | undefined>>> = {}
    const explicitTotal = new Set<string>()
    for (const [key, value] of Object.entries(tags)) {
      const spec = id3Spec(key)
      if (spec?.kind !== 'number') continue
      const parts = numbers[spec.id] ??= String(raw[spec.id] ?? '').split('/').slice(0, 2)
      if (spec.part === 1) { parts[1] = first(value); explicitTotal.add(spec.id); continue }
      const [num, total] = (first(value) ?? '').split('/')
      parts[0] = num
      if (total && !explicitTotal.has(spec.id)) parts[1] = total
    }
    // ID3 has no form for a total alone, so that is written as 0/N, as M4A
    // stores it. Both empty removes the frame.
    const isSet = (v: string | undefined) => !!v && Number(v) !== 0
    for (const [id, [num, total]] of Object.entries(numbers)) {
      setText(id, isSet(total) ? `${isSet(num) ? num : '0'}/${total}` : isSet(num) ? num : undefined)
    }

    const people: Partial<Record<'TIPL' | 'TMCL', Array<[string, string]>>> = {}
    for (const [key, value] of Object.entries(tags)) {
      const values = (Array.isArray(value) ? value : [value]).filter(v => v !== '')
      const val = values[0]
      const spec = id3Spec(key)
      if (!spec) { setTxxx(customName(key), val); continue }
      switch (spec.kind) {
        case 'text': setText(spec.id, val); break
        case 'number': break
        case 'date':
          // Reads prefer the recording time (TDRC, written by Picard and ID3v2.4
          // taggers) over the year (TYER), so write both: otherwise an existing
          // TDRC hides the new date and the write looks like it failed.
          setText('TDRC', val)
          setText('TYER', val ? (val.match(/\d{4}/)?.[0] ?? val) : undefined)
          if (!val) delete raw.TDAT
          break
        case 'comment':
          if (val) raw.COMM = { language: 'eng', shortText: '', text: val }
          else delete raw.COMM
          break
        case 'lyrics':
          // Language unknown ("XXX"), no description, as Picard reads it
          if (val) raw.USLT = { language: 'XXX', shortText: '', text: val }
          else delete raw.USLT
          break
        case 'txxx': setTxxx(spec.desc, val); break
        case 'ufid': {
          const others = asArray(raw.UFID).filter(f => f.ownerIdentifier !== spec.owner)
          const ufids = val ? [...others, { ownerIdentifier: spec.owner, identifier: Buffer.from(val, 'latin1') }] : others
          if (ufids.length) raw.UFID = ufids
          else delete raw.UFID
          break
        }
        case 'people': {
          const pairs = people[spec.id] ??= peoplePairs(raw[spec.id])
          if (spec.role !== undefined) {
            const role = spec.role
            const kept = pairs.filter(([r]) => r !== role)
            pairs.splice(0, pairs.length, ...kept, ...values.map(v => [role, v] as [string, string]))
          } else {
            // "Name (instrument)" back to an instrument credit
            pairs.splice(0, pairs.length, ...values.map(v => {
              const m = v.match(/^(.*\S)\s+\(([^()]+)\)$/)
              return (m ? [m[2], m[1]] : ['performer', v]) as [string, string]
            }))
          }
          break
        }
      }
    }
    for (const [id, pairs] of Object.entries(people)) setText(id, pairs.length ? joinPeople(pairs) : undefined)
    if (txxxFrames.length) raw.TXXX = txxxFrames
    else delete raw.TXXX
  }

  private async removeMp3(filePath: string, names: string[]): Promise<void> {
    // An empty value removes the frame (or the role, or the total) that holds the key
    const raw = this.readMp3Raw(filePath)
    const before = JSON.stringify(raw)
    this.applyMp3Tags(raw, Object.fromEntries(names.map(n => [n, ''])))
    if (JSON.stringify(raw) === before) return
    const result = NodeID3.write(raw as Parameters<typeof NodeID3.write>[0], filePath)
    if (result instanceof Error) throw result
  }

  // --- M4A (AtomicParsley) ---

  private async removeM4a(filePath: string, names: string[]): Promise<void> {
    const args: string[] = [filePath]
    const specs = names.map(n => ({ name: n, spec: mp4Spec(n) }))
    for (const atom of await this.listM4aAtoms(filePath)) {
      const freeform = freeformName(atom)
      if (freeform) {
        // A standard freeform name, or the name of a custom tag
        const remove = specs.some(({ name, spec }) =>
          spec ? spec.kind === 'freeform' && sameName(spec.name, freeform) : sameName(customName(name), freeform))
        if (remove) args.push('--manualAtomRemove', `moov.udta.meta.ilst.----.name:[${freeform}]`)
        continue
      }
      const remove = specs.some(({ spec }) =>
        spec?.kind === 'atom' && (spec.atom === atom.name || (spec.atom === '©gen' && atom.name === 'gnre')))
      if (remove) args.push('--manualAtomRemove', `moov.udta.meta.ilst.${atom.name}`)
    }
    // The number and the total share one atom: rewrite it with what is left
    const removes = (key: string) => names.some(n => mp4Spec(n) === mp4Spec(key))
    if (M4A_NUMBER_ATOMS.some(([, numberKey, totalKey]) => removes(numberKey) || removes(totalKey))) {
      const existing = await this.readM4a(filePath)
      const first = (value: TagValue | undefined) => Array.isArray(value) ? value[0] : value
      for (const [atom, numberKey, totalKey, flag] of M4A_NUMBER_ATOMS) {
        if (!removes(numberKey) && !removes(totalKey)) continue
        if (!existing[numberKey] && !existing[totalKey]) continue
        const number = removes(numberKey) ? undefined : first(existing[numberKey])
        const total = removes(totalKey) ? undefined : first(existing[totalKey])
        args.push(...m4aNumberArgs(atom, flag, number, total))
      }
    }
    if (args.length === 1) return
    args.push('--overWrite')
    await runTool(this.bins.AtomicParsley, args, { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }

  private async readM4a(filePath: string): Promise<TagMap> {
    const atoms = await this.listM4aAtoms(filePath)
    const tags: TagMap = {}
    const set = (key: string, value: string | undefined) => {
      if (value !== undefined && value !== '' && !(key in tags)) tags[key] = value
    }
    for (const [key, spec] of mp4Entries) {
      if (spec.kind === 'atom') {
        set(key, atoms.find(a => a.freeform === undefined && a.name === spec.atom)?.value.trim())
        // Numeric genre (gnre) when there is no text genre
        if (key === 'genre') set(key, atoms.find(a => a.name === 'gnre')?.value.trim())
      } else if (spec.kind === 'number') {
        const value = atoms.find(a => a.freeform === undefined && a.name === spec.atom)?.value.trim() ?? ''
        const number = value.match(/^(\d+)(?:\s+of\s+(\d+))?$/)
        // 0 means none: a total with no number is stored as 0 of N
        const part = number?.[spec.part + 1]
        if (part && Number(part) !== 0) set(key, part)
      } else {
        set(key, atoms.find(a => sameName(freeformName(a), spec.name))?.value.trim())
      }
    }

    // Other freeform atoms are custom tags. One whose name would read as a
    // known key (----:LYRICS, as older versions wrote it) is keyed
    // otherNameKey(name), next to the standard field.
    const standard = mp4Entries.flatMap(([, s]) => s.kind === 'freeform' ? [s.name] : [])
    for (const atom of atoms) {
      const name = freeformName(atom)
      if (!name || standard.some(s => sameName(s, name))) continue
      const lower = name.toLowerCase()
      set(isKnownKey(lower, 'mp4') ? otherNameKey(lower) : lower, atom.value.trim())
    }
    return tags
  }

  private async listM4aAtoms(filePath: string): Promise<M4aAtom[]> {
    const { stdout } = await runTool(this.bins.AtomicParsley, [filePath, '-t'], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
    // Each atom prints as `Atom "©nam" contains: value`, or for freeform atoms
    // `Atom "----" [com.apple.iTunes;NAME] contains: value`. A multi-line value
    // carries on over the following lines, so any line that does not start a
    // new atom belongs to the value before it.
    const atoms: M4aAtom[] = []
    for (const line of stdout.replace(/^\uFEFF/, '').split('\n')) {
      const m = line.match(/^Atom "(.{4})" (?:\[([^\]]*)\] )?contains: (.*)$/)
      if (m) atoms.push({ name: m[1], freeform: m[2], value: m[3] })
      else if (atoms.length > 0) atoms[atoms.length - 1].value += '\n' + line
    }
    return atoms
  }

  private async writeM4a(filePath: string, tags: TagMap): Promise<void> {
    const args: string[] = [filePath]
    const first = (value: TagValue | undefined) => Array.isArray(value) ? value[0] : value
    const keyFor = (atom: string, part: 0 | 1) =>
      Object.keys(tags).find(k => { const s = mp4Spec(k); return s?.kind === 'number' && s.atom === atom && s.part === part })
    const hasNumbers = Object.keys(tags).some(k => mp4Spec(k)?.kind === 'number')
    const existing = hasNumbers ? await this.readM4a(filePath) : {}
    for (const [atom, numberKey, totalKey, flag] of M4A_NUMBER_ATOMS) {
      const numberIn = keyFor(atom, 0)
      const totalIn = keyFor(atom, 1)
      if (!numberIn && !totalIn) continue
      // A value missing from tags keeps the file's own; an empty one removes it
      const rawNumber = first(numberIn ? tags[numberIn] : undefined) ?? first(existing[numberKey]) ?? ''
      const [number, embeddedTotal] = rawNumber.split('/')
      const total = first(totalIn ? tags[totalIn] : undefined) ?? embeddedTotal ?? first(existing[totalKey])
      if (!number && !total && !existing[numberKey] && !existing[totalKey]) continue
      args.push(...m4aNumberArgs(atom, flag, number, total))
    }
    // Freeform names already in the file, so a write replaces the atom
    // whatever the case of its name instead of adding a second one
    const hasFreeform = Object.keys(tags).some(k => { const s = mp4Spec(k); return !s || s.kind === 'freeform' })
    const freeforms = hasFreeform ? (await this.listM4aAtoms(filePath)).map(freeformName).filter((f): f is string => !!f) : []
    for (const [key, value] of Object.entries(tags)) {
      const spec = mp4Spec(key)
      if (spec?.kind === 'number') continue
      let val = first(value) ?? ''
      if (spec?.kind === 'atom') {
        // tmpo holds a whole number
        if (spec.atom === 'tmpo' && val !== '' && Number.isFinite(Number(val))) val = String(Math.round(Number(val)))
        args.push(spec.flag, val)
      } else {
        const wanted = spec?.kind === 'freeform' ? spec.name : customName(key)
        const found = freeforms.find(f => sameName(f, wanted))
        if (val !== '') args.push('--rDNSatom', val, `name=${found ?? wanted}`, 'domain=com.apple.iTunes')
        else if (found) args.push('--manualAtomRemove', `moov.udta.meta.ilst.----.name:[${found}]`)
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

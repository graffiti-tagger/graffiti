// FLAC files, through metaflac. Tags are Vorbis comments.
import { copyFile, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { BaseTagDriver, uniqueTypes, type FileInfo, type TagMap } from './ITagDriver.js'
import { extractAllFlacArt } from '../art.js'
import type { VorbisKeyTable } from './standardTags.js'
import { fromVorbis, parseFlacCommentList, parseVorbisComments, toVorbis, vorbisRemoveNames } from './vorbisComments.js'
import { batchTimeout, byFolder, DEFAULT_BINS, extOf, formatDuration, MAX_BUFFER } from './cliTools.js'
import { replaceViaWorkFile } from '../workFile.js'
import { runTool, tagWriteTimeout, TAG_TOOL_TIMEOUT_MS } from '../runTool.js'
import { log } from '../eventLog.js'

// metaflac uses the process locale to encode/decode tag values. Without an
// explicit UTF-8 locale, non-ASCII characters are corrupted (replaced with #
// on write, transliterated on read). Always force UTF-8 for all metaflac calls.
// C.UTF-8 is a glibc built-in on Linux (no locale-gen needed) and works on macOS.
// Plain C locale replaces each non-ASCII byte with '#', corrupting tags like "Leftöver Crack".
const METAFLAC_ENV = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }

export interface FlacDriverOptions {
  /** Read a folder's files with one metaflac call (default true). */
  batch?: boolean
}

export class FlacDriver extends BaseTagDriver {
  readonly name = 'flac'
  private readonly batch: boolean

  constructor(
    private readonly keys: VorbisKeyTable,
    private readonly metaflac: string = DEFAULT_BINS.metaflac,
    opts: FlacDriverOptions = {},
  ) {
    super()
    this.batch = opts.batch ?? true
  }

  canHandle(filePath: string): boolean {
    return extOf(filePath) === '.flac'
  }

  async readTags(filePath: string): Promise<TagMap> {
    const tags = parseFlacCommentList(await this.listComments([filePath], TAG_TOOL_TIMEOUT_MS, filePath), [filePath])
    if (tags) return fromVorbis(tags[0], this.keys)
    // Not expected; keep the old line-based read rather than fail the file.
    log.warn('tags', 'metaflac --list output not understood; multi-line values may be cut', { path: filePath })
    const { stdout } = await runTool(
      this.metaflac, ['--export-tags-to=-', filePath],
      { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: filePath }
    )
    return fromVorbis(parseVorbisComments(stdout), this.keys)
  }

  async writeTags(filePath: string, tags: TagMap): Promise<void> {
    const { set, remove } = toVorbis(tags, this.keys)
    const removeArgs = remove.map(name => `--remove-tag=${name}`)
    // Write tags via stdin (--import-tags-from=-) so non-ASCII values are sent as
    // UTF-8 bytes directly, avoiding locale-dependent command-line argument encoding.
    const { tagLines, multiline } = splitFlacTags(set)
    const dir = multiline.length > 0 ? await mkdtemp(path.join(tmpdir(), 'gt-tags-')) : null
    try {
      const fileArgs = dir ? await setTagFromFileArgs(multiline, dir) : []
      // An empty value only removes, so there may be nothing to import
      const importArgs = tagLines === '\n' ? [] : ['--import-tags-from=-']
      if (removeArgs.length + importArgs.length + fileArgs.length === 0) return
      await this.edit(filePath, [...removeArgs, ...importArgs, ...fileArgs], importArgs.length ? tagLines : '')
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async removeTags(filePath: string, keys: string[]): Promise<void> {
    const names = [...new Set(keys.map(k => k.toLowerCase()))]
    if (names.length === 0) return
    // metaflac matches field names case-insensitively
    await this.edit(filePath, vorbisRemoveNames(names, this.keys).map(k => `--remove-tag=${k}`), '')
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    let duration: string | undefined
    try {
      const [samplesOut, rateOut] = await Promise.all([
        runTool(this.metaflac, ['--show-total-samples', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: filePath }),
        runTool(this.metaflac, ['--show-sample-rate', filePath], { timeoutMs: TAG_TOOL_TIMEOUT_MS, file: filePath }),
      ])
      const totalSamples = parseInt(samplesOut.stdout.trim())
      const sampleRate = parseInt(rateOut.stdout.trim())
      if (totalSamples > 0 && sampleRate > 0) {
        duration = formatDuration(Math.round(totalSamples / sampleRate))
      }
    } catch { /* leave duration undefined */ }
    return { path: filePath, format: 'flac', duration }
  }

  override async readPictureTypes(filePath: string): Promise<number[]> {
    return uniqueTypes((await extractAllFlacArt(filePath)).map(a => a.pictureType))
  }

  // --- Batch overrides: one metaflac call per folder ---

  override async readTagsBatch(filePaths: string[]): Promise<Map<string, TagMap>> {
    if (!this.batch) return super.readTagsBatch(filePaths)
    const result = new Map<string, TagMap>()
    for (const files of byFolder(filePaths)) {
      // Each file's block starts with a "<file>:METADATA block #" line, which
      // marks where each file starts. Tag order never decides boundaries.
      const stdout = await this.listComments(files, batchTimeout(files), path.dirname(files[0]))
      const tagMaps = parseFlacCommentList(stdout, files)
      if (!tagMaps) {
        // Output not understood: read files one by one instead.
        log.warn('tags', 'metaflac batch output not understood; reading the files one by one', { path: path.dirname(files[0]) })
        const fallback = await Promise.all(files.map(f => this.readTagsOrWarn(f)))
        files.forEach((f, i) => { if (fallback[i]) result.set(f, fallback[i]) })
      } else {
        files.forEach((f, i) => result.set(f, fromVorbis(tagMaps[i], this.keys)))
      }
    }
    return result
  }

  override async readDurationsBatch(filePaths: string[]): Promise<Map<string, string | null>> {
    if (!this.batch) return super.readDurationsBatch(filePaths)
    const result = new Map<string, string | null>()
    for (const files of byFolder(filePaths)) {
      try {
        const opts = { timeoutMs: batchTimeout(files), maxBuffer: MAX_BUFFER, file: path.dirname(files[0]) }
        const [samplesOut, rateOut] = await Promise.all([
          runTool(this.metaflac, ['--show-total-samples', ...files], opts),
          runTool(this.metaflac, ['--show-sample-rate', ...files], opts),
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
    return result
  }

  // metaflac edits a file in place, so it works on a copy that is renamed
  // over the original when done: a failed or cut-off write can't leave half a file.
  private async edit(filePath: string, args: string[], input: string): Promise<void> {
    const timeoutMs = await tagWriteTimeout([filePath])
    await replaceViaWorkFile(filePath, async work => {
      await copyFile(filePath, work)
      await runTool(this.metaflac, [...args, work], { timeoutMs, maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, input, file: filePath })
    })
  }

  // Lists the Vorbis comment block of each file. Unlike --export-tags-to, this
  // prefixes every line metaflac writes with "<file>:" and gives the block's
  // byte length and comment count, so a value that spans several lines (or
  // has a line like "TITLE=x" in it) can be told apart from the next tag.
  private async listComments(files: string[], timeoutMs: number, label: string): Promise<string> {
    const { stdout } = await runTool(
      this.metaflac,
      ['--no-utf8-convert', '--with-filename', '--list', '--block-type=VORBIS_COMMENT', ...files],
      { timeoutMs, maxBuffer: MAX_BUFFER, env: METAFLAC_ENV, file: label }
    )
    return stdout
  }
}

// --import-tags-from reads one NAME=VALUE per line, so the extra lines of a
// multi-line value would become tags of their own. Those values go through
// --set-tag-from-file instead, which stores the file's bytes as the value.
// All values of such a key go that way so their order is kept.
function splitFlacTags(tags: TagMap): { tagLines: string; multiline: Array<[string, string]> } {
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

async function setTagFromFileArgs(values: Array<[string, string]>, dir: string): Promise<string[]> {
  return Promise.all(values.map(async ([key, val], i) => {
    const file = path.join(dir, `value-${i}.txt`)
    await writeFile(file, val, 'utf8')
    return `--set-tag-from-file=${key}=${file}`
  }))
}

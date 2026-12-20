// M4A files, through AtomicParsley. With --overWrite it writes a new file
// and renames it over the original, so its writes are already atomic.
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { BaseTagDriver, type FileInfo, type PictureImage, type TagMap, type TagValue } from './ITagDriver.js'
import { customName, MP4_ATOM_FLAGS, otherNameKey, sameName, type Mp4KeyTable } from './standardTags.js'
import { freeformName, M4A_NUMBER_ATOMS, m4aNumberArgs, m4aOther, m4aRemoveArgs, parseAtomList, type M4aAtom } from './m4aAtoms.js'
import { DEFAULT_BINS, extOf, formatDuration, MAX_BUFFER } from './cliTools.js'
import { mp4Seconds } from './audioLength.js'
import { runTool, tagWriteTimeout, TAG_TOOL_TIMEOUT_MS } from '../runTool.js'
import { replaceViaWorkFile } from '../workFile.js'

/** Why an image can't go into an M4A file's covr, or null. */
export function m4aArtProblem(pictureType: number, mimeType: string): string | null {
  // Type 0 ("Other") counts as a front cover in health
  if (pictureType !== 3 && pictureType !== 0) return 'M4A files hold a front cover only: covr has no picture types'
  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') return 'M4A cover art must be JPEG or PNG'
  return null
}

const first = (value: TagValue | undefined) => Array.isArray(value) ? value[0] : value

export class M4aDriver extends BaseTagDriver {
  readonly name = 'm4a'
  // Atoms that hold one of the table's keys, or the cover art
  private readonly mappedAtoms: Set<string>

  constructor(
    private readonly keys: Mp4KeyTable,
    private readonly atomicParsley: string = DEFAULT_BINS.AtomicParsley,
  ) {
    super()
    this.mappedAtoms = new Set([
      ...keys.entries.flatMap(([, s]) => s.kind === 'freeform' ? [] : [s.atom]), 'gnre', 'covr',
    ])
  }

  canHandle(filePath: string): boolean {
    return extOf(filePath) === '.m4a'
  }

  async readTags(filePath: string): Promise<TagMap> {
    const atoms = await this.listAtoms(filePath)
    const tags: TagMap = {}
    const set = (key: string, value: string | undefined) => {
      if (value !== undefined && value !== '' && !(key in tags)) tags[key] = value
    }
    for (const [key, spec] of this.keys.entries) {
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
    const standard = this.keys.entries.flatMap(([, s]) => s.kind === 'freeform' ? [s.name] : [])
    for (const atom of atoms) {
      const name = freeformName(atom)
      if (!name || standard.some(s => sameName(s, name))) continue
      const lower = name.toLowerCase()
      set(this.keys.isKnown(lower) ? otherNameKey(lower) : lower, atom.value.trim())
    }

    // Every other atom is a tag of its own (see m4aOther)
    for (const atom of atoms) {
      if (atom.name === '----') {
        const ff = atom.freeform?.match(/^([^;]+);(.+)$/)
        if (ff && ff[1] !== 'com.apple.iTunes') set(otherNameKey(`----:${ff[1]}:${ff[2]}`), atom.value.trim())
      } else if (!this.mappedAtoms.has(atom.name)) {
        set(otherNameKey(atom.name), atom.value.trim())
      }
    }
    return tags
  }

  async writeTags(filePath: string, tags: TagMap): Promise<void> {
    const args: string[] = [filePath]
    const keyFor = (atom: string, part: 0 | 1) =>
      Object.keys(tags).find(k => { const s = this.keys.spec(k); return s?.kind === 'number' && s.atom === atom && s.part === part })
    const hasNumbers = Object.keys(tags).some(k => this.keys.spec(k)?.kind === 'number')
    const existing = hasNumbers ? await this.readTags(filePath) : {}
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
    const hasFreeform = Object.keys(tags).some(k => { const s = this.keys.spec(k); return !s || s.kind === 'freeform' })
    const atoms = hasFreeform ? await this.listAtoms(filePath) : []
    const freeforms = atoms.map(freeformName).filter((f): f is string => !!f)
    for (const [key, value] of Object.entries(tags)) {
      const spec = this.keys.spec(key)
      if (spec?.kind === 'number') continue
      let val = first(value) ?? ''
      const other = spec ? undefined : m4aOther(key, atoms)
      if (other) {
        // A value it already has leaves the atom as it is: some atoms read
        // back as text AtomicParsley can't write (rtng, stik...)
        if (val === (other.atom?.value.trim() ?? '')) continue
        if (val === '') args.push(...m4aRemoveArgs(other))
        else if (other.kind === 'freeform') {
          // AtomicParsley replaces only com.apple.iTunes atoms; others it adds to
          if (other.atom) args.push(...m4aRemoveArgs(other))
          args.push('--rDNSatom', val, `name=${other.name}`, `domain=${other.domain}`)
        }
        else {
          const flag = MP4_ATOM_FLAGS[other.name.toLowerCase()]
          if (!flag) throw new Error(`The M4A atom "${other.name}" can be removed but not set`)
          args.push(...flag, val)
        }
      } else if (spec?.kind === 'atom') {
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
    await this.run(filePath, args)
  }

  async removeTags(filePath: string, keys: string[]): Promise<void> {
    let names = [...new Set(keys.map(k => k.toLowerCase()))]
    if (names.length === 0) return
    const args: string[] = [filePath]
    const atoms = await this.listAtoms(filePath)
    for (const name of names) {
      const other = m4aOther(name, atoms)
      if (other?.atom) args.push(...m4aRemoveArgs(other))
    }
    names = names.filter(n => !m4aOther(n, atoms))
    const specs = names.map(n => ({ name: n, spec: this.keys.spec(n) }))
    for (const atom of atoms) {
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
    const removes = (key: string) => names.some(n => this.keys.spec(n) === this.keys.spec(key))
    if (M4A_NUMBER_ATOMS.some(([, numberKey, totalKey]) => removes(numberKey) || removes(totalKey))) {
      const existing = await this.readTags(filePath)
      for (const [atom, numberKey, totalKey, flag] of M4A_NUMBER_ATOMS) {
        if (!removes(numberKey) && !removes(totalKey)) continue
        if (!existing[numberKey] && !existing[totalKey]) continue
        const number = removes(numberKey) ? undefined : first(existing[numberKey])
        const total = removes(totalKey) ? undefined : first(existing[totalKey])
        args.push(...m4aNumberArgs(atom, flag, number, total))
      }
    }
    await this.run(filePath, args)
  }

  async readFileInfo(filePath: string): Promise<FileInfo> {
    const secs = await mp4Seconds(filePath)
    return { path: filePath, format: 'm4a', duration: secs === null ? undefined : formatDuration(Math.round(secs)) }
  }

  // M4A keeps artwork in covr with no picture type: it is the front cover
  override async readPictureTypes(filePath: string): Promise<number[]> {
    return (await this.listAtoms(filePath)).some(a => a.name === 'covr') ? [3] : []
  }

  async readPictures(filePath: string): Promise<PictureImage[]> {
    if (!(await this.readPictureTypes(filePath)).length) return []
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-m4a-art-'))
    try {
      await runTool(this.atomicParsley, [filePath, '--extractPixToPath', path.join(tmpDir, 'art')], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
      // art_artwork_1.jpg, art_artwork_2.png...
      const names = (await fs.readdir(tmpDir)).sort((a, b) => (Number(/(\d+)\.\w+$/.exec(a)?.[1]) || 0) - (Number(/(\d+)\.\w+$/.exec(b)?.[1]) || 0))
      return Promise.all(names.map(async name => ({
        data: await fs.readFile(path.join(tmpDir, name)),
        mimeType: path.extname(name).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg',
        pictureType: 3,
      })))
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  }

  /**
   * Replaces the cover: the first covr image. Other covr images (another tool
   * may store a back cover there) are kept, in order. covr has no picture
   * types, so it takes a front cover only. Other atoms keep their values.
   */
  async setPicture(filePath: string, image: PictureImage): Promise<void> {
    const problem = m4aArtProblem(image.pictureType, image.mimeType)
    if (problem) throw new Error(problem)
    const kept = (await this.readPictures(filePath)).slice(1)
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-m4a-art-'))
    try {
      const files: string[] = []
      for (const [i, img] of [image, ...kept].entries()) {
        const file = path.join(tmpDir, `${i}${img.mimeType === 'image/png' ? '.png' : '.jpg'}`)
        await fs.writeFile(file, img.data)
        files.push(file)
      }
      // covr is rewritten as a whole: the new cover first, then the others
      await this.rewrite(filePath, ['--artwork', 'REMOVE_ALL', ...files.flatMap(f => ['--artwork', f])])
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  }

  async removePictures(filePath: string): Promise<void> {
    if ((await this.readPictureTypes(filePath)).length) await this.rewrite(filePath, ['--artwork', 'REMOVE_ALL'])
  }

  /** Runs AtomicParsley into a work file that is renamed over the original. */
  private async rewrite(filePath: string, args: string[]): Promise<void> {
    const timeoutMs = await tagWriteTimeout([filePath])
    await replaceViaWorkFile(filePath, work =>
      runTool(this.atomicParsley, [filePath, ...args, '--output', work], { timeoutMs, maxBuffer: MAX_BUFFER, file: filePath }).then(() => {}))
  }

  private async listAtoms(filePath: string): Promise<M4aAtom[]> {
    const { stdout } = await runTool(this.atomicParsley, [filePath, '-t'], { timeoutMs: TAG_TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER, file: filePath })
    return parseAtomList(stdout)
  }

  /** Runs AtomicParsley with these arguments (the file first), if there is anything to do. */
  private async run(filePath: string, args: string[]): Promise<void> {
    if (args.length === 1) return
    await runTool(this.atomicParsley, [...args, '--overWrite'], { timeoutMs: await tagWriteTimeout([filePath]), maxBuffer: MAX_BUFFER, file: filePath })
  }
}

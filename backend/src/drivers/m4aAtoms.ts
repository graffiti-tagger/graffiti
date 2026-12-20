// M4A atoms as AtomicParsley lists and writes them.
import { MP4_ATOM_FLAGS, otherName, sameName } from './standardTags.js'

export interface M4aAtom { name: string; freeform?: string; value: string }

export const M4A_NUMBER_ATOMS = [
  ['trkn', 'tracknumber', 'tracktotal', '--tracknum'],
  ['disk', 'discnumber', 'disctotal', '--disk'],
] as const

/**
 * The atoms in `AtomicParsley <file> -t` output. Each atom prints as
 * `Atom "©nam" contains: value`, or for freeform atoms
 * `Atom "----" [com.apple.iTunes;NAME] contains: value`. A multi-line value
 * carries on over the following lines, so any line that does not start a
 * new atom belongs to the value before it.
 */
export function parseAtomList(stdout: string): M4aAtom[] {
  const atoms: M4aAtom[] = []
  for (const line of stdout.replace(/^﻿/, '').split('\n')) {
    const m = line.match(/^Atom "(.{4})" (?:\[([^\]]*)\] )?contains: (.*)$/)
    if (m) atoms.push({ name: m[1], freeform: m[2], value: m[3] })
    else if (atoms.length > 0) atoms[atoms.length - 1].value += '\n' + line
  }
  return atoms
}

// AtomicParsley arguments that set trkn or disk to a number and a total, or
// remove the atom when both are empty. The atom cannot hold a total without a
// number, so a total alone is written as 0 of N, as iTunes and AtomicParsley
// store it. (Picard drops a total with no number; this keeps it.)
export function m4aNumberArgs(atom: string, flag: string, number: string | undefined, total: string | undefined): string[] {
  const set = (v: string | undefined) => v !== undefined && v !== '' && Number(v) !== 0
  if (!set(number) && !set(total)) return ['--manualAtomRemove', `moov.udta.meta.ilst.${atom}`]
  if (!set(total)) return [flag, number!]
  return [flag, `${set(number) ? number : '0'}/${total}`]
}

/** NAME of a `----:com.apple.iTunes:NAME` atom */
export const freeformName = (a: M4aAtom) =>
  a.name === '----' ? a.freeform?.match(/^com\.apple\.iTunes;(.+)$/)?.[1] : undefined

export type M4aOther =
  | { kind: 'atom'; name: string; atom?: M4aAtom }
  | { kind: 'freeform'; domain: string; name: string; atom?: M4aAtom }

/**
 * The atom a "name:" key stands for in this file (see MP4_ATOM_FLAGS):
 * an ilst atom, or a freeform atom outside com.apple.iTunes. Undefined for
 * other keys, which are com.apple.iTunes freeform atoms.
 */
export function m4aOther(key: string, atoms: M4aAtom[]): M4aOther | undefined {
  const name = otherName(key.toLowerCase())
  if (name === undefined) return undefined
  const ff = name.match(/^----:([^:]+):(.+)$/)
  if (ff) {
    const atom = atoms.find(a => a.name === '----' && sameName(a.freeform, `${ff[1]};${ff[2]}`))
    const [domain, n] = atom ? [atom.freeform!.slice(0, ff[1].length), atom.freeform!.slice(ff[1].length + 1)] : [ff[1], ff[2]]
    return { kind: 'freeform', domain, name: n, atom }
  }
  const atom = atoms.find(a => a.name !== '----' && sameName(a.name, name))
  if (atom || MP4_ATOM_FLAGS[name] || /^©.{3}$/.test(name)) return { kind: 'atom', name: atom?.name ?? name, atom }
  return undefined
}

export const m4aRemoveArgs = (o: M4aOther) => o.kind === 'atom'
  ? ['--manualAtomRemove', `moov.udta.meta.ilst.${o.name}`]
  : ['--manualAtomRemove', `moov.udta.meta.ilst.----.name:[${o.name}]`]

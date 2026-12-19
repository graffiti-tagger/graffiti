import fs from 'fs/promises'
import { constants } from 'fs'
import type { Config } from './config.js'

const USES = {
  library: 'promote cannot move files into it and organize cannot rename them',
  inbox: 'imports cannot be saved to it, and promote cannot remove files from it, so they stay in the inbox',
  backup: 'replaced and deleted files cannot be backed up',
} as const

export type Folder = keyof typeof USES

/**
 * Problems with the configured folders that will make imports fail: missing,
 * not a folder, or not readable and writable by the user the app runs as.
 */
export async function folderProblems(
  config: Pick<Config, 'libraryPath' | 'inboxPath' | 'backupPath'>,
  access: (path: string, mode: number) => Promise<void> = fs.access,
): Promise<Array<{ folder: Folder; path: string; problem: string }>> {
  const folders: Array<[Folder, string]> = [['library', config.libraryPath], ['inbox', config.inboxPath], ['backup', config.backupPath]]
  const problems: Array<{ folder: Folder; path: string; problem: string }> = []
  const who = `uid ${process.getuid?.() ?? '?'}, gid ${process.getgid?.() ?? '?'}, groups ${process.getgroups?.().join(',') || 'none'}`
  for (const [folder, dir] of folders) {
    if (!dir) continue
    try {
      const stat = await fs.stat(dir)
      if (!stat.isDirectory()) { problems.push({ folder, path: dir, problem: `The ${folder} path ${dir} is not a folder` }); continue }
    } catch {
      problems.push({ folder, path: dir, problem: `The ${folder} folder ${dir} does not exist` })
      continue
    }
    try {
      await access(dir, constants.R_OK | constants.W_OK | constants.X_OK)
    } catch {
      problems.push({ folder, path: dir, problem: `The ${folder} folder ${dir} is not writable by this app (${who}): ${USES[folder]}` })
    }
  }
  return problems
}

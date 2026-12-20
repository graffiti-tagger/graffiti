import path from 'path'
import Database from 'better-sqlite3'
import { readConfig } from './config.js'
import { dbPath } from './db.js'
import { organizeLibrary, reviewLibraryPath } from './pipeline/organizeLibrary.js'

const usage = `Usage: node dist/organize-library-cli.js --dry-run | --apply

  --dry-run  List proposed moves without changing files or the database
  --apply    Move indexed files using the current path template
  --help     Show this help`

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage)
    return
  }
  if (args.length !== 1 || (args[0] !== '--dry-run' && args[0] !== '--apply')) {
    throw new Error(usage)
  }

  const dryRun = args[0] === '--dry-run'
  const config = await readConfig({ strict: true })
  if (!config.libraryPath) throw new Error('libraryPath not configured')
  const db = new Database(dbPath(), { readonly: dryRun, fileMustExist: true })
  try {
    if (!dryRun) db.pragma('foreign_keys = ON')
    const maxId = (db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM tracks').get() as { id: number }).id
    const page = db.prepare('SELECT id, path, tags_json FROM tracks WHERE id > ? AND id <= ? ORDER BY id LIMIT 500')
    let lastId = 0
    let scanned = 0
    let unchanged = 0
    let changed = 0
    let failed = 0
    const byFolder = new Map<string, Array<{ path: string; destination: string }>>()
    while (lastId < maxId) {
      const rows = page.all(lastId, maxId) as Array<{ id: number; path: string; tags_json: string }>
      if (!rows.length) break
      lastId = rows[rows.length - 1].id
      for (const row of rows) {
        scanned++
        const review = reviewLibraryPath(row, config)
        if (!review) {
          unchanged++
          continue
        }
        if (review.error) {
          failed++
          console.error(`ERROR ${JSON.stringify(review.path)}: ${review.error}`)
          continue
        }
        const destination = review.destination!
        if (dryRun) {
          changed++
          console.log(`WOULD MOVE ${JSON.stringify(review.path)} -> ${JSON.stringify(destination)}`)
          continue
        }
        const folder = path.dirname(review.path)
        if (!byFolder.has(folder)) byFolder.set(folder, [])
        byFolder.get(folder)!.push({ path: review.path, destination })
      }
    }
    // One call per source folder, so its other files (cover art, .cue...) can
    // follow when all of its audio goes to the same new folder
    for (const moves of byFolder.values()) {
      const { results, folders } = await organizeLibrary(moves, config, db)
      for (const move of moves) {
        const result = results.find(r => r.path === move.path)
        if (result?.error) {
          failed++
          console.error(`ERROR ${JSON.stringify(move.path)}: ${result.error}`)
        } else if (result?.destination) {
          changed++
          console.log(`MOVED ${JSON.stringify(move.path)} -> ${JSON.stringify(result.destination)}`)
        } else {
          failed++
          console.error(`ERROR ${JSON.stringify(move.path)}: track changed during processing`)
        }
      }
      for (const f of folders) {
        for (const name of f.moved) console.log(`MOVED ${JSON.stringify(path.join(f.folder, name))} -> ${JSON.stringify(path.join(f.destination!, name))}`)
        for (const { name, reason } of f.left) console.log(`LEFT ${JSON.stringify(path.join(f.folder, name))}: ${reason}`)
        if (f.removed) console.log(`REMOVED EMPTY FOLDER ${JSON.stringify(f.folder)}`)
      }
    }
    console.log(`Scanned: ${scanned}; unchanged: ${unchanged}; ${dryRun ? 'proposed' : 'moved'}: ${changed}; errors: ${failed}`)
    if (failed) process.exitCode = 1
  } finally {
    db.close()
  }
}

main().catch(error => {
  console.error((error as Error).message)
  process.exitCode = 1
})

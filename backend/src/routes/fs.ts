// The folder browser behind the Settings folder pickers.
import type { FastifyPluginAsync } from 'fastify'
import fs from 'fs/promises'
import path from 'path'
import type { CoreDeps } from './types.js'
import { pathString } from './schemas.js'

export type FsRouteDeps = Pick<CoreDeps, 'config'>

const lsQuery = {
  type: 'object',
  properties: {
    path: { ...pathString, minLength: 0 },
    showHidden: { type: 'string', enum: ['true', 'false'] },
  },
} as const

export const fsRoutes: FastifyPluginAsync<FsRouteDeps> = async (app, deps) => {
  app.get<{ Querystring: { path?: string; showHidden?: string } }>('/api/fs/ls', { schema: { querystring: lsQuery } }, async (req, reply) => {
    // Not confined to the library/inbox: the Settings pickers browse anywhere.
    // Returns names and types only, never file contents.
    const dirPath = req.query.path || (await deps.config()).libraryPath || '/'
    const showHidden = req.query.showHidden === 'true'
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true })
      const listed = entries
        .filter(e => showHidden || !e.name.startsWith('.'))
        .filter(e => e.isDirectory() || e.isFile())
        .map(e => ({
          name: e.name,
          path: path.join(dirPath, e.name),
          isDir: e.isDirectory(),
        }))
        .sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
          return a.name.localeCompare(b.name)
        })
      return {
        path: dirPath,
        parent: path.dirname(dirPath) !== dirPath ? path.dirname(dirPath) : null,
        entries: listed,
      }
    } catch (err: unknown) {
      reply.code(400)
      return { error: (err as Error).message }
    }
  })
}

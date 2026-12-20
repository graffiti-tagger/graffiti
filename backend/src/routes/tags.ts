// A file's tags (read and write) and the tag schema (definitions and
// vocabularies) the editors are built from.
import type { FastifyPluginAsync } from 'fastify'
import { getTagSchema, blockedReadOnlyKeys, TagSchemaError, upsertTagDefinition, deleteTagDefinition, upsertTagVocabularyValue } from '../db.js'
import { toLogicalTags } from '../tagKeys.js'
import { HttpError } from '../httpError.js'
import type { TagMap } from '../drivers/index.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { object, pathString, requiredString, shortString, tagMap, MAX_TAG_KEY_LENGTH } from './schemas.js'

export type TagRouteDeps = CoreDeps & TagIoDeps

const tagKey = { type: 'string', minLength: 1, maxLength: MAX_TAG_KEY_LENGTH } as const
const nullableString = { ...shortString, type: ['string', 'null'] } as const
const pathQuery = object({ path: pathString }, ['path'])

const definitionBody = object({
  key: tagKey,
  // The user's name for the tag; null or '' resets it to the default name
  label: nullableString,
  group: requiredString,
  sortOrder: { type: 'integer' },
  coreField: { type: 'boolean' },
  gridDefault: { type: 'boolean' },
  readOnly: { type: 'boolean' },
  placeholder: nullableString,
  notes: shortString,
}, ['key', 'group'])

export const tagRoutes: FastifyPluginAsync<TagRouteDeps> = async (app, deps) => {
  app.get('/api/tags/schema', async () => getTagSchema(deps.db()))

  app.put<{ Body: { key: string; label?: string | null; group: string; sortOrder?: number; coreField?: boolean; gridDefault?: boolean; readOnly?: boolean; placeholder?: string | null; notes?: string } }>(
    '/api/tags/schema/definitions', { schema: { body: definitionBody } }, async (req, reply) => {
      const b = req.body
      const db = deps.db()
      if (!getTagSchema(db).groups.some(g => g.key === b.group)) return reply.code(400).send({ error: `unknown group "${b.group}"` })
      try {
        upsertTagDefinition(db, { key: b.key, label: b.label, group: b.group, sortOrder: b.sortOrder, coreField: b.coreField, gridDefault: b.gridDefault, readOnly: b.readOnly, placeholder: b.placeholder, notes: b.notes })
      } catch (e) {
        if (e instanceof TagSchemaError) return reply.code(400).send({ error: e.message })
        throw e
      }
      deps.log.info('tags', `Tag definition saved: ${b.key}`, { details: { key: b.key, label: b.label, group: b.group } })
      reply.code(204).send()
    })

  app.delete<{ Body: { key: string } }>('/api/tags/schema/definitions', {
    schema: { body: object({ key: tagKey }, ['key']) },
  }, async (req, reply) => {
    try { deleteTagDefinition(deps.db(), req.body.key) } catch (e) {
      if (e instanceof TagSchemaError) return reply.code(400).send({ error: e.message })
      throw e
    }
    deps.log.info('tags', `Tag definition deleted: ${req.body.key}`)
    reply.code(204).send()
  })

  app.put<{ Body: { vocabKey: string; value: string } }>('/api/tags/schema/vocabularies', {
    schema: { body: object({ vocabKey: requiredString, value: requiredString }, ['vocabKey', 'value']) },
  }, async (req, reply) => {
    const { vocabKey, value } = req.body
    upsertTagVocabularyValue(deps.db(), vocabKey, value)
    deps.log.info('tags', `Value added to ${vocabKey}: ${value}`)
    reply.code(204).send()
  })

  app.get<{ Querystring: { path: string } }>('/api/tags', { schema: { querystring: pathQuery } }, async req => {
    const { path: filePath } = req.query
    await deps.guardPaths([filePath])
    const driver = deps.driverFor(filePath)
    const [tags, info] = await Promise.all([
      driver.readTags(filePath),
      driver.readFileInfo(filePath),
    ])
    // logicalTags: the same values keyed by logical key, for editors
    return { path: filePath, driver: driver.name, info, tags, logicalTags: toLogicalTags(tags) }
  })

  app.put<{ Querystring: { path: string }; Body: TagMap }>('/api/tags', {
    schema: { querystring: pathQuery, body: tagMap },
  }, async (req, reply) => {
    const { path: filePath } = req.query
    await deps.guardPaths([filePath])
    const blocked = blockedReadOnlyKeys(deps.db(), Object.keys(req.body))
    if (blocked.length > 0) {
      return reply.code(400).send({ error: 'read-only tag(s) cannot be modified: ' + blocked.join(', ') })
    }
    try {
      // The driver writes each key under its standard name for the format
      await deps.updateTags(filePath, req.body, { source: 'tags', reason: 'Tags written' })
      await deps.rescanFile(filePath)
    } catch (err) {
      throw HttpError.wrap(err, 'tags', { message: 'Tags not written', path: filePath })
    }
    reply.code(204).send()
  })
}

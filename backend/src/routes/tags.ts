// A file's tags (read and write) and the tag schema (definitions and
// vocabularies) the editors are built from.
import { healthPolicy } from '../pipeline/health.js'
import type { FastifyPluginAsync } from 'fastify'
import { getTagSchema, blockedReadOnlyKeys, TagSchemaError, upsertTagDefinition, deleteTagDefinition, upsertTagVocabularyValue } from '../db.js'
import { toLogicalTags } from '../tagKeys.js'
import { HttpError } from '../httpError.js'
import type { TagMap } from '../drivers/index.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { object, pathString, requiredString, shortString, tagMap, MAX_TAG_KEY_LENGTH } from './schemas.js'
import { applyMappingChange, mergeProposal, previewMappingChange, type MappingChange } from '../tagMappings.js'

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

// A change to the per-format keys ("Same tag as…"): set a tag's names, or
// put a tag's names (or those a merge took from a tag) back to the built-in ones
const formatName = { type: ['string', 'null'], maxLength: MAX_TAG_KEY_LENGTH } as const
const mappingBody = object({
  change: {
    oneOf: [
      object({
        kind: { const: 'set' },
        key: tagKey,
        keys: { type: 'object', additionalProperties: false, properties: { vorbis: formatName, id3: formatName, mp4: formatName } },
        mergedFrom: tagKey,
      }, ['kind', 'key', 'keys']),
      object({ kind: { const: 'reset' }, key: tagKey, mergedFrom: tagKey }, ['kind']),
    ],
  },
  // For a new tag: its name and group
  label: shortString,
  group: requiredString,
}, ['change'])

type MappingBody = { change: MappingChange; label?: string; group?: string }

export const tagRoutes: FastifyPluginAsync<TagRouteDeps> = async (app, deps) => {
  /** Answers 400 for a change that can't be made. */
  const mappingRoute = async (body: MappingBody, reply: { code: (n: number) => { send: (b: unknown) => unknown } }, run: () => unknown) => {
    const { change, label } = body
    if (change.kind === 'reset' && change.key === undefined && change.mergedFrom === undefined) {
      return reply.code(400).send({ error: 'Say which tag to reset' })
    }
    if (change.kind === 'set' && !label && !getTagSchema(deps.db()).tags.some(t => t.key === change.key)) {
      return reply.code(400).send({ error: `There is no tag "${change.key}"; give a name to make it` })
    }
    try { return await run() } catch (e) {
      if (e instanceof TagSchemaError) return reply.code(400).send({ error: e.message })
      throw e
    }
  }

  // The names a merge of one tag into another would give it, per format
  app.get<{ Querystring: { from: string; into: string } }>('/api/tags/mappings/proposal', {
    schema: { querystring: object({ from: tagKey, into: tagKey }, ['from', 'into']) },
  }, async req => ({ keys: mergeProposal(deps.db(), req.query.from, req.query.into) }))

  // What a change would do to the library's tags; changes nothing
  app.post<{ Body: MappingBody }>('/api/tags/mappings/preview', { schema: { body: mappingBody } }, async (req, reply) =>
    mappingRoute(req.body, reply, () => previewMappingChange(deps.db(), req.body.change)))

  // Makes the change. Files are not read or written: the library's stored
  // tags move to the new keys, and the drivers use the new names from now on.
  app.post<{ Body: MappingBody }>('/api/tags/mappings', { schema: { body: mappingBody } }, async (req, reply) =>
    mappingRoute(req.body, reply, async () => {
      const { change, label, group } = req.body
      const { tracks } = applyMappingChange(deps.db(), change, { policy: healthPolicy(await deps.config()), label, group })
      deps.log.info('tags', change.kind === 'set'
        ? (change.mergedFrom ? `Tag ${change.mergedFrom} merged into ${change.key}` : `Tag names per format saved: ${change.key}`)
        : (change.mergedFrom ? `Tag ${change.mergedFrom} unmerged` : `Tag names per format reset: ${change.key}`),
      { details: { change, tracks } })
      return { tracks }
    }))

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

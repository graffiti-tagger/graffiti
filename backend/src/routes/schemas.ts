// JSON schema pieces for request validation. Fastify checks each route's
// body, query string and params against its schema and answers 400 with
// the first problem (e.g. "body/paths must NOT have fewer than 1 items").
// Where a path must be in the library or inbox, the route still checks that
// itself (pathGuard.ts): the schema only checks the shape.

export const MAX_PATH_LENGTH = 4096
/** Paths in one request. The 1 MB body limit is usually reached first. */
export const MAX_PATHS = 50_000
export const MAX_TAG_KEY_LENGTH = 256
export const MAX_TAGS = 1000
/** Short strings: ids, keys, labels, MIME types. */
export const MAX_SHORT = 1000

export const pathString = { type: 'string', minLength: 1, maxLength: MAX_PATH_LENGTH } as const

/** A list of one or more paths. */
export const pathList = { type: 'array', minItems: 1, maxItems: MAX_PATHS, items: pathString } as const

/** A list of paths that may be empty. */
export const optionalPathList = { type: 'array', maxItems: MAX_PATHS, items: pathString } as const

export const shortString = { type: 'string', maxLength: MAX_SHORT } as const
export const requiredString = { type: 'string', minLength: 1, maxLength: MAX_SHORT } as const

/** A tag value: one string or several. */
export const tagValue = { type: ['string', 'array'], items: { type: 'string' } } as const

/** Tag key → value. */
export const tagMap = {
  type: 'object',
  maxProperties: MAX_TAGS,
  propertyNames: { minLength: 1, maxLength: MAX_TAG_KEY_LENGTH },
  additionalProperties: tagValue,
} as const

/** Tag key → value, where null (like "") means "leave this tag alone". */
export const tagMapWithNulls = {
  ...tagMap,
  additionalProperties: { ...tagValue, type: ['string', 'array', 'null'] },
} as const

/** A whole number sent in a query string, e.g. ?limit=100. */
export const digits = { type: 'string', pattern: '^[0-9]{1,15}$' } as const

/** `{ id }` route params, e.g. a job id. */
export const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', minLength: 1, maxLength: 100 } },
} as const

/** A JSON object body with these properties; `required` must be present. */
export function object(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', required, properties } as const
}

/**
 * For routes whose body is optional: a request with no body is validated
 * (and handled) as `{}`, so it isn't refused for not being an object.
 */
export async function noBodyIsEmpty(req: { body: unknown }): Promise<void> {
  if (req.body === undefined) req.body = {}
}

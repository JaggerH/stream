/**
 * Stream M2 Wave 2 — Headless HTTP CaaS API for the L1 middleware importers
 * (`src/middleware/**`) and the L3 dual-engine structured store (`src/knowledge/**`).
 *
 * Mounted directly on the Hono app in `src/engine/routes.ts` (same seam as the other
 * domain route modules) and therefore behind the existing `/api/*` access gate and CORS.
 *
 * All routes answer JSON; malformed JSON and invalid parameters return structured
 * 400 / 404 / 500 errors instead of leaking an unhandled exception.
 */
import type { Context, Hono } from 'hono'
import {
  importSources,
  parseChangeDetectionWebhook,
  type CredibilityTier,
  type ImportFormat,
} from '../middleware/index.ts'
import {
  SchemaValidationError,
  type BeliefInsertInput,
  type KnowledgeMiddlewareStore,
  type QueryRecordsOptions,
  type RegisterSchemaInput,
  type ReinforceOptions,
  type SupersedeReplacementInput,
  type UpdatePolicy,
  type WriteRecordsOptions,
} from '../knowledge/index.ts'

export interface MiddlewareRoutesDeps {
  knowledge: KnowledgeMiddlewareStore
}

type JsonObject = Record<string, unknown>

class RouteInputError extends Error {}

const TIERS = new Set(['ephemeral', 'tactical', 'structural'])
const LIFECYCLES = new Set(['active', 'stale', 'archived', 'superseded', 'retracted'])
const IMPORT_FORMATS = new Set(['horizon', 'opml', 'substack', 'osint'])

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** First present property among aliases (both camelCase and snake_case are accepted). */
function pick(raw: JsonObject, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) return raw[key]
  }
  return undefined
}

function optionalString(raw: JsonObject, keys: string[], field: string): string | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new RouteInputError(`${field} must be a string`)
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function optionalNullableString(raw: JsonObject, keys: string[], field: string): string | null | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new RouteInputError(`${field} must be a string or null`)
  return value
}

function optionalNumber(raw: JsonObject, keys: string[], field: string): number | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RouteInputError(`${field} must be a finite number`)
  }
  return value
}

function optionalBoolean(raw: JsonObject, keys: string[], field: string): boolean | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  return parseBooleanToken(value, field)
}

function parseBooleanToken(value: unknown, field: string): boolean {
  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
    throw new RouteInputError(`${field} must be a boolean`)
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (['1', 'true', 'yes'].includes(lower)) return true
    if (['0', 'false', 'no'].includes(lower)) return false
  }
  throw new RouteInputError(`${field} must be a boolean`)
}

function parseIntegerParam(raw: string | undefined, field: string, min = 0): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const number = Number(raw)
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < min) {
    throw new RouteInputError(`${field} must be an integer >= ${min}`)
  }
  return number
}

function parseNumberParam(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const number = Number(raw)
  if (!Number.isFinite(number)) throw new RouteInputError(`${field} must be a finite number`)
  return number
}

function parseBooleanParam(raw: string | undefined, field: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  return parseBooleanToken(raw, field)
}

function parseTimestamp(raw: string, field: string): string {
  if (!Number.isFinite(Date.parse(raw))) throw new RouteInputError(`${field} must be an ISO timestamp`)
  return raw
}

function fail(c: Context, status: 400 | 404 | 500, message: string, extra: JsonObject = {}) {
  return c.json({ ok: false, error: message, ...extra }, status)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readJsonObject(c: Context): Promise<JsonObject> {
  let text: string
  try {
    text = await c.req.text()
  } catch (error) {
    throw new RouteInputError(`failed to read request body: ${errorMessage(error)}`)
  }
  if (!text.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new RouteInputError(`invalid JSON body: ${errorMessage(error)}`)
  }
  if (!isPlainObject(parsed)) throw new RouteInputError('body must be a JSON object')
  return parsed
}

function parseBeliefFields(raw: JsonObject): Partial<BeliefInsertInput> {
  const out: Partial<BeliefInsertInput> = {}

  const id = optionalString(raw, ['id'], 'id')
  if (id !== undefined) out.id = id

  const namespace = optionalString(raw, ['namespace'], 'namespace')
  if (namespace !== undefined) out.namespace = namespace

  const entityId = optionalString(raw, ['entityId', 'entity_id'], 'entityId')
  if (entityId !== undefined) out.entityId = entityId

  const entityName = optionalString(raw, ['entityName', 'entity_name'], 'entityName')
  if (entityName !== undefined) out.entityName = entityName

  const relation = optionalString(raw, ['relation'], 'relation')
  if (relation !== undefined) out.relation = relation

  const claimText = pick(raw, 'claimText', 'claim_text')
  if (claimText !== undefined) {
    if (typeof claimText !== 'string') throw new RouteInputError('claimText must be a string')
    out.claimText = claimText
  }

  const tier = optionalString(raw, ['tier'], 'tier')
  if (tier !== undefined) {
    if (!TIERS.has(tier)) throw new RouteInputError(`tier must be one of ${[...TIERS].join(', ')}`)
    out.tier = tier as NonNullable<BeliefInsertInput['tier']>
  }

  const halfLifeDays = optionalNumber(raw, ['halfLifeDays', 'half_life_days'], 'halfLifeDays')
  if (halfLifeDays !== undefined) out.halfLifeDays = halfLifeDays

  const baseWeight = optionalNumber(raw, ['baseWeight', 'base_weight'], 'baseWeight')
  if (baseWeight !== undefined) out.baseWeight = baseWeight

  const confidence = optionalNumber(raw, ['confidence'], 'confidence')
  if (confidence !== undefined) out.confidence = confidence

  const reuseCount = optionalNumber(raw, ['reuseCount', 'reuse_count'], 'reuseCount')
  if (reuseCount !== undefined) out.reuseCount = reuseCount

  const lifecycle = optionalString(raw, ['lifecycle'], 'lifecycle')
  if (lifecycle !== undefined) {
    if (!LIFECYCLES.has(lifecycle)) {
      throw new RouteInputError(`lifecycle must be one of ${[...LIFECYCLES].join(', ')}`)
    }
    out.lifecycle = lifecycle as NonNullable<BeliefInsertInput['lifecycle']>
  }

  const validFrom = optionalString(raw, ['validFrom', 'valid_from'], 'validFrom')
  if (validFrom !== undefined) out.validFrom = validFrom

  const validTo = optionalNullableString(raw, ['validTo', 'valid_to'], 'validTo')
  if (validTo !== undefined) out.validTo = validTo

  const recordedAt = optionalString(raw, ['recordedAt', 'recorded_at'], 'recordedAt')
  if (recordedAt !== undefined) out.recordedAt = recordedAt

  const lastVerifiedAt = optionalString(raw, ['lastVerifiedAt', 'last_verified_at'], 'lastVerifiedAt')
  if (lastVerifiedAt !== undefined) out.lastVerifiedAt = lastVerifiedAt

  const supersededBy = optionalNullableString(raw, ['supersededBy', 'superseded_by'], 'supersededBy')
  if (supersededBy !== undefined) out.supersededBy = supersededBy

  const sourceSignalIds = pick(raw, 'sourceSignalIds', 'source_signal_ids')
  if (sourceSignalIds !== undefined) {
    if (!Array.isArray(sourceSignalIds) || sourceSignalIds.some((id) => typeof id !== 'string')) {
      throw new RouteInputError('sourceSignalIds must be an array of strings')
    }
    out.sourceSignalIds = sourceSignalIds as string[]
  }

  const campTag = optionalNullableString(raw, ['campTag', 'camp_tag'], 'campTag')
  if (campTag !== undefined) out.campTag = campTag

  const metadata = pick(raw, 'metadata')
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) throw new RouteInputError('metadata must be a JSON object')
    out.metadata = metadata
  }

  return out
}

function parseWhere(raw: string | undefined): JsonObject | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new RouteInputError(`where must be valid JSON: ${errorMessage(error)}`)
  }
  if (!isPlainObject(parsed)) throw new RouteInputError('where must be a JSON object')
  return parsed
}

function parseQueryRecordsOptions(query: Record<string, string>): QueryRecordsOptions {
  const opts: QueryRecordsOptions = {}
  const where = parseWhere(query.where)
  if (where !== undefined) opts.where = where
  if (query.sortBy !== undefined && query.sortBy.trim() !== '') opts.sortBy = query.sortBy
  if (query.sortDir !== undefined && query.sortDir.trim() !== '') {
    const dir = query.sortDir.trim().toLowerCase()
    if (dir !== 'asc' && dir !== 'desc') throw new RouteInputError('sortDir must be "asc" or "desc"')
    opts.sortDir = dir
  }
  if (query.since !== undefined && query.since.trim() !== '') {
    opts.since = parseTimestamp(query.since, 'since')
  }
  const includeHistory = parseBooleanParam(query.includeHistory, 'includeHistory')
  if (includeHistory !== undefined) opts.includeHistory = includeHistory
  const limit = parseIntegerParam(query.limit, 'limit', 0)
  if (limit !== undefined) opts.limit = limit
  const offset = parseIntegerParam(query.offset, 'offset', 0)
  if (offset !== undefined) opts.offset = offset
  return opts
}

function handle(fn: (c: Context) => Response | Promise<Response>) {
  return async (c: Context): Promise<Response> => {
    try {
      return await fn(c)
    } catch (error) {
      if (error instanceof RouteInputError) return fail(c, 400, error.message)
      if (error instanceof SchemaValidationError) {
        return fail(c, 400, error.message, { errors: error.errors })
      }
      return fail(c, 500, errorMessage(error))
    }
  }
}

export function mountMiddlewareRoutes(app: Hono, deps: MiddlewareRoutesDeps): void {
  const { knowledge } = deps

  // ── L1 source import ───────────────────────────────────────────────────────────────
  app.post('/api/v1/sources/import', handle(async (c) => {
    const body = await readJsonObject(c)
    const rawFormat = pick(body, 'format')
    if (typeof rawFormat !== 'string' || !IMPORT_FORMATS.has(rawFormat)) {
      return fail(c, 400, 'format must be one of horizon, opml, substack, osint')
    }
    const format = rawFormat as ImportFormat

    let content: string | JsonObject | undefined
    const rawContent = pick(body, 'content')
    if (rawContent !== undefined) {
      if (typeof rawContent === 'string' || isPlainObject(rawContent)) {
        content = rawContent as string | JsonObject
      } else {
        return fail(c, 400, 'content must be a string or JSON object')
      }
    }

    let categories: string[] | undefined
    const rawCategories = pick(body, 'categories')
    if (rawCategories !== undefined) {
      if (!Array.isArray(rawCategories) || rawCategories.some((item) => typeof item !== 'string')) {
        return fail(c, 400, 'categories must be an array of strings')
      }
      categories = rawCategories as string[]
    }

    let substackOptions: Record<string, unknown> | undefined
    const rawSubstackOptions = pick(body, 'substackOptions', 'substack_options')
    if (rawSubstackOptions !== undefined) {
      if (!isPlainObject(rawSubstackOptions)) {
        return fail(c, 400, 'substackOptions must be a JSON object')
      }
      substackOptions = rawSubstackOptions
    }

    let result
    try {
      result = importSources({
        format,
        ...(content !== undefined ? { content } : {}),
        ...(categories !== undefined ? { categories } : {}),
        ...(substackOptions !== undefined
          ? { substackOptions: substackOptions as Parameters<typeof importSources>[0]['substackOptions'] }
          : {}),
      })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
    return c.json({ ok: true, data: result })
  }))

  // ── changedetection.io webhook ingestion ─────────────────────────────────────────
  app.post('/api/v1/ingest/changedetection', handle(async (c) => {
    const body = await readJsonObject(c)
    const query = c.req.query()

    const useEnvelope = !Object.prototype.hasOwnProperty.call(body, 'watch_url') &&
      Object.prototype.hasOwnProperty.call(body, 'payload')
    const payload: unknown = useEnvelope ? body.payload : body
    const optsSource: JsonObject = body

    const pickOpt = (...keys: string[]): unknown => {
      for (const key of keys) {
        const q = query[key]
        if (q !== undefined && q.trim() !== '') return q
      }
      return pick(optsSource, ...keys)
    }

    const sourceId = optionalString({ value: pickOpt('sourceId', 'source_id') }, ['value'], 'sourceId')
    const ingestedAtRaw = optionalString({ value: pickOpt('ingestedAt', 'ingested_at') }, ['value'], 'ingestedAt')
    const ingestedAt = ingestedAtRaw ? parseTimestamp(ingestedAtRaw, 'ingestedAt') : undefined
    const campTag = optionalString({ value: pickOpt('campTag', 'camp_tag') }, ['value'], 'campTag')
    const targetSchema = optionalString({ value: pickOpt('targetSchema', 'target_schema') }, ['value'], 'targetSchema')
    const namespace = optionalString({ value: pickOpt('namespace') }, ['value'], 'namespace')
    const persistRaw = pickOpt('persist')
    const persist = persistRaw === undefined ? undefined : parseBooleanToken(persistRaw, 'persist')

    let credibilityTier: CredibilityTier | undefined
    const tierRaw = pickOpt('credibilityTier', 'credibility_tier')
    if (tierRaw !== undefined && tierRaw !== '') {
      const tier = Number(tierRaw)
      if (!Number.isInteger(tier) || tier < 1 || tier > 4) {
        return fail(c, 400, 'credibilityTier must be an integer 1..4')
      }
      credibilityTier = tier as CredibilityTier
    }

    const recordOverride = pick(optsSource, 'record')
    if (recordOverride !== undefined && !isPlainObject(recordOverride)) {
      return fail(c, 400, 'record must be a JSON object')
    }

    let signal
    try {
      signal = parseChangeDetectionWebhook(payload, {
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(ingestedAt !== undefined ? { ingestedAt } : {}),
        ...(credibilityTier !== undefined ? { credibilityTier } : {}),
        ...(campTag !== undefined ? { campTag } : {}),
        ...(targetSchema !== undefined ? { targetSchema } : {}),
      })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }

    const persisted: JsonObject[] = []
    const explicitSchema = targetSchema !== undefined && targetSchema !== 'graphiti'

    if (explicitSchema) {
      if (!knowledge.schemas.getSchema(targetSchema)) {
        return fail(c, 404, `Unknown schema: ${targetSchema}`)
      }
      const record: JsonObject = {
        ...(signal.rawPayload ?? {}),
        ...signal,
        ...(recordOverride !== undefined ? (recordOverride as JsonObject) : {}),
      }
      try {
        const result = knowledge.schemas.writeRecords(targetSchema, [record], {
          sourceId: signal.sourceId,
          signalId: signal.signalId,
          observedAt: signal.ingestedAt,
        })
        persisted.push({ mode: 'schema', schemaId: targetSchema, result })
      } catch (error) {
        if (error instanceof SchemaValidationError) {
          return fail(c, 400, error.message, { errors: error.errors })
        }
        return fail(c, 400, errorMessage(error))
      }
    }

    const wantsGraph =
      namespace !== undefined ||
      targetSchema === 'graphiti' ||
      (persist === true && !explicitSchema)

    if (wantsGraph) {
      const entityId =
        optionalString(optsSource, ['entityId', 'entity_id'], 'entityId') ??
        signal.canonicalUrl ??
        signal.sourceId
      const entityName =
        optionalString(optsSource, ['entityName', 'entity_name'], 'entityName') ??
        signal.title ??
        entityId
      const relation = optionalString(optsSource, ['relation'], 'relation') ?? 'changed'
      try {
        const belief = knowledge.beliefs.insert({
          namespace: namespace ?? 'default',
          entityId,
          entityName,
          relation,
          claimText: signal.bodyText,
          sourceSignalIds: [signal.signalId],
          validFrom: signal.publishedAt,
          recordedAt: signal.ingestedAt,
          lastVerifiedAt: signal.ingestedAt,
          ...(signal.campTag !== undefined ? { campTag: signal.campTag } : {}),
          metadata: {
            ...(signal.rawPayload ?? {}),
            signalId: signal.signalId,
            sourceId: signal.sourceId,
            adapter: signal.adapter,
            ...(signal.canonicalUrl !== undefined ? { canonicalUrl: signal.canonicalUrl } : {}),
          },
        })
        persisted.push({ mode: 'graph', namespace: namespace ?? 'default', belief })
      } catch (error) {
        return fail(c, 400, errorMessage(error))
      }
    }

    return c.json({
      ok: true,
      data: signal,
      ...(persisted.length > 0 ? { persisted } : {}),
    })
  }))

  // ── custom JSON Schema registry ──────────────────────────────────────────────────
  app.post('/api/v1/schemas', handle(async (c) => {
    const body = await readJsonObject(c)
    const rawSchemaId = pick(body, 'schemaId', 'schema_id')
    const rawName = pick(body, 'name')
    const rawPrimaryKey = pick(body, 'primaryKey', 'primary_key')
    const rawPolicy = pick(body, 'updatePolicy', 'update_policy')
    const rawJsonSchema = pick(body, 'jsonSchema', 'json_schema', 'schema')

    const rawDescription = pick(body, 'description')
    if (rawDescription !== undefined && typeof rawDescription !== 'string') {
      return fail(c, 400, 'description must be a string')
    }
    const rawVersion = pick(body, 'version')
    if (rawVersion !== undefined && (typeof rawVersion !== 'number' || !Number.isFinite(rawVersion))) {
      return fail(c, 400, 'version must be a number')
    }
    const rawDedupKey = pick(body, 'dedupKey', 'dedup_key')
    if (rawDedupKey !== undefined && rawDedupKey !== null && typeof rawDedupKey !== 'string') {
      return fail(c, 400, 'dedupKey must be a string or null')
    }

    const spec = {
      schemaId: rawSchemaId,
      name: rawName,
      primaryKey: rawPrimaryKey,
      updatePolicy: rawPolicy,
      jsonSchema: rawJsonSchema,
      ...(rawDescription !== undefined ? { description: rawDescription } : {}),
      ...(rawVersion !== undefined ? { version: rawVersion } : {}),
      ...(rawDedupKey !== undefined ? { dedupKey: rawDedupKey } : {}),
    } as unknown as RegisterSchemaInput

    try {
      const schema = knowledge.schemas.registerSchema(spec)
      return c.json({ ok: true, data: schema })
    } catch (error) {
      if (error instanceof SchemaValidationError) {
        return fail(c, 400, error.message, { errors: error.errors })
      }
      return fail(c, 400, errorMessage(error))
    }
  }))

  app.get('/api/v1/schemas', handle((c) => {
    return c.json({ ok: true, data: knowledge.schemas.listSchemas() })
  }))

  // ── custom JSON Schema records ────────────────────────────────────────────────────
  app.post('/api/v1/schemas/:schemaId/records', handle(async (c) => {
    const schemaId = c.req.param('schemaId') ?? ''
    if (!knowledge.schemas.getSchema(schemaId)) {
      return fail(c, 404, `Unknown schema: ${schemaId}`)
    }
    const body = await readJsonObject(c)
    const rawRecords = pick(body, 'records', 'record', 'data')

    let records: JsonObject[]
    if (rawRecords === undefined) {
      return fail(c, 400, 'records is required')
    } else if (Array.isArray(rawRecords)) {
      if (rawRecords.some((record) => !isPlainObject(record))) {
        return fail(c, 400, 'records must contain JSON objects')
      }
      records = rawRecords as JsonObject[]
    } else if (isPlainObject(rawRecords)) {
      records = [rawRecords]
    } else {
      return fail(c, 400, 'records must be an array of objects or a single object')
    }

    const opts: WriteRecordsOptions = {}
    const sourceId = optionalString(body, ['sourceId', 'source_id'], 'sourceId')
    if (sourceId !== undefined) opts.sourceId = sourceId
    const signalId = optionalString(body, ['signalId', 'signal_id'], 'signalId')
    if (signalId !== undefined) opts.signalId = signalId
    const observedAtRaw = optionalString(body, ['observedAt', 'observed_at'], 'observedAt')
    if (observedAtRaw !== undefined) opts.observedAt = parseTimestamp(observedAtRaw, 'observedAt')

    try {
      const result = knowledge.schemas.writeRecords(schemaId, records, opts)
      return c.json({ ok: true, data: { ...result, errors: [] } })
    } catch (error) {
      if (error instanceof SchemaValidationError) {
        return fail(c, 400, error.message, { errors: error.errors })
      }
      return fail(c, 400, errorMessage(error))
    }
  }))

  app.get('/api/v1/schemas/:schemaId/records', handle((c) => {
    const schemaId = c.req.param('schemaId') ?? ''
    if (!knowledge.schemas.getSchema(schemaId)) {
      return fail(c, 404, `Unknown schema: ${schemaId}`)
    }
    try {
      const opts = parseQueryRecordsOptions(c.req.query())
      return c.json({ ok: true, data: knowledge.schemas.queryRecords(schemaId, opts) })
    } catch (error) {
      if (error instanceof RouteInputError) return fail(c, 400, error.message)
      if (error instanceof SchemaValidationError) {
        return fail(c, 400, error.message, { errors: error.errors })
      }
      return fail(c, 400, errorMessage(error))
    }
  }))

  // ── Mode A bi-temporal belief graph ──────────────────────────────────────────────
  app.post('/api/v1/graph/beliefs', handle(async (c) => {
    const body = await readJsonObject(c)
    const rawAction = pick(body, 'action')
    const action = rawAction === undefined ? 'insert' : rawAction
    if (action !== 'insert' && action !== 'supersede' && action !== 'reinforce') {
      return fail(c, 400, 'action must be one of insert, supersede, reinforce')
    }

    if (action === 'insert') {
      const beliefSource = isPlainObject(pick(body, 'belief'))
        ? { ...body, ...(pick(body, 'belief') as JsonObject) }
        : body
      const fields = parseBeliefFields(beliefSource)
      if (!fields.entityId || !fields.entityName || !fields.claimText) {
        return fail(c, 400, 'entityId, entityName and claimText are required to insert a belief')
      }
      const belief = knowledge.beliefs.insert(fields as BeliefInsertInput)
      return c.json({ ok: true, action: 'insert', data: belief })
    }

    if (action === 'supersede') {
      const oldId = optionalString(body, ['oldId', 'old_id'], 'oldId')
      if (!oldId) return fail(c, 400, 'oldId is required to supersede a belief')

      let nextSource: JsonObject
      const nextBody = pick(body, 'next')
      if (isPlainObject(nextBody)) {
        nextSource = nextBody
      } else {
        nextSource = { ...body }
        for (const key of ['action', 'oldId', 'old_id', 'validAt', 'valid_at', 'next', 'belief']) {
          delete nextSource[key]
        }
      }
      const nextFields = parseBeliefFields(nextSource)
      if (!nextFields.claimText) {
        return fail(c, 400, 'claimText is required for the supersede replacement belief')
      }

      const validAtRaw = pick(body, 'validAt', 'valid_at')
      let validAt: string
      if (validAtRaw === undefined) {
        validAt = new Date().toISOString()
      } else if (typeof validAtRaw === 'string') {
        validAt = parseTimestamp(validAtRaw, 'validAt')
      } else {
        return fail(c, 400, 'validAt must be an ISO timestamp string')
      }

      if (!knowledge.beliefs.get(oldId)) return fail(c, 404, `Belief not found: ${oldId}`)
      try {
        const result = knowledge.beliefs.applySupersede({
          oldId,
          next: nextFields as SupersedeReplacementInput,
          validAt,
        })
        return c.json({ ok: true, action: 'supersede', data: result })
      } catch (error) {
        return fail(c, 400, errorMessage(error))
      }
    }

    // reinforce
    const id = optionalString(body, ['id', 'beliefId', 'belief_id'], 'id')
    if (!id) return fail(c, 400, 'id is required to reinforce a belief')
    if (!knowledge.beliefs.get(id)) return fail(c, 404, `Belief not found: ${id}`)

    const opts: ReinforceOptions = {}
    const verifiedAtRaw = pick(body, 'verifiedAt', 'verified_at')
    if (verifiedAtRaw !== undefined) {
      if (typeof verifiedAtRaw !== 'string') return fail(c, 400, 'verifiedAt must be an ISO timestamp string')
      opts.verifiedAt = parseTimestamp(verifiedAtRaw, 'verifiedAt')
    }
    const signalId = optionalString(body, ['signalId', 'signal_id'], 'signalId')
    if (signalId !== undefined) opts.signalId = signalId
    const boostRaw = pick(body, 'boostConfidence', 'boost_confidence')
    if (boostRaw !== undefined) {
      if (typeof boostRaw === 'boolean') {
        opts.boostConfidence = boostRaw
      } else if (typeof boostRaw === 'number' && Number.isFinite(boostRaw)) {
        opts.boostConfidence = boostRaw
      } else {
        return fail(c, 400, 'boostConfidence must be a boolean or finite number')
      }
    }
    const reinforced = knowledge.beliefs.reinforce(id, opts)
    if (!reinforced) return fail(c, 404, `Belief not found: ${id}`)
    return c.json({ ok: true, action: 'reinforce', data: reinforced })
  }))

  app.get('/api/v1/graph/beliefs', handle((c) => {
    const query = c.req.query()
    try {
      const opts: Parameters<KnowledgeMiddlewareStore['beliefs']['queryGraph']>[0] = {}
      const namespace = query.namespace?.trim()
      if (namespace) opts.namespace = namespace
      const entityId = query.entityId?.trim()
      if (entityId) opts.entityId = entityId
      const entityQuery = query.entityQuery?.trim()
      if (entityQuery) opts.entityQuery = entityQuery
      const campTag = query.campTag?.trim()
      if (campTag) opts.campTag = campTag
      const asOfValidAt = query.asOfValidAt?.trim()
      if (asOfValidAt) opts.asOfValidAt = parseTimestamp(asOfValidAt, 'asOfValidAt')
      const asOfRecordedAt = query.asOfRecordedAt?.trim()
      if (asOfRecordedAt) opts.asOfRecordedAt = parseTimestamp(asOfRecordedAt, 'asOfRecordedAt')
      const includeSuperseded = parseBooleanParam(query.includeSuperseded, 'includeSuperseded')
      if (includeSuperseded !== undefined) opts.includeSuperseded = includeSuperseded
      const includeArchived = parseBooleanParam(query.includeArchived, 'includeArchived')
      if (includeArchived !== undefined) opts.includeArchived = includeArchived
      const includeRetracted = parseBooleanParam(query.includeRetracted, 'includeRetracted')
      if (includeRetracted !== undefined) opts.includeRetracted = includeRetracted
      const minActivation = parseNumberParam(query.minActivation, 'minActivation')
      if (minActivation !== undefined) opts.minActivation = minActivation
      const limit = parseIntegerParam(query.limit, 'limit', 0)
      if (limit !== undefined) opts.limit = limit

      const formatRaw = query.format?.trim().toLowerCase() ?? 'json'
      if (formatRaw !== 'json' && formatRaw !== 'markdown') {
        return fail(c, 400, 'format must be "json" or "markdown"')
      }

      const beliefs = knowledge.beliefs.queryGraph(opts)
      if (formatRaw === 'markdown') {
        const markdown = knowledge.beliefs.renderForInjection(beliefs)
        return c.json({ ok: true, format: 'markdown', data: markdown })
      }
      return c.json({ ok: true, format: 'json', data: beliefs })
    } catch (error) {
      if (error instanceof RouteInputError) return fail(c, 400, error.message)
      return fail(c, 400, errorMessage(error))
    }
  }))

  app.post('/api/v1/graph/decay', handle(async (c) => {
    const body = await readJsonObject(c)
    const query = c.req.query()
    const rawNow = query.now ?? query.nowIso ?? pick(body, 'nowIso', 'now_iso', 'now')
    let nowIso: string | undefined
    if (rawNow !== undefined) {
      if (typeof rawNow !== 'string') return fail(c, 400, 'nowIso must be an ISO timestamp string')
      nowIso = parseTimestamp(rawNow, 'nowIso')
    }
    const result = nowIso === undefined
      ? knowledge.beliefs.runDecay()
      : knowledge.beliefs.runDecay(nowIso)
    return c.json({ ok: true, data: result })
  }))
}

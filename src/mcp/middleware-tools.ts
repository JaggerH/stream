/**
 * Stream M2 Wave 2 — MCP tool entries for the L1 middleware importers and the L3
 * dual-engine structured storage (`graphiti` bi-temporal beliefs + custom JSON Schema
 * records). Emitted only when the host provides a `knowledge` store, following the
 * same `if (extras.x)` registration gate as the rest of `tool-catalog.ts`.
 */
import { z } from 'zod'
import type { ToolAnnotations, ToolEntry } from './tool-catalog.ts'
import type { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import type {
  BeliefInsertInput,
  JsonSchema,
  QueryGraphOptions,
  QueryRecordsOptions,
  RegisterSchemaInput,
  ReinforceOptions,
  SupersedeReplacementInput,
} from '../knowledge/index.ts'
import {
  importSources,
  type ImportFormat,
  type ImportSubstackFeedOptions,
} from '../middleware/index.ts'
import {
  FEEDBACK_ACTIONS,
  SANDBOX_STAGES,
  type FeedbackAction,
  type SandboxStage,
  type SourceStatus,
} from '../intelligence/index.ts'
import {
  WEBHOOK_DELIVERY_STATUSES,
  normalizeWebhookFilter,
  type WebhookDeliveryStatus,
  type WebhookFilter,
} from '../webhooks/index.ts'

// Conservative non-read-only annotations: three of the four tools can mutate persisted
// state depending on `action`, and keeping the group uniform avoids promising
// read-only for some actions. (The read-only hint guard pins the exact read-only set.)
const WRITE: ToolAnnotations = Object.freeze({ readOnlyHint: false, destructiveHint: false })

type JsonObject = Record<string, unknown>

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pick(raw: JsonObject, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) return raw[key]
  }
  return undefined
}

function pickString(raw: JsonObject, ...keys: string[]): string | undefined {
  const value = pick(raw, ...keys)
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return undefined
}

function pickNullableString(raw: JsonObject, ...keys: string[]): string | null | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') return value
  throw new Error(`${keys[0]} must be a string or null`)
}

function pickNumber(raw: JsonObject, ...keys: string[]): number | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${keys[0]} must be a finite number`)
  }
  return value
}

function pickBoolean(raw: JsonObject, ...keys: string[]): boolean | undefined {
  const value = pick(raw, ...keys)
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${keys[0]} must be a boolean`)
  return value
}

const TIERS = new Set(['ephemeral', 'tactical', 'structural'])
const LIFECYCLES = new Set(['active', 'stale', 'archived', 'superseded', 'retracted'])

function parseBeliefArgs(raw: JsonObject): Partial<BeliefInsertInput> {
  const out: Partial<BeliefInsertInput> = {}

  const id = pickString(raw, 'id')
  if (id) out.id = id
  const namespace = pickString(raw, 'namespace')
  if (namespace) out.namespace = namespace
  const entityId = pickString(raw, 'entityId', 'entity_id')
  if (entityId) out.entityId = entityId
  const entityName = pickString(raw, 'entityName', 'entity_name')
  if (entityName) out.entityName = entityName
  const relation = pickString(raw, 'relation')
  if (relation) out.relation = relation

  const claimText = pick(raw, 'claimText', 'claim_text')
  if (claimText !== undefined) {
    if (typeof claimText !== 'string') throw new Error('claimText must be a string')
    out.claimText = claimText
  }

  const tier = pickString(raw, 'tier')
  if (tier) {
    if (!TIERS.has(tier)) throw new Error(`tier must be one of ${[...TIERS].join(', ')}`)
    out.tier = tier as NonNullable<BeliefInsertInput['tier']>
  }
  const halfLifeDays = pickNumber(raw, 'halfLifeDays', 'half_life_days')
  if (halfLifeDays !== undefined) out.halfLifeDays = halfLifeDays
  const baseWeight = pickNumber(raw, 'baseWeight', 'base_weight')
  if (baseWeight !== undefined) out.baseWeight = baseWeight
  const confidence = pickNumber(raw, 'confidence')
  if (confidence !== undefined) out.confidence = confidence
  const reuseCount = pickNumber(raw, 'reuseCount', 'reuse_count')
  if (reuseCount !== undefined) out.reuseCount = reuseCount

  const lifecycle = pickString(raw, 'lifecycle')
  if (lifecycle) {
    if (!LIFECYCLES.has(lifecycle)) throw new Error(`lifecycle must be one of ${[...LIFECYCLES].join(', ')}`)
    out.lifecycle = lifecycle as NonNullable<BeliefInsertInput['lifecycle']>
  }

  const validFrom = pickString(raw, 'validFrom', 'valid_from')
  if (validFrom) out.validFrom = validFrom
  const validTo = pickNullableString(raw, 'validTo', 'valid_to')
  if (validTo !== undefined) out.validTo = validTo
  const recordedAt = pickString(raw, 'recordedAt', 'recorded_at')
  if (recordedAt) out.recordedAt = recordedAt
  const lastVerifiedAt = pickString(raw, 'lastVerifiedAt', 'last_verified_at')
  if (lastVerifiedAt) out.lastVerifiedAt = lastVerifiedAt
  const supersededBy = pickNullableString(raw, 'supersededBy', 'superseded_by')
  if (supersededBy !== undefined) out.supersededBy = supersededBy

  const sourceSignalIds = pick(raw, 'sourceSignalIds', 'source_signal_ids')
  if (sourceSignalIds !== undefined) {
    if (!Array.isArray(sourceSignalIds) || sourceSignalIds.some((id) => typeof id !== 'string')) {
      throw new Error('sourceSignalIds must be an array of strings')
    }
    out.sourceSignalIds = sourceSignalIds as string[]
  }

  const campTag = pickNullableString(raw, 'campTag', 'camp_tag')
  if (campTag !== undefined) out.campTag = campTag
  const metadata = pick(raw, 'metadata')
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) throw new Error('metadata must be a JSON object')
    out.metadata = metadata
  }

  return out
}

function queryGraphOptionsFrom(args: JsonObject): QueryGraphOptions {
  const opts: QueryGraphOptions = {}
  const namespace = pickString(args, 'namespace')
  if (namespace) opts.namespace = namespace
  const entityId = pickString(args, 'entityId', 'entity_id')
  if (entityId) opts.entityId = entityId
  const entityQuery = pickString(args, 'entityQuery', 'entity_query')
  if (entityQuery) opts.entityQuery = entityQuery
  const campTag = pickString(args, 'campTag', 'camp_tag')
  if (campTag) opts.campTag = campTag
  const asOfValidAt = pickString(args, 'asOfValidAt', 'as_of_valid_at')
  if (asOfValidAt) {
    if (!Number.isFinite(Date.parse(asOfValidAt))) throw new Error('asOfValidAt must be an ISO timestamp')
    opts.asOfValidAt = asOfValidAt
  }
  const asOfRecordedAt = pickString(args, 'asOfRecordedAt', 'as_of_recorded_at')
  if (asOfRecordedAt) {
    if (!Number.isFinite(Date.parse(asOfRecordedAt))) throw new Error('asOfRecordedAt must be an ISO timestamp')
    opts.asOfRecordedAt = asOfRecordedAt
  }
  const includeSuperseded = pickBoolean(args, 'includeSuperseded', 'include_superseded')
  if (includeSuperseded !== undefined) opts.includeSuperseded = includeSuperseded
  const includeArchived = pickBoolean(args, 'includeArchived', 'include_archived')
  if (includeArchived !== undefined) opts.includeArchived = includeArchived
  const includeRetracted = pickBoolean(args, 'includeRetracted', 'include_retracted')
  if (includeRetracted !== undefined) opts.includeRetracted = includeRetracted
  const minActivation = pickNumber(args, 'minActivation', 'min_activation')
  if (minActivation !== undefined) opts.minActivation = minActivation
  const nowIso = pickString(args, 'nowIso', 'now_iso')
  if (nowIso) opts.nowIso = nowIso
  const limit = pickNumber(args, 'limit')
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 0) throw new Error('limit must be an integer >= 0')
    opts.limit = limit
  }
  return opts
}

function queryRecordsOptionsFrom(args: JsonObject): QueryRecordsOptions {
  const opts: QueryRecordsOptions = {}
  const where = pick(args, 'where')
  if (where !== undefined) {
    if (!isPlainObject(where)) throw new Error('where must be a JSON object')
    opts.where = where
  }
  const sortBy = pickString(args, 'sortBy', 'sort_by')
  if (sortBy) opts.sortBy = sortBy
  const sortDir = pickString(args, 'sortDir', 'sort_dir')
  if (sortDir) {
    if (sortDir !== 'asc' && sortDir !== 'desc') throw new Error('sortDir must be "asc" or "desc"')
    opts.sortDir = sortDir
  }
  const since = pickString(args, 'since')
  if (since) {
    if (!Number.isFinite(Date.parse(since))) throw new Error('since must be an ISO timestamp')
    opts.since = since
  }
  const includeHistory = pickBoolean(args, 'includeHistory', 'include_history')
  if (includeHistory !== undefined) opts.includeHistory = includeHistory
  const limit = pickNumber(args, 'limit')
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 0) throw new Error('limit must be an integer >= 0')
    opts.limit = limit
  }
  const offset = pickNumber(args, 'offset')
  if (offset !== undefined) {
    if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be an integer >= 0')
    opts.offset = offset
  }
  return opts
}

function schemaRegisterSpec(args: JsonObject): RegisterSchemaInput {
  const jsonSchema = pick(args, 'jsonSchema', 'json_schema', 'schema')
  const spec = {
    schemaId: pickString(args, 'schemaId', 'schema_id'),
    name: pickString(args, 'name'),
    description: pickString(args, 'description'),
    version: pickNumber(args, 'version'),
    primaryKey: pickString(args, 'primaryKey', 'primary_key'),
    dedupKey: pickNullableString(args, 'dedupKey', 'dedup_key'),
    updatePolicy: pickString(args, 'updatePolicy', 'update_policy'),
    jsonSchema: isPlainObject(jsonSchema) ? (jsonSchema as JsonSchema) : jsonSchema,
  }
  return {
    ...spec,
    schemaId: spec.schemaId as string,
    name: spec.name as string,
    primaryKey: spec.primaryKey as string,
    updatePolicy: spec.updatePolicy as RegisterSchemaInput['updatePolicy'],
    jsonSchema: spec.jsonSchema as JsonSchema,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.version !== undefined ? { version: spec.version } : {}),
    ...(spec.dedupKey !== undefined ? { dedupKey: spec.dedupKey } : {}),
  }
}

function recordListFrom(args: JsonObject): Array<JsonObject> {
  const records = pick(args, 'records')
  if (Array.isArray(records)) {
    if (records.some((record) => !isPlainObject(record))) {
      throw new Error('records must contain JSON objects')
    }
    return records as JsonObject[]
  }
  if (records !== undefined) throw new Error('records must be an array of JSON objects')
  const record = pick(args, 'record')
  if (isPlainObject(record)) return [record]
  if (record !== undefined) throw new Error('record must be a JSON object')
  throw new Error('records is required for a write action')
}

function webhookFilterFrom(raw: unknown): WebhookFilter | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) throw new Error('filter must be a JSON object')
  const out: Record<string, unknown> = {}
  const aliases: Array<[string, string]> = [
    ['schemaId', 'schemaId'],
    ['schema_id', 'schemaId'],
    ['sourceIds', 'sourceIds'],
    ['source_ids', 'sourceIds'],
    ['namespace', 'namespace'],
    ['campTags', 'campTags'],
    ['camp_tags', 'campTags'],
    ['eventTypes', 'eventTypes'],
    ['event_types', 'eventTypes'],
    ['minBridgingMultiplier', 'minBridgingMultiplier'],
    ['min_bridging_multiplier', 'minBridgingMultiplier'],
    ['blindspotOnly', 'blindspotOnly'],
    ['blindspot_only', 'blindspotOnly'],
  ]
  for (const [from, to] of aliases) {
    if (Object.prototype.hasOwnProperty.call(raw, from) && raw[from] !== undefined) {
      out[to] = raw[from]
    }
  }
  return normalizeWebhookFilter(out)
}

export function middlewareToolEntries(knowledge: KnowledgeMiddlewareStore): ToolEntry[] {
  return [
    {
      name: 'stream_source_import',
      annotations: WRITE,
      description:
        'Import an L1 source catalog into standard Stream source specs: Horizon `config.json` (`format:"horizon"`, content string or object), OPML 1.0/2.0 XML (`format:"opml"`), a Substack publication URL/slug/domain (`format:"substack"`), or the clean-room public OSINT preset catalog (`format:"osint"`, optional `categories` filter). Returns `{ format, sources, warnings, skipped }`.',
      schema: {
        format: z.enum(['horizon', 'opml', 'substack', 'osint']),
        content: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
        categories: z.array(z.string()).optional(),
        substackOptions: z.record(z.string(), z.unknown()).optional(),
        substack_options: z.record(z.string(), z.unknown()).optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const content = pick(a, 'content')
        const categories = pick(a, 'categories')
        const substackOptions = pick(a, 'substackOptions', 'substack_options')
        return importSources({
          format: pickString(a, 'format') as ImportFormat,
          ...(content !== undefined ? { content: content as string | JsonObject } : {}),
          ...(Array.isArray(categories) ? { categories: categories as string[] } : {}),
          ...(isPlainObject(substackOptions)
            ? { substackOptions: substackOptions as ImportSubstackFeedOptions }
            : {}),
        })
      },
    },
    {
      name: 'stream_schema_register',
      annotations: WRITE,
      description:
        'Register or update a custom JSON Schema (`action:"register"` or simply pass `schema_id`/`schemaId`) or list all registered schemas (`action:"list"`). A schema spec needs `schema_id`, `name`, `primary_key`, `update_policy` (`upsert | append | versioned`) and `json_schema` (validated JSON Schema subset). Identical re-registration is idempotent; a changed definition bumps `version`.',
      schema: {
        action: z.enum(['register', 'list']).optional(),
        schema_id: z.string().optional(),
        schemaId: z.string().optional(),
        name: z.string().optional(),
        description: z.string().optional(),
        version: z.number().optional(),
        primary_key: z.string().optional(),
        primaryKey: z.string().optional(),
        dedup_key: z.string().nullable().optional(),
        dedupKey: z.string().nullable().optional(),
        update_policy: z.enum(['upsert', 'append', 'versioned']).optional(),
        updatePolicy: z.enum(['upsert', 'append', 'versioned']).optional(),
        json_schema: z.record(z.string(), z.unknown()).optional(),
        jsonSchema: z.record(z.string(), z.unknown()).optional(),
        schema: z.record(z.string(), z.unknown()).optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const action = pickString(a, 'action') ?? (pickString(a, 'schemaId', 'schema_id') ? 'register' : 'list')
        if (action === 'list') return knowledge.schemas.listSchemas()
        return knowledge.schemas.registerSchema(schemaRegisterSpec(a))
      },
    },
    {
      name: 'stream_query_records',
      annotations: WRITE,
      description:
        'Query or write records in a registered custom JSON Schema. `action:"write"` (or pass `records`/`record`) validates and persists structured records with `upsert | append | versioned` semantics and returns `{ inserted, updated, unchanged, skipped, versioned, rows }`. `action:"query"` filters with `where` (operators `eq/neq/ne/gt/gte/lt/lte/contains/in/nin`), sorts with `sortBy`/`sortDir`, supports `limit`/`offset`/`includeHistory`, and `since` returns the incremental diff of records updated after that timestamp.',
      schema: {
        action: z.enum(['query', 'write']).optional(),
        schema_id: z.string().optional(),
        schemaId: z.string().optional(),
        records: z.array(z.record(z.string(), z.unknown())).optional(),
        record: z.record(z.string(), z.unknown()).optional(),
        source_id: z.string().optional(),
        sourceId: z.string().optional(),
        signal_id: z.string().optional(),
        signalId: z.string().optional(),
        observed_at: z.string().optional(),
        observedAt: z.string().optional(),
        where: z.record(z.string(), z.unknown()).optional(),
        sort_by: z.string().optional(),
        sortBy: z.string().optional(),
        sort_dir: z.enum(['asc', 'desc']).optional(),
        sortDir: z.enum(['asc', 'desc']).optional(),
        since: z.string().optional(),
        include_history: z.boolean().optional(),
        includeHistory: z.boolean().optional(),
        limit: z.number().optional(),
        offset: z.number().optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const schemaId = pickString(a, 'schemaId', 'schema_id')
        if (!schemaId) throw new Error('schema_id (or schemaId) is required')
        const action = pickString(a, 'action') ?? (pick(a, 'records', 'record') !== undefined ? 'write' : 'query')
        if (action === 'write') {
          const records = recordListFrom(a)
          const sourceId = pickString(a, 'sourceId', 'source_id')
          const signalId = pickString(a, 'signalId', 'signal_id')
          const observedAt = pickString(a, 'observedAt', 'observed_at')
          if (observedAt && !Number.isFinite(Date.parse(observedAt))) throw new Error('observedAt must be an ISO timestamp')
          return knowledge.schemas.writeRecords(schemaId, records, {
            ...(sourceId ? { sourceId } : {}),
            ...(signalId ? { signalId } : {}),
            ...(observedAt ? { observedAt } : {}),
          })
        }
        return knowledge.schemas.queryRecords(schemaId, queryRecordsOptionsFrom(a))
      },
    },
    {
      name: 'stream_query_graph',
      annotations: WRITE,
      description:
        'Query or update the Graphiti-style bi-temporal knowledge graph. `action:"query"` filters beliefs by `namespace`, `entityId`/`entityQuery`, `campTag`, event-time `asOfValidAt`, ingestion-time `asOfRecordedAt`, `includeSuperseded`, `minActivation`, and `limit`; it returns structured `beliefs` plus clean ID-free rendered `markdown`/`context`. `action:"insert"` stores a belief (`entityId`, `entityName`, `claimText`, optional `validFrom`, `confidence`, `tier`, etc.); `action:"supersede"` inserts a replacement and invalidates the previous belief atomically (`oldId`, replacement fields or `next`, `validAt`); `action:"reinforce"` verifies a belief (`id`, optional `signalId`, `boostConfidence`).',
      schema: {
        action: z.enum(['query', 'insert', 'supersede', 'reinforce']).optional(),
        namespace: z.string().optional(),
        entity_id: z.string().optional(),
        entityId: z.string().optional(),
        entity_name: z.string().optional(),
        entityName: z.string().optional(),
        entity_query: z.string().optional(),
        entityQuery: z.string().optional(),
        camp_tag: z.string().optional(),
        campTag: z.string().optional(),
        as_of_valid_at: z.string().optional(),
        asOfValidAt: z.string().optional(),
        as_of_recorded_at: z.string().optional(),
        asOfRecordedAt: z.string().optional(),
        include_superseded: z.boolean().optional(),
        includeSuperseded: z.boolean().optional(),
        include_archived: z.boolean().optional(),
        includeArchived: z.boolean().optional(),
        include_retracted: z.boolean().optional(),
        includeRetracted: z.boolean().optional(),
        min_activation: z.number().optional(),
        minActivation: z.number().optional(),
        now_iso: z.string().optional(),
        nowIso: z.string().optional(),
        limit: z.number().optional(),
        id: z.string().optional(),
        belief_id: z.string().optional(),
        beliefId: z.string().optional(),
        old_id: z.string().optional(),
        oldId: z.string().optional(),
        belief: z.record(z.string(), z.unknown()).optional(),
        next: z.record(z.string(), z.unknown()).optional(),
        relation: z.string().optional(),
        claim_text: z.string().optional(),
        claimText: z.string().optional(),
        tier: z.enum(['ephemeral', 'tactical', 'structural']).optional(),
        half_life_days: z.number().optional(),
        halfLifeDays: z.number().optional(),
        base_weight: z.number().optional(),
        baseWeight: z.number().optional(),
        confidence: z.number().optional(),
        reuse_count: z.number().optional(),
        reuseCount: z.number().optional(),
        lifecycle: z.enum(['active', 'stale', 'archived', 'superseded', 'retracted']).optional(),
        valid_from: z.string().optional(),
        validFrom: z.string().optional(),
        valid_to: z.string().nullable().optional(),
        validTo: z.string().nullable().optional(),
        recorded_at: z.string().optional(),
        recordedAt: z.string().optional(),
        last_verified_at: z.string().optional(),
        lastVerifiedAt: z.string().optional(),
        superseded_by: z.string().nullable().optional(),
        supersededBy: z.string().nullable().optional(),
        source_signal_ids: z.array(z.string()).optional(),
        sourceSignalIds: z.array(z.string()).optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
        valid_at: z.string().optional(),
        validAt: z.string().optional(),
        verified_at: z.string().optional(),
        verifiedAt: z.string().optional(),
        signal_id: z.string().optional(),
        signalId: z.string().optional(),
        boost_confidence: z.union([z.number(), z.boolean()]).optional(),
        boostConfidence: z.union([z.number(), z.boolean()]).optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const action = pickString(a, 'action') ?? 'query'

        if (action === 'query') {
          const beliefs = knowledge.beliefs.queryGraph(queryGraphOptionsFrom(a))
          const markdown = knowledge.beliefs.renderForInjection(beliefs)
          return { action: 'query', count: beliefs.length, beliefs, markdown, context: markdown }
        }

        if (action === 'insert') {
          const beliefBody = pick(a, 'belief')
          const source = isPlainObject(beliefBody) ? { ...a, ...beliefBody } : a
          const fields = parseBeliefArgs(source)
          if (!fields.entityId || !fields.entityName || !fields.claimText) {
            throw new Error('entityId, entityName and claimText are required to insert a belief')
          }
          const belief = knowledge.beliefs.insert(fields as BeliefInsertInput)
          const markdown = knowledge.beliefs.renderForInjection([belief])
          return { action: 'insert', belief, markdown, context: markdown }
        }

        if (action === 'supersede') {
          const oldId = pickString(a, 'oldId', 'old_id')
          if (!oldId) throw new Error('oldId is required to supersede a belief')
          let nextSource: JsonObject
          const nextBody = pick(a, 'next')
          if (isPlainObject(nextBody)) {
            nextSource = nextBody
          } else {
            nextSource = { ...a }
            for (const key of ['action', 'oldId', 'old_id', 'validAt', 'valid_at', 'next', 'belief']) {
              delete nextSource[key]
            }
          }
          const nextFields = parseBeliefArgs(nextSource)
          if (!nextFields.claimText) throw new Error('claimText is required for the supersede replacement belief')
          const validAtRaw = pickString(a, 'validAt', 'valid_at')
          if (validAtRaw && !Number.isFinite(Date.parse(validAtRaw))) {
            throw new Error('validAt must be an ISO timestamp')
          }
          const validAt = validAtRaw ?? new Date().toISOString()
          if (!knowledge.beliefs.get(oldId)) throw new Error(`Belief not found: ${oldId}`)
          const result = knowledge.beliefs.applySupersede({
            oldId,
            next: nextFields as SupersedeReplacementInput,
            validAt,
          })
          const markdown = knowledge.beliefs.renderForInjection([result.old, result.next])
          return {
            action: 'supersede',
            old: result.old,
            previous: result.previous,
            next: result.next,
            markdown,
            context: markdown,
          }
        }

        if (action === 'reinforce') {
          const id = pickString(a, 'id', 'beliefId', 'belief_id')
          if (!id) throw new Error('id is required to reinforce a belief')
          if (!knowledge.beliefs.get(id)) throw new Error(`Belief not found: ${id}`)
          const opts: ReinforceOptions = {}
          const verifiedAt = pickString(a, 'verifiedAt', 'verified_at')
          if (verifiedAt) {
            if (!Number.isFinite(Date.parse(verifiedAt))) throw new Error('verifiedAt must be an ISO timestamp')
            opts.verifiedAt = verifiedAt
          }
          const signalId = pickString(a, 'signalId', 'signal_id')
          if (signalId) opts.signalId = signalId
          const boost = pick(a, 'boostConfidence', 'boost_confidence')
          if (boost !== undefined) {
            if (typeof boost === 'boolean' || (typeof boost === 'number' && Number.isFinite(boost))) {
              opts.boostConfidence = boost
            } else {
              throw new Error('boostConfidence must be a boolean or finite number')
            }
          }
          const belief = knowledge.beliefs.reinforce(id, opts)
          if (!belief) throw new Error(`Belief not found: ${id}`)
          const markdown = knowledge.beliefs.renderForInjection([belief])
          return { action: 'reinforce', belief, markdown, context: markdown }
        }

        throw new Error(`Unsupported action: ${action}`)
      },
    },
    {
      name: 'stream_webhook_subscribe',
      annotations: WRITE,
      description:
        'Manage one-way signed webhook subscriptions (`stream.webhook.delivery.v1`, HMAC-SHA256). `action:"create"` registers `{ name, webhook_url, filter? }` and returns the one-time raw `signingSecret` (later reads are masked); `action:"list"` lists subscriptions with masked secrets; `action:"update"` patches `{ id, name?, webhook_url?, enabled?, filter? }`; `action:"delete"` removes a subscription; `action:"deliveries"` returns recent delivery audit rows (`status`, `limit`).',
      schema: {
        action: z.enum(['create', 'list', 'update', 'delete', 'deliveries']).optional(),
        id: z.string().optional(),
        subscription_id: z.string().optional(),
        subscriptionId: z.string().optional(),
        name: z.string().optional(),
        webhook_url: z.string().optional(),
        webhookUrl: z.string().optional(),
        signing_secret: z.string().optional(),
        signingSecret: z.string().optional(),
        enabled: z.boolean().optional(),
        filter: z.record(z.string(), z.unknown()).optional(),
        status: z.enum(WEBHOOK_DELIVERY_STATUSES).optional(),
        limit: z.number().optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const action = pickString(a, 'action') ?? 'list'
        const { store, dispatcher } = knowledge.webhooks
        if (action === 'list') return store.listSubscriptions()
        if (action === 'deliveries') {
          const id = pickString(a, 'id', 'subscriptionId', 'subscription_id')
          const status = pickString(a, 'status')
          if (status && !(WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(status)) {
            throw new Error(`status must be one of ${WEBHOOK_DELIVERY_STATUSES.join(', ')}`)
          }
          const limit = pickNumber(a, 'limit')
          if (limit !== undefined) {
            if (!Number.isInteger(limit) || limit <= 0) throw new Error('limit must be a positive integer')
          }
          const opts = {
            ...(status ? { status: status as WebhookDeliveryStatus } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }
          return id ? dispatcher.listDeliveries(id, opts) : dispatcher.listDeliveries(opts)
        }
        if (action === 'create') {
          const name = pickString(a, 'name')
          if (!name) throw new Error('name is required to create a subscription')
          const webhookUrl = pickString(a, 'webhookUrl', 'webhook_url')
          if (!webhookUrl) throw new Error('webhook_url (or webhookUrl) is required to create a subscription')
          const signingSecret = pickString(a, 'signingSecret', 'signing_secret')
          const enabled = pickBoolean(a, 'enabled')
          const filter = webhookFilterFrom(pick(a, 'filter'))
          const created = store.createSubscription({
            name,
            webhookUrl,
            ...(signingSecret ? { signingSecret } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(filter ? { filter } : {}),
          })
          const masked = store.getSubscription(created.id) ?? {
            ...created,
            signingSecret: 'whsec_****',
          }
          return {
            action: 'create',
            ...masked,
            signingSecret: created.signingSecret,
            subscription: masked,
          }
        }
        const id = pickString(a, 'id', 'subscriptionId', 'subscription_id')
        if (!id) throw new Error(`id is required for action "${action}"`)
        if (action === 'update') {
          if (!store.getSubscription(id)) throw new Error(`Subscription not found: ${id}`)
          const name = pickString(a, 'name')
          const webhookUrl = pickString(a, 'webhookUrl', 'webhook_url')
          const signingSecret = pickString(a, 'signingSecret', 'signing_secret')
          const enabled = pickBoolean(a, 'enabled')
          const filter = webhookFilterFrom(pick(a, 'filter'))
          const updated = store.updateSubscription(id, {
            ...(name ? { name } : {}),
            ...(webhookUrl ? { webhookUrl } : {}),
            ...(signingSecret ? { signingSecret } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(filter ? { filter } : {}),
          })
          if (!updated) throw new Error(`Subscription not found: ${id}`)
          return updated
        }
        if (action === 'delete') {
          if (!store.getSubscription(id)) throw new Error(`Subscription not found: ${id}`)
          store.deleteSubscription(id)
          return { id, deleted: true }
        }
        throw new Error(`Unsupported action: ${action}`)
      },
    },
    {
      name: 'stream_feedback',
      annotations: WRITE,
      description:
        'Record anonymized quality feedback for a source into the L5 Beta(α, β) reputation store (`engage | save | cite | quick_skip | false_positive`). Only `{ source_id, signal_id?, action, recorded_at? }` is persisted — no user/account/device PII. Returns the updated source health including `mean`, `status`, `currentPollMinutes`, `alpha` and `beta`.',
      schema: {
        source_id: z.string().optional(),
        sourceId: z.string().optional(),
        signal_id: z.string().optional(),
        signalId: z.string().optional(),
        action: z.enum(FEEDBACK_ACTIONS),
        recorded_at: z.string().optional(),
        recordedAt: z.string().optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const sourceId = pickString(a, 'sourceId', 'source_id')
        if (!sourceId) throw new Error('source_id (or sourceId) is required')
        const signalId = pickString(a, 'signalId', 'signal_id')
        const action = pickString(a, 'action')
        if (!action || !(FEEDBACK_ACTIONS as readonly string[]).includes(action)) {
          throw new Error(`action must be one of ${FEEDBACK_ACTIONS.join(', ')}`)
        }
        const recordedAt = pickString(a, 'recordedAt', 'recorded_at')
        if (recordedAt && !Number.isFinite(Date.parse(recordedAt))) {
          throw new Error('recordedAt must be an ISO timestamp')
        }
        return knowledge.intelligence.reputation.recordFeedback({
          sourceId,
          ...(signalId ? { signalId } : {}),
          action: action as FeedbackAction,
          ...(recordedAt ? { recordedAt } : {}),
        })
      },
    },
    {
      name: 'stream_source_health',
      annotations: WRITE,
      description:
        'Inspect L5 source health: Beta(α, β) reputation, adaptive polling cadence (`currentPollMinutes`), metabolism report (top performers / throttled / quarantined / prune candidates) and 7–14 day sandbox candidates. Optionally pass `sandboxAction:"propose"` with `url` (and `observationDays` 7–14) or `sandboxAction:"evaluate"` with `nowIso` to advance the sandbox lifecycle.',
      schema: {
        source_id: z.string().optional(),
        sourceId: z.string().optional(),
        status: z.enum(['active', 'throttled', 'quarantined']).optional(),
        stage: z.enum(SANDBOX_STAGES).optional(),
        top_n: z.number().optional(),
        topN: z.number().optional(),
        now_iso: z.string().optional(),
        nowIso: z.string().optional(),
        sandbox_action: z.enum(['propose', 'evaluate']).optional(),
        sandboxAction: z.enum(['propose', 'evaluate']).optional(),
        url: z.string().optional(),
        discovered_from: z.string().optional(),
        discoveredFrom: z.string().optional(),
        observation_days: z.number().optional(),
        observationDays: z.number().optional(),
      },
      run: (args) => {
        const a = args as JsonObject
        const intelligence = knowledge.intelligence
        const sourceId = pickString(a, 'sourceId', 'source_id')
        const status = pickString(a, 'status')
        if (status && !['active', 'throttled', 'quarantined'].includes(status)) {
          throw new Error('status must be one of active, throttled, quarantined')
        }
        const stage = pickString(a, 'stage')
        if (stage && !(SANDBOX_STAGES as readonly string[]).includes(stage)) {
          throw new Error(`stage must be one of ${SANDBOX_STAGES.join(', ')}`)
        }
        const nowIso = pickString(a, 'nowIso', 'now_iso')
        if (nowIso && !Number.isFinite(Date.parse(nowIso))) {
          throw new Error('nowIso must be an ISO timestamp')
        }
        const topN = pickNumber(a, 'topN', 'top_n')
        if (topN !== undefined && (!Number.isFinite(topN) || topN <= 0)) {
          throw new Error('topN must be a positive number')
        }
        const sandboxAction = pickString(a, 'sandboxAction', 'sandbox_action')
        if (sandboxAction !== undefined && sandboxAction !== 'propose' && sandboxAction !== 'evaluate') {
          throw new Error('sandboxAction must be "propose" or "evaluate"')
        }
        let candidate: unknown
        let evaluation: unknown
        if (sandboxAction === 'propose') {
          const url = pickString(a, 'url')
          if (!url) throw new Error('url is required when sandboxAction is "propose"')
          const discoveredFrom = pickString(a, 'discoveredFrom', 'discovered_from')
          const observationDays = pickNumber(a, 'observationDays', 'observation_days')
          candidate = intelligence.sandbox.proposeCandidate({
            url,
            ...(discoveredFrom ? { discoveredFrom } : {}),
            ...(observationDays !== undefined ? { observationDays } : {}),
          }, nowIso)
        } else if (sandboxAction === 'evaluate') {
          evaluation = intelligence.sandbox.evaluateCandidates(nowIso ?? new Date().toISOString())
        }
        const sources = sourceId
          ? (() => {
              const health = intelligence.reputation.getSourceHealth(sourceId)
              return health && (!status || health.status === status) ? [health] : []
            })()
          : intelligence.reputation.listSourceHealth(status ? { status: status as SourceStatus } : {})
        const metabolism = intelligence.reputation.generateMetabolismReport({
          ...(topN !== undefined ? { topN } : {}),
          ...(nowIso ? { nowIso } : {}),
        })
        const sandbox = intelligence.sandbox.listCandidates(stage ? { stage: stage as SandboxStage } : {})
        return {
          sources,
          ...(sourceId ? { source: sources[0] ?? null } : {}),
          metabolism,
          sandbox,
          ...(candidate !== undefined ? { candidate } : {}),
          ...(evaluation !== undefined ? { evaluation } : {}),
        }
      },
    },
  ]
}

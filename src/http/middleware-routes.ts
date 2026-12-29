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
import { z } from 'zod'
import {
  FEEDBACK_ACTIONS,
  SANDBOX_STAGES,
  type AttributionOptions,
  type AttributionSignal,
  type BlindspotEvent,
  type BlindspotOptions,
  type BridgingPolicy,
  type BridgingSignal,
  type FeedbackAction,
  type SandboxStage,
  type SourceStatus,
} from '../intelligence/index.ts'
import {
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_EVENT_TYPES,
  type WebhookDeliveryRecord,
  type WebhookDeliveryStatus,
  type WebhookEventType,
  type WebhookFilter,
} from '../webhooks/index.ts'
import {
  buildDailyDigest,
  buildPinnedExportPack,
  evaluateAccuracy,
  importSources,
  importedSourceKindSchema,
  parseChangeDetectionWebhook,
  renderAccuracyEvalMarkdown,
  renderDailyDigestMarkdown,
  type CredibilityTier,
  type ImportFormat,
  type ImportedSourceKind,
} from '../middleware/index.ts'
import { mountFeedRoutes } from './feeds.ts'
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
  dataDir?: string
}

type JsonObject = Record<string, unknown>

class RouteInputError extends Error {}

const TIERS = new Set(['ephemeral', 'tactical', 'structural'])
const LIFECYCLES = new Set(['active', 'stale', 'archived', 'superseded', 'retracted'])
const IMPORT_FORMATS = new Set(['horizon', 'opml', 'substack', 'osint'])
const IMPORTED_SOURCE_KINDS = new Set<string>(importedSourceKindSchema.options)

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

  const sessionDate = optionalNullableString(raw, ['sessionDate', 'session_date'], 'sessionDate')
  if (sessionDate !== undefined) out.sessionDate = sessionDate

  const eventDate = optionalNullableString(raw, ['eventDate', 'event_date'], 'eventDate')
  if (eventDate !== undefined) out.eventDate = eventDate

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

// ── Stream M3 Wave 2 request schemas ─────────────────────────────────────────────

const signalRecordSchema = z.record(z.string(), z.unknown())

const webhookFilterSchema = z.object({
  schemaId: z.string().optional(),
  schema_id: z.string().optional(),
  sourceIds: z.array(z.string()).optional(),
  source_ids: z.array(z.string()).optional(),
  namespace: z.string().optional(),
  campTags: z.array(z.string()).optional(),
  camp_tags: z.array(z.string()).optional(),
  eventTypes: z.array(z.enum(WEBHOOK_EVENT_TYPES)).optional(),
  event_types: z.array(z.enum(WEBHOOK_EVENT_TYPES)).optional(),
  minBridgingMultiplier: z.number().finite().optional(),
  min_bridging_multiplier: z.number().finite().optional(),
  blindspotOnly: z.boolean().optional(),
  blindspot_only: z.boolean().optional(),
})

type WebhookFilterInput = z.infer<typeof webhookFilterSchema>

function toWebhookFilter(input: WebhookFilterInput): WebhookFilter {
  const filter: WebhookFilter = {}
  const schemaId = input.schemaId ?? input.schema_id
  if (schemaId !== undefined) filter.schemaId = schemaId
  const sourceIds = input.sourceIds ?? input.source_ids
  if (sourceIds !== undefined) filter.sourceIds = sourceIds
  if (input.namespace !== undefined) filter.namespace = input.namespace
  const campTags = input.campTags ?? input.camp_tags
  if (campTags !== undefined) filter.campTags = campTags
  const eventTypes = input.eventTypes ?? input.event_types
  if (eventTypes !== undefined) filter.eventTypes = eventTypes
  const minBridgingMultiplier = input.minBridgingMultiplier ?? input.min_bridging_multiplier
  if (minBridgingMultiplier !== undefined) filter.minBridgingMultiplier = minBridgingMultiplier
  const blindspotOnly = input.blindspotOnly ?? input.blindspot_only
  if (blindspotOnly !== undefined) filter.blindspotOnly = blindspotOnly
  return filter
}

const createSubscriptionSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  webhookUrl: z.string().trim().min(1).optional(),
  webhook_url: z.string().trim().min(1).optional(),
  signingSecret: z.string().trim().min(1).optional(),
  signing_secret: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  filter: webhookFilterSchema.optional(),
}).refine((value) => (value.webhookUrl ?? value.webhook_url) !== undefined, {
  message: 'webhookUrl is required',
  path: ['webhookUrl'],
})

const updateSubscriptionSchema = z.object({
  name: z.string().trim().min(1).optional(),
  webhookUrl: z.string().trim().min(1).optional(),
  webhook_url: z.string().trim().min(1).optional(),
  signingSecret: z.string().trim().min(1).optional(),
  signing_secret: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  filter: webhookFilterSchema.optional(),
})

const dispatchBodySchema = z.object({
  eventType: z.enum(WEBHOOK_EVENT_TYPES).optional(),
  event_type: z.enum(WEBHOOK_EVENT_TYPES).optional(),
  items: z.array(z.unknown()),
  schemaId: z.string().optional(),
  schema_id: z.string().optional(),
  sourceId: z.string().optional(),
  source_id: z.string().optional(),
  namespace: z.string().optional(),
  campTag: z.string().optional(),
  camp_tag: z.string().optional(),
  bridgingMultiplier: z.number().finite().optional(),
  bridging_multiplier: z.number().finite().optional(),
  isBlindspot: z.boolean().optional(),
  is_blindspot: z.boolean().optional(),
}).refine((value) => (value.eventType ?? value.event_type) !== undefined, {
  message: 'eventType is required',
  path: ['eventType'],
})

const feedbackBodySchema = z.object({
  sourceId: z.string().trim().min(1).optional(),
  source_id: z.string().trim().min(1).optional(),
  signalId: z.string().trim().min(1).optional(),
  signal_id: z.string().trim().min(1).optional(),
  action: z.enum(FEEDBACK_ACTIONS),
  recordedAt: z.string().trim().min(1).optional(),
  recorded_at: z.string().trim().min(1).optional(),
}).refine((value) => (value.sourceId ?? value.source_id) !== undefined, {
  message: 'sourceId is required',
  path: ['sourceId'],
})

const sandboxBodySchema = z.object({
  action: z.enum(['propose', 'observe', 'evaluate']),
  url: z.string().trim().min(1).optional(),
  discoveredFrom: z.string().trim().min(1).optional(),
  discovered_from: z.string().trim().min(1).optional(),
  observationDays: z.number().finite().optional(),
  observation_days: z.number().finite().optional(),
  candidateId: z.string().trim().min(1).optional(),
  candidate_id: z.string().trim().min(1).optional(),
  signalsDelta: z.number().finite().nonnegative().optional(),
  signals_delta: z.number().finite().nonnegative().optional(),
  positiveDelta: z.number().finite().nonnegative().optional(),
  positive_delta: z.number().finite().nonnegative().optional(),
  negativeDelta: z.number().finite().nonnegative().optional(),
  negative_delta: z.number().finite().nonnegative().optional(),
  nowIso: z.string().trim().min(1).optional(),
  now: z.string().trim().min(1).optional(),
})

const attributionOptionsSchema = z.object({
  officialDomains: z.array(z.string()).optional(),
  official_domains: z.array(z.string()).optional(),
  firstPartyAuthors: z.array(z.string()).optional(),
  first_party_authors: z.array(z.string()).optional(),
  replaceOfficialDomains: z.boolean().optional(),
  replace_official_domains: z.boolean().optional(),
})

const bridgingPairSchema = z.tuple([z.string(), z.string()])

const bridgingPolicySchema = z.object({
  declaredCamps: z.array(z.string()).optional(),
  declared_camps: z.array(z.string()).optional(),
  bridgingPairs: z.array(bridgingPairSchema).optional(),
  bridging_pairs: z.array(bridgingPairSchema).optional(),
  minTotalSamples: z.number().finite().optional(),
  min_total_samples: z.number().finite().optional(),
  minPerCampSamples: z.number().finite().optional(),
  min_per_camp_samples: z.number().finite().optional(),
  minNetApprovalRatio: z.number().finite().optional(),
  min_net_approval_ratio: z.number().finite().optional(),
  echoPenalty: z.number().finite().optional(),
  echo_penalty: z.number().finite().optional(),
  crossCampBoost: z.number().finite().optional(),
  cross_camp_boost: z.number().finite().optional(),
  bridgingPairBoost: z.number().finite().optional(),
  bridging_pair_boost: z.number().finite().optional(),
})

const blindspotOptionsSchema = z.object({
  declaredCamps: z.array(z.string()).optional(),
  declared_camps: z.array(z.string()).optional(),
  bridgingPairs: z.array(bridgingPairSchema).optional(),
  bridging_pairs: z.array(bridgingPairSchema).optional(),
  minLeadingCampSamples: z.number().int().nonnegative().optional(),
  min_leading_camp_samples: z.number().int().nonnegative().optional(),
})

const evaluateBodySchema = z.object({
  signals: z.array(signalRecordSchema).optional(),
  cluster: z.array(signalRecordSchema).optional(),
  attributionSignals: z.array(signalRecordSchema).optional(),
  attribution_signals: z.array(signalRecordSchema).optional(),
  attributionOptions: attributionOptionsSchema.optional(),
  attribution_options: attributionOptionsSchema.optional(),
  bridgingSignals: z.array(signalRecordSchema).optional(),
  bridging_signals: z.array(signalRecordSchema).optional(),
  bridgingPolicy: bridgingPolicySchema.optional(),
  bridging_policy: bridgingPolicySchema.optional(),
  events: z.array(signalRecordSchema).optional(),
  blindspotOptions: blindspotOptionsSchema.optional(),
  blindspot_options: blindspotOptionsSchema.optional(),
  declaredCamps: z.array(z.string()).optional(),
  declared_camps: z.array(z.string()).optional(),
  bridgingPairs: z.array(bridgingPairSchema).optional(),
  bridging_pairs: z.array(bridgingPairSchema).optional(),
  minLeadingCampSamples: z.number().int().nonnegative().optional(),
  min_leading_camp_samples: z.number().int().nonnegative().optional(),
  dispatchWebhooks: z.boolean().optional(),
  dispatch_webhooks: z.boolean().optional(),
  sourceId: z.string().optional(),
  source_id: z.string().optional(),
  schemaId: z.string().optional(),
  schema_id: z.string().optional(),
  namespace: z.string().optional(),
  campTag: z.string().optional(),
  camp_tag: z.string().optional(),
})

function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    const details = result.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'body'
      return `${path}: ${issue.message}`
    })
    throw new RouteInputError(details.join('; '))
  }
  return result.data
}

function toAttributionOptions(input: z.infer<typeof attributionOptionsSchema> | undefined): AttributionOptions {
  if (!input) return {}
  const officialDomains = input.officialDomains ?? input.official_domains
  const firstPartyAuthors = input.firstPartyAuthors ?? input.first_party_authors
  const replaceOfficialDomains = input.replaceOfficialDomains ?? input.replace_official_domains
  return {
    ...(officialDomains !== undefined ? { officialDomains } : {}),
    ...(firstPartyAuthors !== undefined ? { firstPartyAuthors } : {}),
    ...(replaceOfficialDomains !== undefined ? { replaceOfficialDomains } : {}),
  }
}

function toBridgingPolicy(input: z.infer<typeof bridgingPolicySchema> | undefined): BridgingPolicy {
  if (!input) return {}
  const declaredCamps = input.declaredCamps ?? input.declared_camps
  const bridgingPairs = input.bridgingPairs ?? input.bridging_pairs
  const minTotalSamples = input.minTotalSamples ?? input.min_total_samples
  const minPerCampSamples = input.minPerCampSamples ?? input.min_per_camp_samples
  const minNetApprovalRatio = input.minNetApprovalRatio ?? input.min_net_approval_ratio
  const echoPenalty = input.echoPenalty ?? input.echo_penalty
  const crossCampBoost = input.crossCampBoost ?? input.cross_camp_boost
  const bridgingPairBoost = input.bridgingPairBoost ?? input.bridging_pair_boost
  return {
    ...(declaredCamps !== undefined ? { declaredCamps } : {}),
    ...(bridgingPairs !== undefined ? { bridgingPairs } : {}),
    ...(minTotalSamples !== undefined ? { minTotalSamples } : {}),
    ...(minPerCampSamples !== undefined ? { minPerCampSamples } : {}),
    ...(minNetApprovalRatio !== undefined ? { minNetApprovalRatio } : {}),
    ...(echoPenalty !== undefined ? { echoPenalty } : {}),
    ...(crossCampBoost !== undefined ? { crossCampBoost } : {}),
    ...(bridgingPairBoost !== undefined ? { bridgingPairBoost } : {}),
  }
}

function parseDeliveryStatus(raw: string | undefined): WebhookDeliveryStatus | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = raw.trim()
  if (!(WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(value)) {
    throw new RouteInputError(`status must be one of ${WEBHOOK_DELIVERY_STATUSES.join(', ')}`)
  }
  return value as WebhookDeliveryStatus
}

interface DispatchSummary {
  eventType: WebhookEventType
  matched: number
  delivered: number
  failed: number
}

function summarizeDispatch(result: {
  eventType: WebhookEventType
  matched: number
  deliveries: WebhookDeliveryRecord[]
}): DispatchSummary {
  return {
    eventType: result.eventType,
    matched: result.matched,
    delivered: result.deliveries.filter((delivery) => delivery.status === 'delivered').length,
    failed: result.deliveries.filter((delivery) => delivery.status === 'failed').length,
  }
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

    const apply = optionalBoolean(body, ['apply'], 'apply') ?? false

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

    if (apply) {
      const persisted = knowledge.importedSources.upsertBatch(format, result.sources)
      return c.json({
        ok: true,
        data: {
          ...result,
          applied: true,
          persistedCount: persisted.persistedCount,
          updatedCount: persisted.updatedCount,
        },
      })
    }
    return c.json({ ok: true, data: result })
  }))

  app.get('/api/v1/sources/imported', handle((c) => {
    const query = c.req.query()
    const formatRaw = query.format?.trim()
    let format: ImportFormat | undefined
    if (formatRaw) {
      if (!IMPORT_FORMATS.has(formatRaw)) {
        return fail(c, 400, 'format must be one of horizon, opml, substack, osint')
      }
      format = formatRaw as ImportFormat
    }

    const kindRaw = query.kind?.trim()
    let kind: ImportedSourceKind | undefined
    if (kindRaw) {
      if (!IMPORTED_SOURCE_KINDS.has(kindRaw)) {
        return fail(c, 400, `kind must be one of ${[...IMPORTED_SOURCE_KINDS].join(', ')}`)
      }
      kind = kindRaw as ImportedSourceKind
    }

    const enabled = parseBooleanParam(query.enabled, 'enabled')
    const items = knowledge.importedSources.list({
      ...(format !== undefined ? { format } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    })
    return c.json({ ok: true, data: items })
  }))

  app.delete('/api/v1/sources/imported/:sourceId', handle((c) => {
    const sourceId = c.req.param('sourceId') ?? ''
    const deleted = knowledge.importedSources.delete(sourceId)
    if (!deleted) {
      return fail(c, 404, `Imported source not found: ${sourceId}`)
    }
    return c.json({ ok: true, data: { sourceId, deleted: true } })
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

    const dispatchWebhooks = optionalBoolean(body, ['dispatchWebhooks', 'dispatch_webhooks'], 'dispatchWebhooks') ?? false

    try {
      const result = knowledge.schemas.writeRecords(schemaId, records, opts)
      if (dispatchWebhooks && result.inserted + result.updated > 0) {
        const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
          eventType: 'records.changed',
          items: result.rows as unknown as Array<Record<string, unknown>>,
          schemaId,
          ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}),
        })
        const summary = summarizeDispatch(dispatched)
        return c.json({
          ok: true,
          data: { ...result, errors: [], webhookDeliveries: dispatched.deliveries, webhookSummary: summary },
          webhookDeliveries: dispatched.deliveries,
          webhookSummary: summary,
        })
      }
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
      const dispatchWebhooks = optionalBoolean(body, ['dispatchWebhooks', 'dispatch_webhooks'], 'dispatchWebhooks') ?? false
      if (dispatchWebhooks) {
        const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
          eventType: 'beliefs.updated',
          items: [belief] as unknown as Array<Record<string, unknown>>,
          namespace: belief.namespace,
          ...(typeof belief.campTag === 'string' ? { campTag: belief.campTag } : {}),
        })
        const summary = summarizeDispatch(dispatched)
        return c.json({
          ok: true,
          action: 'insert',
          data: { ...belief, webhookDeliveries: dispatched.deliveries, webhookSummary: summary },
          webhookDeliveries: dispatched.deliveries,
          webhookSummary: summary,
        })
      }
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
        const dispatchWebhooks = optionalBoolean(body, ['dispatchWebhooks', 'dispatch_webhooks'], 'dispatchWebhooks') ?? false
        if (dispatchWebhooks) {
          const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
            eventType: 'beliefs.updated',
            items: [result.old, result.next] as unknown as Array<Record<string, unknown>>,
            namespace: result.next.namespace,
            ...(typeof result.next.campTag === 'string' ? { campTag: result.next.campTag } : {}),
          })
          const summary = summarizeDispatch(dispatched)
          return c.json({
            ok: true,
            action: 'supersede',
            data: { ...result, webhookDeliveries: dispatched.deliveries, webhookSummary: summary },
            webhookDeliveries: dispatched.deliveries,
            webhookSummary: summary,
          })
        }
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

  const handleGraphQuery = handle((c) => {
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
      const userQuery = query.query?.trim()
      if (userQuery) opts.query = userQuery
      const includeHistoryRaw = query.includeHistory ?? query.include_history
      const includeHistory = parseBooleanParam(includeHistoryRaw, 'includeHistory')
      if (includeHistory !== undefined) opts.includeHistory = includeHistory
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

      const { beliefs, metadata } = knowledge.beliefs.queryGraphWithMetadata(opts)
      if (formatRaw === 'markdown') {
        const markdown = knowledge.beliefs.renderForInjection(beliefs, {
          historyMode: metadata.historyRoutingApplied,
        })
        return c.json({ ok: true, format: 'markdown', data: markdown, meta: metadata })
      }
      return c.json({ ok: true, format: 'json', data: beliefs, meta: metadata })
    } catch (error) {
      if (error instanceof RouteInputError) return fail(c, 400, error.message)
      return fail(c, 400, errorMessage(error))
    }
  })

  app.get('/api/v1/graph/beliefs', handleGraphQuery)
  app.get('/api/v1/knowledge/graph', handleGraphQuery)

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

  // ── M3-B one-way subscriptions & signed webhook dispatch ──────────────────────────
  app.post('/api/v1/subscriptions', handle(async (c) => {
    const body = await readJsonObject(c)
    const input = parseWithSchema(createSubscriptionSchema, body)
    const webhookUrl = input.webhookUrl ?? input.webhook_url
    if (!webhookUrl) return fail(c, 400, 'webhookUrl is required')
    const signingSecret = input.signingSecret ?? input.signing_secret
    let created
    try {
      created = knowledge.webhooks.store.createSubscription({
        ...(input.id !== undefined ? { id: input.id } : {}),
        name: input.name,
        webhookUrl,
        ...(signingSecret !== undefined ? { signingSecret } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.filter ? { filter: toWebhookFilter(input.filter) } : {}),
      })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
    const masked = knowledge.webhooks.store.getSubscription(created.id) ?? {
      ...created,
      signingSecret: 'whsec_****',
    }
    return c.json({
      ok: true,
      data: {
        ...masked,
        signingSecret: created.signingSecret,
        subscription: masked,
      },
    })
  }))

  app.get('/api/v1/subscriptions', handle((c) => {
    return c.json({ ok: true, data: knowledge.webhooks.store.listSubscriptions() })
  }))

  app.patch('/api/v1/subscriptions/:id', handle(async (c) => {
    const id = c.req.param('id') ?? ''
    if (!knowledge.webhooks.store.getSubscription(id)) {
      return fail(c, 404, `Subscription not found: ${id}`)
    }
    const body = await readJsonObject(c)
    const input = parseWithSchema(updateSubscriptionSchema, body)
    const webhookUrl = input.webhookUrl ?? input.webhook_url
    const signingSecret = input.signingSecret ?? input.signing_secret
    let updated
    try {
      updated = knowledge.webhooks.store.updateSubscription(id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(webhookUrl !== undefined ? { webhookUrl } : {}),
        ...(signingSecret !== undefined ? { signingSecret } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.filter ? { filter: toWebhookFilter(input.filter) } : {}),
      })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
    if (!updated) return fail(c, 404, `Subscription not found: ${id}`)
    return c.json({ ok: true, data: updated })
  }))

  app.delete('/api/v1/subscriptions/:id', handle((c) => {
    const id = c.req.param('id') ?? ''
    const deleted = knowledge.webhooks.store.deleteSubscription(id)
    if (!deleted) return fail(c, 404, `Subscription not found: ${id}`)
    return c.json({ ok: true, data: { id, deleted: true } })
  }))

  app.get('/api/v1/subscriptions/:id/deliveries', handle((c) => {
    const id = c.req.param('id') ?? ''
    if (!knowledge.webhooks.store.getSubscription(id)) {
      return fail(c, 404, `Subscription not found: ${id}`)
    }
    const query = c.req.query()
    try {
      const status = parseDeliveryStatus(query.status)
      const limit = parseIntegerParam(query.limit, 'limit', 1)
      const deliveries = knowledge.webhooks.dispatcher.listDeliveries(id, {
        ...(status !== undefined ? { status } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      return c.json({ ok: true, data: deliveries })
    } catch (error) {
      if (error instanceof RouteInputError) return fail(c, 400, error.message)
      return fail(c, 400, errorMessage(error))
    }
  }))

  app.post('/api/v1/webhooks/dispatch', handle(async (c) => {
    const body = await readJsonObject(c)
    const input = parseWithSchema(dispatchBodySchema, body)
    const eventType = input.eventType ?? input.event_type
    if (!eventType) return fail(c, 400, 'eventType is required')
    const schemaId = input.schemaId ?? input.schema_id
    const sourceId = input.sourceId ?? input.source_id
    const campTag = input.campTag ?? input.camp_tag
    const bridgingMultiplier = input.bridgingMultiplier ?? input.bridging_multiplier
    const isBlindspot = input.isBlindspot ?? input.is_blindspot
    try {
      const result = await knowledge.webhooks.dispatcher.dispatchEvent({
        eventType,
        items: input.items as unknown as Array<Record<string, unknown>>,
        ...(schemaId !== undefined ? { schemaId } : {}),
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
        ...(campTag !== undefined ? { campTag } : {}),
        ...(bridgingMultiplier !== undefined ? { bridgingMultiplier } : {}),
        ...(isBlindspot !== undefined ? { isBlindspot } : {}),
      })
      return c.json({ ok: true, data: result })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
  }))

  // ── M3-A L5 anonymized feedback & source health / sandbox ──────────────────────────
  app.post('/api/v1/feedback', handle(async (c) => {
    const body = await readJsonObject(c)
    const input = parseWithSchema(feedbackBodySchema, body)
    const sourceId = input.sourceId ?? input.source_id
    if (!sourceId) return fail(c, 400, 'sourceId is required')
    const signalId = input.signalId ?? input.signal_id
    const recordedAt = input.recordedAt ?? input.recorded_at
    if (recordedAt !== undefined && !Number.isFinite(Date.parse(recordedAt))) {
      return fail(c, 400, 'recordedAt must be an ISO timestamp')
    }
    try {
      const result = knowledge.intelligence.reputation.recordFeedback({
        sourceId,
        ...(signalId !== undefined ? { signalId } : {}),
        action: input.action as FeedbackAction,
        ...(recordedAt !== undefined ? { recordedAt } : {}),
      })
      return c.json({ ok: true, data: result })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
  }))

  app.get('/api/v1/sources/health', handle((c) => {
    const query = c.req.query()
    const sourceId = query.sourceId?.trim() || query.source_id?.trim() || undefined
    const statusRaw = query.status?.trim()
    if (statusRaw && !['active', 'throttled', 'quarantined'].includes(statusRaw)) {
      return fail(c, 400, 'status must be one of active, throttled, quarantined')
    }
    const status = statusRaw as SourceStatus | undefined
    try {
      const reputation = knowledge.intelligence.reputation
      const sources = sourceId
        ? (() => {
            const health = reputation.getSourceHealth(sourceId)
            return health && (!status || health.status === status) ? [health] : []
          })()
        : reputation.listSourceHealth(status ? { status } : {})
      return c.json({
        ok: true,
        data: {
          sources,
          ...(sourceId ? { source: sources[0] ?? null } : {}),
          metabolism: reputation.generateMetabolismReport(),
          sandbox: knowledge.intelligence.sandbox.listCandidates(),
          urlPlugins: knowledge.urlPluginHealth.listHealth(),
        },
      })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
  }))

  app.post('/api/v1/sources/sandbox', handle(async (c) => {
    const body = await readJsonObject(c)
    const input = parseWithSchema(sandboxBodySchema, body)
    const nowIso = input.nowIso ?? input.now
    if (nowIso !== undefined && !Number.isFinite(Date.parse(nowIso))) {
      return fail(c, 400, 'nowIso must be an ISO timestamp')
    }
    const sandbox = knowledge.intelligence.sandbox
    try {
      if (input.action === 'propose') {
        if (!input.url) return fail(c, 400, 'url is required for action "propose"')
        const discoveredFrom = input.discoveredFrom ?? input.discovered_from
        const observationDays = input.observationDays ?? input.observation_days
        const candidate = sandbox.proposeCandidate({
          url: input.url,
          ...(discoveredFrom !== undefined ? { discoveredFrom } : {}),
          ...(observationDays !== undefined ? { observationDays } : {}),
        }, nowIso)
        return c.json({ ok: true, action: 'propose', data: candidate })
      }
      if (input.action === 'observe') {
        let candidateId = input.candidateId ?? input.candidate_id
        if (!candidateId && input.url) {
          candidateId = sandbox.getCandidateByUrl(input.url)?.candidateId
        }
        if (!candidateId) return fail(c, 400, 'candidateId (or url) is required for action "observe"')
        if (!sandbox.getCandidate(candidateId)) {
          return fail(c, 404, `Sandbox candidate not found: ${candidateId}`)
        }
        const signalsDelta = input.signalsDelta ?? input.signals_delta
        const positiveDelta = input.positiveDelta ?? input.positive_delta
        const negativeDelta = input.negativeDelta ?? input.negative_delta
        const candidate = sandbox.recordCandidateObservation(candidateId, {
          ...(signalsDelta !== undefined ? { signalsDelta } : {}),
          ...(positiveDelta !== undefined ? { positiveDelta } : {}),
          ...(negativeDelta !== undefined ? { negativeDelta } : {}),
        }, nowIso)
        return c.json({ ok: true, action: 'observe', data: candidate })
      }
      const evaluation = sandbox.evaluateCandidates(nowIso ?? new Date().toISOString())
      return c.json({ ok: true, action: 'evaluate', data: evaluation })
    } catch (error) {
      return fail(c, 400, errorMessage(error))
    }
  }))

  // ── M3-A L2/L4 intelligence evaluation ───────────────────────────────────────────
  app.post('/api/v1/intelligence/evaluate', handle(async (c) => {
    const body = await readJsonObject(c)
    const input = parseWithSchema(evaluateBodySchema, body)
    const intelligence = knowledge.intelligence
    const rawSignals = input.signals ?? input.cluster ?? input.attributionSignals ?? input.attribution_signals
    const attribution = rawSignals
      ? intelligence.attributePrimarySource(
          rawSignals as AttributionSignal[],
          toAttributionOptions(input.attributionOptions ?? input.attribution_options),
        )
      : null
    const bridgingSignals = input.bridgingSignals ?? input.bridging_signals ?? input.signals ?? input.cluster ?? []
    const policy = toBridgingPolicy(input.bridgingPolicy ?? input.bridging_policy)
    const bridging = intelligence.evaluateBridging(bridgingSignals as BridgingSignal[], policy)
    const events = input.events ?? []
    const blindspotInput = input.blindspotOptions ?? input.blindspot_options
    const declaredCamps =
      blindspotInput?.declaredCamps ??
      blindspotInput?.declared_camps ??
      input.declaredCamps ??
      input.declared_camps ??
      policy.declaredCamps ??
      []
    const bridgingPairs =
      blindspotInput?.bridgingPairs ??
      blindspotInput?.bridging_pairs ??
      input.bridgingPairs ??
      input.bridging_pairs ??
      policy.bridgingPairs ??
      []
    const minLeadingCampSamples =
      blindspotInput?.minLeadingCampSamples ??
      blindspotInput?.min_leading_camp_samples ??
      input.minLeadingCampSamples ??
      input.min_leading_camp_samples
    const blindspotOpts: BlindspotOptions = {
      declaredCamps,
      ...(bridgingPairs.length > 0 ? { bridgingPairs } : {}),
      ...(minLeadingCampSamples !== undefined ? { minLeadingCampSamples } : {}),
    }
    const blindspots = intelligence.detectBlindspots(events as BlindspotEvent[], blindspotOpts)

    const dispatchWebhooks = input.dispatchWebhooks ?? input.dispatch_webhooks ?? false
    const webhookDeliveries: WebhookDeliveryRecord[] = []
    const webhookDispatches: DispatchSummary[] = []
    if (dispatchWebhooks) {
      const sourceId = input.sourceId ?? input.source_id
      const schemaId = input.schemaId ?? input.schema_id
      const campTag = input.campTag ?? input.camp_tag
      const base = {
        ...(schemaId !== undefined ? { schemaId } : {}),
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
        ...(campTag !== undefined ? { campTag } : {}),
        bridgingMultiplier: bridging.multiplier,
      }
      try {
        if (blindspots.length > 0) {
          const result = await knowledge.webhooks.dispatcher.dispatchEvent({
            eventType: 'blindspot.detected',
            items: blindspots as unknown as Array<Record<string, unknown>>,
            ...base,
            isBlindspot: true,
          })
          webhookDeliveries.push(...result.deliveries)
          webhookDispatches.push(summarizeDispatch(result))
        } else {
          const items = events.length > 0 ? events : (rawSignals ?? [])
          if (items.length > 0) {
            const result = await knowledge.webhooks.dispatcher.dispatchEvent({
              eventType: 'signals.batch',
              items: items as Array<Record<string, unknown>>,
              ...base,
            })
            webhookDeliveries.push(...result.deliveries)
            webhookDispatches.push(summarizeDispatch(result))
          }
        }
      } catch (error) {
        return fail(c, 400, errorMessage(error))
      }
    }
    return c.json({
      ok: true,
      data: {
        attribution,
        bridging,
        blindspots,
        ...(dispatchWebhooks ? { webhookDeliveries, webhookDispatches } : {}),
      },
    })
  }))

  // ── M5-B/C Daily compressed digest & sanitized pinned-post export pack ───────────
  app.get('/api/v1/digest/daily', handle((c) => {
    const query = c.req.query()
    const hours = parseNumberParam(query.hours, 'hours')
    if (hours !== undefined && hours <= 0) {
      return fail(c, 400, 'hours must be > 0')
    }
    const limit = parseIntegerParam(query.limit, 'limit', 1)
    const namespace = query.namespace?.trim() || undefined
    const formatRaw = query.format?.trim().toLowerCase() || 'json'
    if (formatRaw !== 'json' && formatRaw !== 'markdown') {
      return fail(c, 400, 'format must be "json" or "markdown"')
    }

    const digest = buildDailyDigest(knowledge, {
      ...(hours !== undefined ? { hours } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(namespace ? { namespace } : {}),
      format: formatRaw,
    })

    if (formatRaw === 'markdown') {
      return c.text(renderDailyDigestMarkdown(digest), 200, {
        'content-type': 'text/markdown; charset=utf-8',
      })
    }
    return c.json({ ok: true, data: digest })
  }))

  app.get('/api/v1/export/pinned-pack', handle((c) => {
    const query = c.req.query()
    const days = parseIntegerParam(query.days, 'days', 1)
    const hours = parseNumberParam(query.hours, 'hours')
    if (hours !== undefined && hours <= 0) {
      return fail(c, 400, 'hours must be > 0')
    }
    const limit = parseIntegerParam(query.limit, 'limit', 1)
    const channel = query.channel?.trim() || 'default-timeline'
    const namespace = query.namespace?.trim() || undefined
    const formatRaw = query.format?.trim().toLowerCase() || 'json'
    if (formatRaw !== 'json' && formatRaw !== 'markdown' && formatRaw !== 'opml') {
      return fail(c, 400, 'format must be "json", "markdown", or "opml"')
    }

    const pack = buildPinnedExportPack({
      knowledge,
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(hours !== undefined ? { hours } : {}),
      ...(limit !== undefined ? { limit } : {}),
      channel,
      ...(namespace ? { namespace } : {}),
    })

    if (formatRaw === 'markdown') {
      return c.text(pack.markdown, 200, {
        'content-type': 'text/markdown; charset=utf-8',
      })
    }
    if (formatRaw === 'opml') {
      return c.text(pack.opml, 200, {
        'content-type': 'application/xml; charset=utf-8',
      })
    }
    return c.json({ ok: true, data: pack })
  }))

  // ── M5.1 Open-source 100-point Accuracy Rubric v1.0 Evaluator ────────────────────
  app.get('/api/v1/eval/accuracy', handle((c) => {
    const query = c.req.query()
    const hours = parseNumberParam(query.hours, 'hours')
    if (hours !== undefined && hours <= 0) {
      return fail(c, 400, 'hours must be > 0')
    }
    const days = parseIntegerParam(query.days, 'days', 1)
    const channel = query.channel?.trim() || undefined
    const namespace = query.namespace?.trim() || undefined
    const nowIso = query.nowIso?.trim() ? parseTimestamp(query.nowIso.trim(), 'nowIso') : undefined
    const formatRaw = query.format?.trim().toLowerCase() || 'json'
    if (formatRaw !== 'json' && formatRaw !== 'markdown') {
      return fail(c, 400, 'format must be "json" or "markdown"')
    }

    const report = evaluateAccuracy({
      knowledge,
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      ...(hours !== undefined ? { hours } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(channel ? { channel } : {}),
      ...(namespace ? { namespace } : {}),
      ...(nowIso ? { nowIso } : {}),
    })

    if (formatRaw === 'markdown') {
      return c.text(renderAccuracyEvalMarkdown(report), 200, {
        'content-type': 'text/markdown; charset=utf-8',
      })
    }
    return c.json({ ok: true, data: report })
  }))

  // ── M4-B read-only RSS 2.0 & JSON Feed 1.1 outbound feeds ────────────────────────
  mountFeedRoutes(app, { knowledge })
}

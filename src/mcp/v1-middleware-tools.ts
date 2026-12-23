/**
 * Stream M4-A — Clean 12-tool Middleware-Only MCP surface (`/api/mcp/v1` and
 * `/api/mcp?profile=middleware`).
 *
 * Design principles:
 * - Strictly 12 tools: 6 pure read-only (`readOnlyHint: true, destructiveHint: false`)
 *   and 6 explicit write/mutation (`readOnlyHint: false`).
 * - Strictly single `snake_case` parameter naming (zero duplicated camelCase aliases).
 * - Zero legacy personal-app bloat (no netdisk, shopping, voiceprint, or cdp_* tools).
 * - Zero `process.env` reads (keeps `no-process-env.guard.test.ts` green).
 */
import { z } from 'zod'
import type { ContentBlock } from '@modelcontextprotocol/sdk/types.js'
import type { ToolAnnotations } from './tool-catalog.ts'
import type {
  Belief,
  BeliefInsertInput,
  JsonSchema,
  KnowledgeMiddlewareStore,
  KnowledgeSchema,
  QueryGraphOptions,
  QueryRecordsOptions,
  ReinforceOptions,
  StoredRecord,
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
  type MetabolismReport,
  type RecordFeedbackResult,
  type SandboxCandidate,
  type SandboxStage,
  type SourceHealth,
  type SourceStatus,
} from '../intelligence/index.ts'
import {
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_EVENT_TYPES,
  normalizeWebhookFilter,
  type WebhookDeliveryRecord,
  type WebhookDeliveryStatus,
  type WebhookEventType,
  type WebhookFilter,
  type WebhookSubscriptionView,
} from '../webhooks/index.ts'
import { ArticleCache } from '../content/extract.ts'
import { ARTICLE_DECLINE_HINT } from '../content/article/article-fetch-dep.ts'
import { createDefaultUrlReaderLadder } from '../content/default-url-ladder.ts'
import type { BrowserFallbackFn, UrlReaderLadder } from '../content/url-ladder.ts'
import type { UrlReaderPlugin } from '../content/url-plugin.ts'
import type { UrlPluginHealthRecord } from '../content/url-plugin-health.ts'
import {
  assertCallerUrlAllowed,
  unwrapCallerUrlBlocked,
  withCallerFetchGuard,
} from '../net/caller-fetch-guard.ts'

export type ReadUrlFn = (
  url: string,
) => Promise<{ text?: string; title?: string; published?: string; hint?: string } | null>

export interface MiddlewareMcpDeps {
  knowledge?: KnowledgeMiddlewareStore
  readUrl?: ReadUrlFn
  urlLadder?: UrlReaderLadder
  urlPlugins?: UrlReaderPlugin[]
  browserFallback?: BrowserFallbackFn | UrlReaderPlugin | null
}

export interface MiddlewareToolResult {
  content: ContentBlock[]
  isError?: boolean
}

export interface MiddlewareToolSpec {
  name: MiddlewareMcpToolName
  description: string
  schema: z.ZodRawShape
  annotations: ToolAnnotations
  invoke(args: Record<string, unknown>): Promise<MiddlewareToolResult>
}

export const MIDDLEWARE_READ_ONLY_TOOL_NAMES = [
  'stream_read_url',
  'stream_list_schemas',
  'stream_query_records',
  'stream_query_graph',
  'stream_source_health',
  'stream_list_webhooks',
] as const

export const MIDDLEWARE_WRITE_TOOL_NAMES = [
  'stream_import_sources',
  'stream_register_schema',
  'stream_write_records',
  'stream_mutate_graph',
  'stream_manage_webhook',
  'stream_record_feedback',
] as const

export const MIDDLEWARE_MCP_TOOL_NAMES = [
  ...MIDDLEWARE_READ_ONLY_TOOL_NAMES,
  ...MIDDLEWARE_WRITE_TOOL_NAMES,
] as const

export type MiddlewareMcpToolName = (typeof MIDDLEWARE_MCP_TOOL_NAMES)[number]

const RO_V1: ToolAnnotations = Object.freeze({ readOnlyHint: true, destructiveHint: false })
const WRITE_V1: ToolAnnotations = Object.freeze({ readOnlyHint: false, destructiveHint: false })
const DESTRUCTIVE_V1: ToolAnnotations = Object.freeze({ readOnlyHint: false, destructiveHint: true })

const DEFAULT_READ_URL_MAX_CHARS = 12_000

const jsonResult = (data: unknown): MiddlewareToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
})

const textResult = (text: string): MiddlewareToolResult => ({
  content: [{ type: 'text', text }],
})

function requireKnowledge(deps: MiddlewareMcpDeps): KnowledgeMiddlewareStore {
  if (!deps.knowledge) {
    throw new Error('Knowledge middleware store is not configured on this Stream instance')
  }
  return deps.knowledge
}

function assertIsoTimestamp(value: string, field: string): string {
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`${field} must be a valid ISO-8601 timestamp`)
  }
  return value
}

// ── Clean snake_case response projections ─────────────────────────────────────

function formatSchema(s: KnowledgeSchema) {
  return {
    schema_id: s.schemaId,
    name: s.name,
    description: s.description,
    version: s.version,
    primary_key: s.primaryKey,
    dedup_key: s.dedupKey,
    update_policy: s.updatePolicy,
    json_schema: s.jsonSchema,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
  }
}

function formatRecord(r: StoredRecord) {
  return {
    row_id: r.rowId,
    schema_id: r.schemaId,
    record_key: r.recordKey,
    version: r.version,
    is_latest: r.isLatest,
    data: r.data,
    data_hash: r.dataHash,
    source_id: r.sourceId,
    signal_id: r.signalId,
    observed_at: r.observedAt,
    updated_at: r.updatedAt,
    deleted_at: r.deletedAt,
  }
}

function formatBelief(b: Belief) {
  return {
    id: b.id,
    namespace: b.namespace,
    entity_id: b.entityId,
    entity_name: b.entityName,
    relation: b.relation,
    claim_text: b.claimText,
    tier: b.tier,
    half_life_days: b.halfLifeDays,
    base_weight: b.baseWeight,
    confidence: b.confidence,
    reuse_count: b.reuseCount,
    lifecycle: b.lifecycle,
    valid_from: b.validFrom,
    valid_to: b.validTo,
    session_date: b.sessionDate,
    event_date: b.eventDate,
    recorded_at: b.recordedAt,
    last_verified_at: b.lastVerifiedAt,
    superseded_by: b.supersededBy,
    source_signal_ids: b.sourceSignalIds,
    camp_tag: b.campTag,
    metadata: b.metadata,
  }
}

function formatSourceHealth(h: SourceHealth) {
  return {
    source_id: h.sourceId,
    alpha: h.alpha,
    beta: h.beta,
    mean: h.mean,
    total_feedback: h.totalFeedback,
    base_poll_minutes: h.basePollMinutes,
    current_poll_minutes: h.currentPollMinutes,
    status: h.status,
    updated_at: h.updatedAt,
  }
}

function formatFeedbackResult(r: RecordFeedbackResult) {
  return {
    feedback_id: r.feedbackId,
    source_id: r.sourceId,
    signal_id: r.signalId,
    action: r.action,
    weight: r.weight,
    delta_target: r.deltaTarget,
    alpha: r.alpha,
    beta: r.beta,
    mean: r.mean,
    total_feedback: r.totalFeedback,
    base_poll_minutes: r.basePollMinutes,
    current_poll_minutes: r.currentPollMinutes,
    status: r.status,
    updated_at: r.updatedAt,
  }
}

function formatMetabolism(m: MetabolismReport) {
  return {
    generated_at: m.generatedAt,
    total_sources: m.totalSources,
    active: m.active,
    top_performers: m.topPerformers.map(formatSourceHealth),
    throttled: m.throttled.map(formatSourceHealth),
    quarantined: m.quarantined.map(formatSourceHealth),
    prune_candidates: m.pruneCandidates,
  }
}

function formatUrlPluginHealth(p: UrlPluginHealthRecord) {
  return {
    plugin_id: p.pluginId,
    tier: p.tier,
    state: p.state,
    consecutive_failures: p.consecutiveFailures,
    open_count: p.openCount,
    total_successes: p.totalSuccesses,
    total_failures: p.totalFailures,
    first_failure_at: p.firstFailureAt,
    last_failure_at: p.lastFailureAt,
    last_success_at: p.lastSuccessAt,
    cooldown_until: p.cooldownUntil,
    parked_at: p.parkedAt,
    park_reason: p.parkReason,
    last_error: p.lastError,
    canary_url: p.canaryUrl,
    updated_at: p.updatedAt,
  }
}

function formatSandboxCandidate(c: SandboxCandidate) {
  return {
    candidate_id: c.candidateId,
    url: c.url,
    discovered_from: c.discoveredFrom,
    stage: c.stage,
    started_at: c.startedAt,
    observation_days: c.observationDays,
    signals_seen: c.signalsSeen,
    positive_feedback: c.positiveFeedback,
    negative_feedback: c.negativeFeedback,
    decision_reason: c.decisionReason,
    updated_at: c.updatedAt,
  }
}

function formatWebhookFilter(f: WebhookFilter) {
  return {
    ...(f.schemaId !== undefined ? { schema_id: f.schemaId } : {}),
    ...(f.sourceIds !== undefined ? { source_ids: f.sourceIds } : {}),
    ...(f.namespace !== undefined ? { namespace: f.namespace } : {}),
    ...(f.campTags !== undefined ? { camp_tags: f.campTags } : {}),
    ...(f.eventTypes !== undefined ? { event_types: f.eventTypes } : {}),
    ...(f.minBridgingMultiplier !== undefined ? { min_bridging_multiplier: f.minBridgingMultiplier } : {}),
    ...(f.blindspotOnly !== undefined ? { blindspot_only: f.blindspotOnly } : {}),
  }
}

function formatSubscription(s: WebhookSubscriptionView) {
  return {
    subscription_id: s.id,
    name: s.name,
    webhook_url: s.webhookUrl,
    signing_secret: s.signingSecret,
    enabled: s.enabled,
    filter: formatWebhookFilter(s.filter),
    created_at: s.createdAt,
    updated_at: s.updatedAt,
  }
}

function formatDelivery(d: WebhookDeliveryRecord) {
  return {
    delivery_id: d.deliveryId,
    subscription_id: d.subscriptionId,
    event_type: d.eventType,
    status: d.status,
    attempts: d.attempts,
    http_status: d.httpStatus,
    last_error: d.lastError,
    created_at: d.createdAt,
    delivered_at: d.deliveredAt,
    payload: d.payload,
  }
}

// ── Filter schema (strictly snake_case) ───────────────────────────────────────

const webhookFilterSchema = z.object({
  schema_id: z.string().min(1).optional(),
  source_ids: z.array(z.string().min(1)).optional(),
  namespace: z.string().min(1).optional(),
  camp_tags: z.array(z.string().min(1)).optional(),
  event_types: z.array(z.enum(WEBHOOK_EVENT_TYPES)).optional(),
  min_bridging_multiplier: z.number().finite().optional(),
  blindspot_only: z.boolean().optional(),
})

type SnakeWebhookFilter = z.infer<typeof webhookFilterSchema>

function toWebhookFilter(input: SnakeWebhookFilter | undefined): WebhookFilter | undefined {
  if (input === undefined) return undefined
  return normalizeWebhookFilter({
    ...(input.schema_id !== undefined ? { schemaId: input.schema_id } : {}),
    ...(input.source_ids !== undefined ? { sourceIds: input.source_ids } : {}),
    ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    ...(input.camp_tags !== undefined ? { campTags: input.camp_tags } : {}),
    ...(input.event_types !== undefined ? { eventTypes: input.event_types as WebhookEventType[] } : {}),
    ...(input.min_bridging_multiplier !== undefined
      ? { minBridgingMultiplier: input.min_bridging_multiplier }
      : {}),
    ...(input.blindspot_only !== undefined ? { blindspotOnly: input.blindspot_only } : {}),
  })
}

/**
 * Build the 12 clean Middleware-Only MCP tool specifications (6 read-only, 6 write).
 */
export function buildMiddlewareToolSpecs(deps: MiddlewareMcpDeps): MiddlewareToolSpec[] {
  let fallbackArticleCache: ArticleCache | undefined
  const getFallbackCache = (): ArticleCache => {
    if (!fallbackArticleCache) fallbackArticleCache = new ArticleCache()
    return fallbackArticleCache
  }
  let defaultLadder: UrlReaderLadder | undefined
  const getLadder = (): UrlReaderLadder => {
    if (deps.urlLadder) return deps.urlLadder
    if (!defaultLadder) {
      defaultLadder = createDefaultUrlReaderLadder({
        ...(deps.knowledge ? { healthStore: deps.knowledge.urlPluginHealth } : {}),
        ...(deps.urlPlugins ? { plugins: deps.urlPlugins } : {}),
        ...(deps.readUrl ? { readFn: deps.readUrl } : { articleCache: getFallbackCache() }),
        ...(deps.browserFallback !== undefined ? { browserFallback: deps.browserFallback } : {}),
      })
    }
    return defaultLadder
  }

  return [
    // ── Read-Only Tools (6) ───────────────────────────────────────────────────
    {
      name: 'stream_read_url',
      annotations: RO_V1,
      description:
        'Cleanly extract article or post text from a URL using Stream\'s tiered anti-rot URL-reader plugin ladder (Tier 0 structured API plugins → Tier 1 local Readability + boilerplate guard → Tier 2 optional browser fallback). ' +
        'Returns { url, title, text, chars, truncated, published_at, ... }, or { url, error, hint } directing to any-use when the page is paywalled, login-gated, JS-rendered, or anti-bot protected.',
      schema: {
        url: z.string().min(1).describe('HTTP(S) URL of the web page to extract'),
        max_chars: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe('Maximum text characters to return (default 12000)'),
      },
      invoke: async (args) => {
        const url = args.url as string
        const maxChars = (args.max_chars as number | undefined) ?? DEFAULT_READ_URL_MAX_CHARS
        return jsonResult(
          await withCallerFetchGuard(async () => {
            try {
              await assertCallerUrlAllowed(url)
              const outcome = await getLadder().read(url)
              const got = outcome.result
              const text = got?.text?.trim() ?? ''
              if (!outcome.ok || !text) {
                const hint = outcome.hint ?? got?.hint ?? ARTICLE_DECLINE_HINT
                return { url, error: hint, hint }
              }
              const title = typeof got?.title === 'string' && got.title.trim() ? got.title.trim() : null
              const truncated = text.length > maxChars
              return {
                url,
                title,
                text: truncated
                  ? `${text.slice(0, maxChars)}\n… (truncated, total ${text.length} chars)`
                  : text,
                chars: text.length,
                truncated,
                published_at: got?.publishedAt ?? null,
                ...(got?.author ? { author: got.author } : {}),
                ...(got?.canonicalUrl ? { canonical_url: got.canonicalUrl } : {}),
                ...(got?.metrics ? { metrics: got.metrics } : {}),
                ...(got?.communityNote ? { community_note: got.communityNote } : {}),
                ...(got?.hasArticle !== undefined ? { has_article: got.hasArticle } : {}),
                ...(outcome.pluginId ? { plugin_id: outcome.pluginId, tier: outcome.tier, cached: outcome.cached } : {}),
              }
            } catch (err) {
              const blocked = unwrapCallerUrlBlocked(err)
              if (blocked) return { url, error: blocked.message }
              throw err
            }
          }),
        )
      },
    },

    {
      name: 'stream_list_schemas',
      annotations: RO_V1,
      description: 'List all registered custom JSON Schemas in the L3 structured record store.',
      schema: {},
      invoke: async () => {
        const knowledge = requireKnowledge(deps)
        const schemas = knowledge.schemas.listSchemas().map(formatSchema)
        return jsonResult({ count: schemas.length, schemas })
      },
    },

    {
      name: 'stream_query_records',
      annotations: RO_V1,
      description:
        'Query structured records from a registered custom JSON Schema. Supports field filters (`where` with exact match or eq/neq/ne/gt/gte/lt/lte/contains/in/nin), sorting (`sort_by`, `sort_dir`), incremental diff (`since` ISO timestamp), pagination (`limit`, `offset`), and version history (`include_history`).',
      schema: {
        schema_id: z.string().min(1).describe('Registered custom schema ID'),
        where: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Filter object (exact values or operator objects: eq, neq, ne, gt, gte, lt, lte, contains, in, nin)'),
        sort_by: z.string().min(1).optional().describe('Field path to sort by (dot notation supported)'),
        sort_dir: z.enum(['asc', 'desc']).optional().describe('Sort direction (default "asc")'),
        since: z
          .string()
          .min(1)
          .optional()
          .describe('ISO-8601 timestamp; return only records updated strictly after this instant'),
        limit: z.number().int().nonnegative().optional().describe('Maximum number of records to return'),
        offset: z.number().int().nonnegative().optional().describe('Number of matching records to skip'),
        include_history: z
          .boolean()
          .optional()
          .describe('Include superseded historical rows for versioned schemas (default false)'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const schemaId = args.schema_id as string
        const opts: QueryRecordsOptions = {}
        if (args.where !== undefined) opts.where = args.where as Record<string, unknown>
        if (args.sort_by !== undefined) opts.sortBy = args.sort_by as string
        if (args.sort_dir !== undefined) opts.sortDir = args.sort_dir as 'asc' | 'desc'
        if (args.since !== undefined) opts.since = assertIsoTimestamp(args.since as string, 'since')
        if (args.limit !== undefined) opts.limit = args.limit as number
        if (args.offset !== undefined) opts.offset = args.offset as number
        if (args.include_history !== undefined) opts.includeHistory = args.include_history as boolean
        const records = knowledge.schemas.queryRecords(schemaId, opts).map(formatRecord)
        return jsonResult({ schema_id: schemaId, count: records.length, records })
      },
    },

    {
      name: 'stream_query_graph',
      annotations: RO_V1,
      description:
        'Query the Graphiti-style bi-temporal belief graph. Supports namespace, entity_id, entity_query, camp_tag, natural-language `query` (auto-routes historical/comparison questions to include superseded timelines), `include_history`, event-time travel (`as_of_valid_at`), ingestion-time travel (`as_of_recorded_at`), activation threshold (`min_activation`), and `format:"json" | "markdown"` (clean ID-free prompt context).',
      schema: {
        namespace: z.string().min(1).optional().describe('Belief namespace filter'),
        entity_id: z.string().min(1).optional().describe('Exact entity ID filter'),
        entity_query: z.string().min(1).optional().describe('Case-insensitive substring match against entity_name'),
        camp_tag: z.string().min(1).optional().describe('Editorial / camp tag filter'),
        query: z
          .string()
          .min(1)
          .optional()
          .describe('Optional natural-language question for automatic historical-intent routing'),
        include_history: z
          .boolean()
          .optional()
          .describe('Explicitly include (true) or suppress (false) historical/superseded timeline routing'),
        as_of_valid_at: z
          .string()
          .min(1)
          .optional()
          .describe('Event-time travel ISO-8601 timestamp: what was valid at this instant?'),
        as_of_recorded_at: z
          .string()
          .min(1)
          .optional()
          .describe('Ingestion-time travel ISO-8601 timestamp: what was recorded by this instant?'),
        include_superseded: z.boolean().optional().describe('Include superseded beliefs (default false)'),
        include_archived: z.boolean().optional().describe('Include decayed archived beliefs (default false)'),
        include_retracted: z.boolean().optional().describe('Include retracted beliefs (default false)'),
        min_activation: z.number().finite().optional().describe('Minimum activation score threshold'),
        limit: z.number().int().nonnegative().optional().describe('Maximum beliefs to return'),
        format: z
          .enum(['json', 'markdown'])
          .optional()
          .describe('Response format: "json" (default, includes beliefs + markdown) or "markdown" (clean ID-free bullets)'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const opts: QueryGraphOptions = {}
        if (args.namespace !== undefined) opts.namespace = args.namespace as string
        if (args.entity_id !== undefined) opts.entityId = args.entity_id as string
        if (args.entity_query !== undefined) opts.entityQuery = args.entity_query as string
        if (args.camp_tag !== undefined) opts.campTag = args.camp_tag as string
        if (args.query !== undefined) opts.query = args.query as string
        if (args.include_history !== undefined) opts.includeHistory = args.include_history as boolean
        if (args.as_of_valid_at !== undefined) {
          opts.asOfValidAt = assertIsoTimestamp(args.as_of_valid_at as string, 'as_of_valid_at')
        }
        if (args.as_of_recorded_at !== undefined) {
          opts.asOfRecordedAt = assertIsoTimestamp(args.as_of_recorded_at as string, 'as_of_recorded_at')
        }
        if (args.include_superseded !== undefined) opts.includeSuperseded = args.include_superseded as boolean
        if (args.include_archived !== undefined) opts.includeArchived = args.include_archived as boolean
        if (args.include_retracted !== undefined) opts.includeRetracted = args.include_retracted as boolean
        if (args.min_activation !== undefined) opts.minActivation = args.min_activation as number
        if (args.limit !== undefined) opts.limit = args.limit as number

        const { beliefs, metadata } = knowledge.beliefs.queryGraphWithMetadata(opts)
        const markdown = knowledge.beliefs.renderForInjection(beliefs, {
          historyMode: metadata.historyRoutingApplied,
        })
        if (args.format === 'markdown') {
          return textResult(markdown)
        }
        return jsonResult({
          count: beliefs.length,
          history_routing_applied: metadata.historyRoutingApplied,
          matched_triggers: metadata.matchedTriggers,
          beliefs: beliefs.map(formatBelief),
          markdown,
        })
      },
    },

    {
      name: 'stream_source_health',
      annotations: RO_V1,
      description:
        'Read L5 Bayesian Beta(α, β) source reputation, adaptive polling cadence, metabolism report (top performers, throttled, quarantined, prune candidates), and 7–14 day sandbox status.',
      schema: {
        source_id: z.string().min(1).optional().describe('Inspect a single source ID; omit to list all tracked sources'),
        status: z
          .enum(['active', 'throttled', 'quarantined'])
          .optional()
          .describe('Filter sources by health status'),
        sandbox_stage: z
          .enum(SANDBOX_STAGES)
          .optional()
          .describe('Filter 7–14d sandbox candidates by lifecycle stage'),
        top_n: z.number().int().positive().optional().describe('Maximum top performers in the metabolism report'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const { reputation, sandbox } = knowledge.intelligence
        const sourceId = args.source_id as string | undefined
        const status = args.status as SourceStatus | undefined
        const sandboxStage = args.sandbox_stage as SandboxStage | undefined
        const topN = args.top_n as number | undefined

        const rawSources = sourceId
          ? (() => {
              const health = reputation.getSourceHealth(sourceId)
              return health && (!status || health.status === status) ? [health] : []
            })()
          : reputation.listSourceHealth(status ? { status } : {})
        const sources = rawSources.map(formatSourceHealth)
        const metabolism = formatMetabolism(
          reputation.generateMetabolismReport(topN !== undefined ? { topN } : {}),
        )
        const sandboxCandidates = sandbox
          .listCandidates(sandboxStage ? { stage: sandboxStage } : {})
          .map(formatSandboxCandidate)
        const urlPlugins = knowledge.urlPluginHealth.listHealth().map(formatUrlPluginHealth)

        return jsonResult({
          sources,
          ...(sourceId ? { source: sources[0] ?? null } : {}),
          metabolism,
          sandbox: sandboxCandidates,
          url_plugins: urlPlugins,
        })
      },
    },

    {
      name: 'stream_list_webhooks',
      annotations: RO_V1,
      description:
        'List signed one-way webhook subscriptions (signing secrets always masked) and optionally inspect recent webhook delivery audit records.',
      schema: {
        subscription_id: z
          .string()
          .min(1)
          .optional()
          .describe('Filter to a single subscription ID (and its deliveries when include_deliveries is true)'),
        include_deliveries: z
          .boolean()
          .optional()
          .describe('Include recent webhook delivery audit rows (default false)'),
        status: z
          .enum(WEBHOOK_DELIVERY_STATUSES)
          .optional()
          .describe('Filter delivery rows by status when include_deliveries is true'),
        limit: z.number().int().positive().optional().describe('Maximum delivery audit rows to return (default 50)'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const { store, dispatcher } = knowledge.webhooks
        const subscriptionId = args.subscription_id as string | undefined
        const includeDeliveries = args.include_deliveries === true
        const status = args.status as WebhookDeliveryStatus | undefined
        const limit = args.limit as number | undefined

        const single = subscriptionId ? store.getSubscription(subscriptionId) : null
        const subscriptions = subscriptionId
          ? single
            ? [formatSubscription(single)]
            : []
          : store.listSubscriptions().map(formatSubscription)

        const out: Record<string, unknown> = {
          count: subscriptions.length,
          subscriptions,
          ...(subscriptionId ? { subscription: subscriptions[0] ?? null } : {}),
        }

        if (includeDeliveries) {
          const deliveryOpts = {
            ...(status ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }
          const rows = subscriptionId
            ? dispatcher.listDeliveries(subscriptionId, deliveryOpts)
            : dispatcher.listDeliveries(deliveryOpts)
          out.deliveries = rows.map(formatDelivery)
        }

        return jsonResult(out)
      },
    },

    // ── Write / Mutation Tools (6) ────────────────────────────────────────────
    {
      name: 'stream_import_sources',
      annotations: WRITE_V1,
      description:
        'Import an L1 source catalog into standard Stream source specs: Horizon config.json (`format:"horizon"`), OPML 1.0/2.0 XML (`format:"opml"`), Substack publication URL/slug/domain (`format:"substack"`), or the public OSINT preset catalog (`format:"osint"`).',
      schema: {
        format: z.enum(['horizon', 'opml', 'substack', 'osint']).describe('Source catalog format'),
        content: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .optional()
          .describe('OPML XML string, Horizon config string/object, or Substack URL/slug/domain (omit for osint)'),
        categories: z.array(z.string().min(1)).optional().describe('Optional category filter for format:"osint"'),
        substack_options: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Optional Substack importer options'),
      },
      invoke: async (args) => {
        const result = importSources({
          format: args.format as ImportFormat,
          ...(args.content !== undefined ? { content: args.content as string | Record<string, unknown> } : {}),
          ...(args.categories !== undefined ? { categories: args.categories as string[] } : {}),
          ...(args.substack_options !== undefined
            ? { substackOptions: args.substack_options as ImportSubstackFeedOptions }
            : {}),
        })
        return jsonResult({
          format: result.format,
          count: result.sources.length,
          sources: result.sources,
          warnings: result.warnings,
          skipped: result.skipped,
        })
      },
    },

    {
      name: 'stream_register_schema',
      annotations: WRITE_V1,
      description:
        'Register or update a custom JSON Schema in the L3 structured record store. Re-registering an identical definition is idempotent; changing the definition increments `version`.',
      schema: {
        schema_id: z.string().min(1).describe('Stable unique schema ID (e.g. "vulbox_project")'),
        name: z.string().min(1).describe('Human-readable schema name'),
        description: z.string().optional().describe('Optional schema description'),
        primary_key: z.string().min(1).describe('Record field path used as primary key'),
        dedup_key: z.string().nullable().optional().describe('Optional field path used for append deduplication'),
        update_policy: z
          .enum(['upsert', 'append', 'versioned'])
          .describe('How incoming records update existing rows'),
        json_schema: z
          .record(z.string(), z.unknown())
          .describe('JSON Schema object used to validate every written record'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const schema = knowledge.schemas.registerSchema({
          schemaId: args.schema_id as string,
          name: args.name as string,
          ...(args.description !== undefined ? { description: args.description as string } : {}),
          primaryKey: args.primary_key as string,
          ...(args.dedup_key !== undefined ? { dedupKey: args.dedup_key as string | null } : {}),
          updatePolicy: args.update_policy as 'upsert' | 'append' | 'versioned',
          jsonSchema: args.json_schema as JsonSchema,
        })
        return jsonResult(formatSchema(schema))
      },
    },

    {
      name: 'stream_write_records',
      annotations: WRITE_V1,
      description:
        'Validate and write, upsert, or version structured records into a registered custom JSON Schema. Set `dispatch_webhooks: true` to push matching `records.changed` signed webhooks when rows are inserted or updated.',
      schema: {
        schema_id: z.string().min(1).describe('Target registered custom schema ID'),
        records: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .describe('Non-empty array of JSON objects matching the schema'),
        source_id: z.string().min(1).optional().describe('Optional originating source ID'),
        signal_id: z.string().min(1).optional().describe('Optional originating signal ID'),
        observed_at: z.string().min(1).optional().describe('Optional ISO-8601 observation timestamp'),
        dispatch_webhooks: z
          .boolean()
          .optional()
          .describe('Dispatch matching signed `records.changed` webhooks when rows change (default false)'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const schemaId = args.schema_id as string
        const records = args.records as Array<Record<string, unknown>>
        const sourceId = args.source_id as string | undefined
        const signalId = args.signal_id as string | undefined
        const observedAt =
          args.observed_at !== undefined
            ? assertIsoTimestamp(args.observed_at as string, 'observed_at')
            : undefined
        const dispatchWebhooks = args.dispatch_webhooks === true

        const result = knowledge.schemas.writeRecords(schemaId, records, {
          ...(sourceId ? { sourceId } : {}),
          ...(signalId ? { signalId } : {}),
          ...(observedAt ? { observedAt } : {}),
        })

        let webhookDeliveries: Array<ReturnType<typeof formatDelivery>> | undefined
        let webhookMatched: number | undefined
        if (dispatchWebhooks && result.inserted + result.updated > 0) {
          const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
            eventType: 'records.changed',
            items: result.rows as unknown as Array<Record<string, unknown>>,
            schemaId,
            ...(sourceId ? { sourceId } : {}),
          })
          webhookMatched = dispatched.matched
          webhookDeliveries = dispatched.deliveries.map(formatDelivery)
        }

        return jsonResult({
          schema_id: schemaId,
          inserted: result.inserted,
          updated: result.updated,
          unchanged: result.unchanged,
          skipped: result.skipped,
          versioned: result.versioned,
          rows: result.rows.map(formatRecord),
          ...(webhookDeliveries !== undefined
            ? { webhook_matched: webhookMatched, webhook_deliveries: webhookDeliveries }
            : {}),
        })
      },
    },

    {
      name: 'stream_mutate_graph',
      annotations: WRITE_V1,
      description:
        'Mutate the bi-temporal Graphiti-style belief graph: `action:"insert"` adds a belief; `action:"supersede"` atomically invalidates `old_id` and inserts a replacement in a single transaction; `action:"reinforce"` verifies an existing belief (`id`) and optionally boosts confidence.',
      schema: {
        action: z.enum(['insert', 'supersede', 'reinforce']).describe('Graph mutation action'),
        id: z.string().min(1).optional().describe('Belief ID (required for reinforce; optional custom ID for insert)'),
        old_id: z.string().min(1).optional().describe('Existing belief ID to invalidate (required for supersede)'),
        namespace: z.string().min(1).optional().describe('Belief namespace (default "default")'),
        entity_id: z
          .string()
          .min(1)
          .optional()
          .describe('Stable entity identifier (required for insert; inherited on supersede)'),
        entity_name: z
          .string()
          .min(1)
          .optional()
          .describe('Human-readable entity name (required for insert; inherited on supersede)'),
        relation: z.string().min(1).optional().describe('Predicate/relation label (default "claim")'),
        claim_text: z.string().min(1).optional().describe('Claim text (required for insert and supersede)'),
        tier: z.enum(['ephemeral', 'tactical', 'structural']).optional().describe('Decay half-life tier'),
        half_life_days: z.number().positive().optional().describe('Custom decay half-life in days'),
        base_weight: z.number().finite().optional().describe('Base activation weight'),
        confidence: z.number().min(0).max(1).optional().describe('Belief confidence in [0, 1]'),
        valid_from: z.string().min(1).optional().describe('Event-time start ISO-8601 timestamp'),
        valid_to: z.string().min(1).nullable().optional().describe('Event-time end ISO-8601 timestamp'),
        session_date: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe('Session/discussion ISO-8601 date when the belief was noted'),
        event_date: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe('Actual event ISO-8601 date when the event occurred (distinct from session_date)'),
        recorded_at: z.string().min(1).optional().describe('Ingestion-time ISO-8601 timestamp'),
        valid_at: z
          .string()
          .min(1)
          .optional()
          .describe('Effective event-time ISO-8601 timestamp for supersede (defaults to now)'),
        verified_at: z.string().min(1).optional().describe('Verification ISO-8601 timestamp for reinforce'),
        signal_id: z.string().min(1).optional().describe('Corroborating signal ID for reinforce'),
        source_signal_ids: z.array(z.string().min(1)).optional().describe('Supporting source signal IDs'),
        boost_confidence: z
          .union([z.number().finite(), z.boolean()])
          .optional()
          .describe('Confidence delta (or true for +0.05) on reinforce'),
        camp_tag: z.string().nullable().optional().describe('Editorial / camp tag'),
        metadata: z.record(z.string(), z.unknown()).optional().describe('Arbitrary JSON metadata'),
        dispatch_webhooks: z
          .boolean()
          .optional()
          .describe('Dispatch matching signed `beliefs.updated` webhooks on insert/supersede (default false)'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const action = args.action as 'insert' | 'supersede' | 'reinforce'
        const dispatchWebhooks = args.dispatch_webhooks === true

        const buildFields = (): Partial<BeliefInsertInput> => {
          const fields: Partial<BeliefInsertInput> = {}
          if (args.id !== undefined && action === 'insert') fields.id = args.id as string
          if (args.namespace !== undefined) fields.namespace = args.namespace as string
          if (args.entity_id !== undefined) fields.entityId = args.entity_id as string
          if (args.entity_name !== undefined) fields.entityName = args.entity_name as string
          if (args.relation !== undefined) fields.relation = args.relation as string
          if (args.claim_text !== undefined) fields.claimText = args.claim_text as string
          if (args.tier !== undefined) fields.tier = args.tier as NonNullable<BeliefInsertInput['tier']>
          if (args.half_life_days !== undefined) fields.halfLifeDays = args.half_life_days as number
          if (args.base_weight !== undefined) fields.baseWeight = args.base_weight as number
          if (args.confidence !== undefined) fields.confidence = args.confidence as number
          if (args.valid_from !== undefined) {
            fields.validFrom = assertIsoTimestamp(args.valid_from as string, 'valid_from')
          }
          if (args.valid_to !== undefined) {
            fields.validTo =
              args.valid_to === null ? null : assertIsoTimestamp(args.valid_to as string, 'valid_to')
          }
          if (args.session_date !== undefined) {
            fields.sessionDate =
              args.session_date === null
                ? null
                : assertIsoTimestamp(args.session_date as string, 'session_date')
          }
          if (args.event_date !== undefined) {
            fields.eventDate =
              args.event_date === null
                ? null
                : assertIsoTimestamp(args.event_date as string, 'event_date')
          }
          if (args.recorded_at !== undefined) {
            fields.recordedAt = assertIsoTimestamp(args.recorded_at as string, 'recorded_at')
          }
          if (args.source_signal_ids !== undefined) {
            fields.sourceSignalIds = args.source_signal_ids as string[]
          }
          if (args.camp_tag !== undefined) fields.campTag = args.camp_tag as string | null
          if (args.metadata !== undefined) fields.metadata = args.metadata as Record<string, unknown>
          return fields
        }

        if (action === 'insert') {
          const fields = buildFields()
          if (!fields.entityId || !fields.entityName || !fields.claimText) {
            throw new Error('entity_id, entity_name, and claim_text are required for action:"insert"')
          }
          const belief = knowledge.beliefs.insert(fields as BeliefInsertInput)
          const markdown = knowledge.beliefs.renderForInjection([belief])
          let webhookDeliveries: Array<ReturnType<typeof formatDelivery>> | undefined
          if (dispatchWebhooks) {
            const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
              eventType: 'beliefs.updated',
              items: [belief] as unknown as Array<Record<string, unknown>>,
              namespace: belief.namespace,
              ...(belief.campTag ? { campTag: belief.campTag } : {}),
            })
            webhookDeliveries = dispatched.deliveries.map(formatDelivery)
          }
          return jsonResult({
            action: 'insert',
            belief: formatBelief(belief),
            markdown,
            ...(webhookDeliveries !== undefined ? { webhook_deliveries: webhookDeliveries } : {}),
          })
        }

        if (action === 'supersede') {
          const oldId = args.old_id as string | undefined
          if (!oldId) throw new Error('old_id is required for action:"supersede"')
          const fields = buildFields()
          if (!fields.claimText) {
            throw new Error('claim_text is required for action:"supersede"')
          }
          const validAt =
            args.valid_at !== undefined
              ? assertIsoTimestamp(args.valid_at as string, 'valid_at')
              : new Date().toISOString()
          if (!knowledge.beliefs.get(oldId)) {
            throw new Error(`Belief not found: ${oldId}`)
          }
          const res = knowledge.beliefs.applySupersede({
            oldId,
            next: fields as SupersedeReplacementInput,
            validAt,
          })
          const markdown = knowledge.beliefs.renderForInjection([res.old, res.next])
          let webhookDeliveries: Array<ReturnType<typeof formatDelivery>> | undefined
          if (dispatchWebhooks) {
            const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
              eventType: 'beliefs.updated',
              items: [res.next] as unknown as Array<Record<string, unknown>>,
              namespace: res.next.namespace,
              ...(res.next.campTag ? { campTag: res.next.campTag } : {}),
            })
            webhookDeliveries = dispatched.deliveries.map(formatDelivery)
          }
          return jsonResult({
            action: 'supersede',
            old: formatBelief(res.old),
            next: formatBelief(res.next),
            markdown,
            ...(webhookDeliveries !== undefined ? { webhook_deliveries: webhookDeliveries } : {}),
          })
        }

        // reinforce
        const id = args.id as string | undefined
        if (!id) throw new Error('id is required for action:"reinforce"')
        const opts: ReinforceOptions = {}
        if (args.verified_at !== undefined) {
          opts.verifiedAt = assertIsoTimestamp(args.verified_at as string, 'verified_at')
        }
        if (args.signal_id !== undefined) opts.signalId = args.signal_id as string
        if (args.boost_confidence !== undefined) {
          opts.boostConfidence = args.boost_confidence as number | boolean
        }
        const belief = knowledge.beliefs.reinforce(id, opts)
        if (!belief) throw new Error(`Belief not found: ${id}`)
        const markdown = knowledge.beliefs.renderForInjection([belief])
        return jsonResult({
          action: 'reinforce',
          belief: formatBelief(belief),
          markdown,
        })
      },
    },

    {
      name: 'stream_manage_webhook',
      annotations: DESTRUCTIVE_V1,
      description:
        'Create, update, or delete a signed one-way webhook subscription (`stream.webhook.delivery.v1`, HMAC-SHA256). `action:"create"` returns the one-time raw `signing_secret` — store it immediately; later reads are masked.',
      schema: {
        action: z.enum(['create', 'update', 'delete']).describe('Webhook subscription mutation'),
        subscription_id: z
          .string()
          .min(1)
          .optional()
          .describe('Subscription ID (required for update and delete)'),
        name: z.string().min(1).optional().describe('Subscription name (required for create)'),
        webhook_url: z.string().min(1).optional().describe('Target HTTP(S) webhook URL (required for create)'),
        signing_secret: z
          .string()
          .min(1)
          .optional()
          .describe('Optional custom signing secret; generated automatically when omitted on create'),
        enabled: z.boolean().optional().describe('Whether deliveries are enabled (default true on create)'),
        filter: webhookFilterSchema.optional().describe('Optional delivery filter criteria'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const { store } = knowledge.webhooks
        const action = args.action as 'create' | 'update' | 'delete'
        const filter = toWebhookFilter(args.filter as SnakeWebhookFilter | undefined)

        if (action === 'create') {
          const name = args.name as string | undefined
          const webhookUrl = args.webhook_url as string | undefined
          if (!name) throw new Error('name is required for action:"create"')
          if (!webhookUrl) throw new Error('webhook_url is required for action:"create"')
          const created = store.createSubscription({
            name,
            webhookUrl,
            ...(args.signing_secret !== undefined ? { signingSecret: args.signing_secret as string } : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled as boolean } : {}),
            ...(filter ? { filter } : {}),
          })
          const masked = store.getSubscription(created.id) ?? {
            ...created,
            signingSecret: 'whsec_****',
          }
          const formattedMasked = formatSubscription(masked)
          return jsonResult({
            action: 'create',
            ...formattedMasked,
            signing_secret: created.signingSecret,
            subscription: formattedMasked,
          })
        }

        const subscriptionId = args.subscription_id as string | undefined
        if (!subscriptionId) {
          throw new Error(`subscription_id is required for action:"${action}"`)
        }

        if (action === 'update') {
          const updated = store.updateSubscription(subscriptionId, {
            ...(args.name !== undefined ? { name: args.name as string } : {}),
            ...(args.webhook_url !== undefined ? { webhookUrl: args.webhook_url as string } : {}),
            ...(args.signing_secret !== undefined ? { signingSecret: args.signing_secret as string } : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled as boolean } : {}),
            ...(filter ? { filter } : {}),
          })
          if (!updated) throw new Error(`Subscription not found: ${subscriptionId}`)
          return jsonResult({
            action: 'update',
            subscription: formatSubscription(updated),
          })
        }

        // delete
        if (!store.deleteSubscription(subscriptionId)) {
          throw new Error(`Subscription not found: ${subscriptionId}`)
        }
        return jsonResult({
          action: 'delete',
          subscription_id: subscriptionId,
          deleted: true,
        })
      },
    },

    {
      name: 'stream_record_feedback',
      annotations: WRITE_V1,
      description:
        'Record strictly anonymized L5 quality feedback for a source into the Bayesian Beta(α, β) reputation store (`engage | save | cite | quick_skip | false_positive`). Never persists user/account/device PII.',
      schema: {
        source_id: z.string().min(1).describe('Source identifier receiving feedback'),
        signal_id: z.string().min(1).optional().describe('Optional signal identifier'),
        action: z
          .enum(FEEDBACK_ACTIONS)
          .describe('Anonymized feedback action: engage | save | cite | quick_skip | false_positive'),
        recorded_at: z.string().min(1).optional().describe('Optional ISO-8601 feedback timestamp'),
      },
      invoke: async (args) => {
        const knowledge = requireKnowledge(deps)
        const recordedAt =
          args.recorded_at !== undefined
            ? assertIsoTimestamp(args.recorded_at as string, 'recorded_at')
            : undefined
        const result = knowledge.intelligence.reputation.recordFeedback({
          sourceId: args.source_id as string,
          ...(args.signal_id !== undefined ? { signalId: args.signal_id as string } : {}),
          action: args.action as FeedbackAction,
          ...(recordedAt ? { recordedAt } : {}),
        })
        return jsonResult(formatFeedbackResult(result))
      },
    },
  ]
}

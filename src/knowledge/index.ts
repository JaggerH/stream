import type Database from 'better-sqlite3'
import { BeliefGraphStore, type Belief, type BeliefInsertInput } from './belief-store.ts'
import { CustomSchemaStore, type WriteRecordsResult } from './record-store.ts'
import { ImportedSourcesStore } from './imported-sources-store.ts'
import { IntelligenceMiddlewareStore } from '../intelligence/index.ts'
import {
  UrlPluginHealthStore,
  type UrlPluginHealthOptions,
} from '../content/url-plugin-health.ts'
import {
  WebhookDispatcher,
  WebhookSubscriptionStore,
  type WebhookDispatcherOptions,
  type WebhookFetch,
  type WebhookSubscriptionStoreOptions,
} from '../webhooks/index.ts'

export * from './sqlite-schema.ts'
export * from './belief-formula.ts'
export * from './history-intent.ts'
export * from './relative-date.ts'
export * from './belief-store.ts'
export * from './schema-validator.ts'
export * from './record-store.ts'
export * from './imported-sources-store.ts'

export interface IngestRouterInput {
  /** `'graphiti'` / omitted → Mode A knowledge graph; otherwise a registered schema id. */
  targetSchema?: string | null
  record?: Record<string, unknown> | Array<Record<string, unknown>>
  records?: Array<Record<string, unknown>>
  data?: Record<string, unknown> | Array<Record<string, unknown>>
  payload?: Record<string, unknown> | Array<Record<string, unknown>>
  belief?: BeliefInsertInput
  sourceId?: string
  signalId?: string
  observedAt?: string
  /** Direct belief fields, accepted when `targetSchema` is `'graphiti'` / omitted. */
  [key: string]: unknown
}

export interface IngestRouterResult {
  mode: 'graphiti' | 'schema'
  schemaId?: string
  result: Belief | WriteRecordsResult
  belief?: Belief
  inserted?: number
  updated?: number
  unchanged?: number
  skipped?: number
  versioned?: number
  rows?: WriteRecordsResult['rows']
}

function toRecordArray(value: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>
  if (value !== null && typeof value === 'object') return [value as Record<string, unknown>]
  return null
}

export interface KnowledgeWebhookRuntime {
  store: WebhookSubscriptionStore
  dispatcher: WebhookDispatcher
}

export interface KnowledgeStoreOptions {
  /** Permit localhost / private webhook targets (tests, Tailscale deployments). */
  allowPrivateHosts?: boolean
  /** Injectable fetch used by the webhook dispatcher (tests). */
  fetch?: WebhookFetch
  /** Extra subscription-store options (clock / id / secret generators). */
  webhookStore?: Omit<WebhookSubscriptionStoreOptions, 'allowPrivateHosts'>
  /** Extra dispatcher options (retries / timeout / clock / sleep). */
  dispatcher?: Omit<WebhookDispatcherOptions, 'fetch'>
  /** Optional URL-reader plugin health store configuration (clock, circuit thresholds, auto-park duration). */
  urlPluginHealth?: UrlPluginHealthOptions
}

/**
 * Unified L3 facade combining Mode A (bi-temporal beliefs) and Mode B (custom JSON schemas),
 * plus the co-located Stream M3-A intelligence stores (L2/L4/L5) and M3-B signed webhook engine.
 * Everything shares one SQLite handle so the kernel plugin closes it exactly once.
 */
export class KnowledgeMiddlewareStore {
  readonly db: Database.Database
  readonly beliefs: BeliefGraphStore
  readonly schemas: CustomSchemaStore
  readonly importedSources: ImportedSourcesStore
  readonly intelligence: IntelligenceMiddlewareStore
  readonly webhooks: KnowledgeWebhookRuntime
  readonly urlPluginHealth: UrlPluginHealthStore

  constructor(db: Database.Database, opts: KnowledgeStoreOptions = {}) {
    this.db = db
    this.beliefs = new BeliefGraphStore(db)
    this.schemas = new CustomSchemaStore(db)
    this.importedSources = new ImportedSourcesStore(db)
    this.intelligence = new IntelligenceMiddlewareStore(db)
    this.urlPluginHealth = new UrlPluginHealthStore(db, opts.urlPluginHealth)
    const webhookStore = new WebhookSubscriptionStore(db, {
      ...(opts.webhookStore ?? {}),
      ...(opts.allowPrivateHosts !== undefined ? { allowPrivateHosts: opts.allowPrivateHosts } : {}),
    })
    this.webhooks = {
      store: webhookStore,
      dispatcher: new WebhookDispatcher(webhookStore, {
        ...(opts.dispatcher ?? {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
      }),
    }
  }

  /** Route structured ingestion to a custom schema when `targetSchema` names one, else Mode A. */
  ingestToSchemaOrGraph(input: IngestRouterInput): IngestRouterResult
  ingestToSchemaOrGraph(
    targetSchema: string | null | undefined,
    payload: BeliefInsertInput | Record<string, unknown> | Array<Record<string, unknown>>,
    opts?: { sourceId?: string; signalId?: string; observedAt?: string },
  ): IngestRouterResult
  ingestToSchemaOrGraph(
    first: IngestRouterInput | string | null | undefined,
    second?: BeliefInsertInput | Record<string, unknown> | Array<Record<string, unknown>>,
    third?: { sourceId?: string; signalId?: string; observedAt?: string },
  ): IngestRouterResult {
    const input: IngestRouterInput =
      typeof first === 'string' || first === null || first === undefined
        ? { targetSchema: first ?? undefined, record: second as IngestRouterInput['record'], ...(third ?? {}) }
        : first

    const target = input.targetSchema ?? 'graphiti'
    if (target && target !== 'graphiti') {
      const records =
        toRecordArray(input.records) ??
        toRecordArray(input.record) ??
        toRecordArray(input.data) ??
        toRecordArray(input.payload)
      if (!records) {
        throw new Error(`No records supplied for schema "${target}"`)
      }
      const result = this.schemas.writeRecords(target, records, {
        sourceId: input.sourceId,
        signalId: input.signalId,
        observedAt: input.observedAt,
      })
      return {
        mode: 'schema',
        schemaId: target,
        result,
        inserted: result.inserted,
        updated: result.updated,
        unchanged: result.unchanged,
        skipped: result.skipped,
        versioned: result.versioned,
        rows: result.rows,
      }
    }

    const beliefInput: BeliefInsertInput =
      input.belief ??
      ({
        ...input,
        id: input.id as string | undefined,
        entityId: input.entityId as string,
        entityName: input.entityName as string,
        claimText: input.claimText as string,
      } as BeliefInsertInput)
    const belief = this.beliefs.insert(beliefInput)
    return { mode: 'graphiti', result: belief, belief }
  }
}

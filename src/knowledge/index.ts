import type Database from 'better-sqlite3'
import { BeliefGraphStore, type Belief, type BeliefInsertInput } from './belief-store.ts'
import { CustomSchemaStore, type WriteRecordsResult } from './record-store.ts'

export * from './sqlite-schema.ts'
export * from './belief-formula.ts'
export * from './belief-store.ts'
export * from './schema-validator.ts'
export * from './record-store.ts'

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

/**
 * Unified L3 facade combining Mode A (bi-temporal beliefs) and Mode B (custom JSON schemas).
 */
export class KnowledgeMiddlewareStore {
  readonly db: Database.Database
  readonly beliefs: BeliefGraphStore
  readonly schemas: CustomSchemaStore

  constructor(db: Database.Database) {
    this.db = db
    this.beliefs = new BeliefGraphStore(db)
    this.schemas = new CustomSchemaStore(db)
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

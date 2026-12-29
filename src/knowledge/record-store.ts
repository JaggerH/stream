import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { bootstrapKnowledgeSchema } from './sqlite-schema.ts'
import {
  SchemaValidationError,
  validateJsonSchema,
  validateSchemaDefinition,
  type JsonSchema,
  type SchemaValidationIssue,
} from './schema-validator.ts'

export type UpdatePolicy = 'upsert' | 'append' | 'versioned'

export interface RegisterSchemaInput {
  schemaId: string
  name: string
  description?: string
  version?: number
  primaryKey: string
  dedupKey?: string | null
  updatePolicy: UpdatePolicy
  jsonSchema?: JsonSchema
  /** Alias for `jsonSchema`. */
  schema?: JsonSchema
}

export interface KnowledgeSchema {
  schemaId: string
  name: string
  description: string
  version: number
  primaryKey: string
  dedupKey: string | null
  updatePolicy: UpdatePolicy
  jsonSchema: JsonSchema
  createdAt: string
  updatedAt: string
}

export interface WriteRecordsOptions {
  sourceId?: string
  signalId?: string
  observedAt?: string
}

export interface StoredRecord {
  rowId: string
  schemaId: string
  recordKey: string
  version: number
  isLatest: boolean
  data: Record<string, unknown>
  dataHash: string
  sourceId: string | null
  signalId: string | null
  observedAt: string
  updatedAt: string
  deletedAt: string | null
}

export interface WriteRecordsResult {
  inserted: number
  updated: number
  unchanged: number
  skipped: number
  versioned: number
  rows: StoredRecord[]
}

export interface QueryFilterOperators {
  eq?: unknown
  neq?: unknown
  ne?: unknown
  gt?: unknown
  gte?: unknown
  lt?: unknown
  lte?: unknown
  contains?: unknown
  in?: unknown[]
  nin?: unknown[]
}

export type QueryFilterValue = unknown

export interface QueryRecordsOptions {
  where?: Record<string, unknown>
  sortBy?: string
  sortDir?: 'asc' | 'desc'
  /** Return only records strictly updated after this ISO timestamp. */
  since?: string
  includeHistory?: boolean
  limit?: number
  offset?: number
}

interface SchemaRow {
  schema_id: string
  name: string
  description: string
  version: number
  primary_key: string
  dedup_key: string | null
  update_policy: UpdatePolicy
  json_schema_json: string
  created_at: string
  updated_at: string
}

interface RecordRow {
  row_id: string
  schema_id: string
  record_key: string
  version: number
  is_latest: number
  data_json: string
  data_hash: string
  source_id: string | null
  signal_id: string | null
  observed_at: string
  updated_at: string
  deleted_at: string | null
}

/** Deterministic JSON serialization with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const parts = keys
    .filter((key) => obj[key] !== undefined && typeof obj[key] !== 'function')
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
  return `{${parts.join(',')}}`
}

export function hashData(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getFieldValue(data: unknown, field: string): unknown {
  if (!isPlainObject(data)) return undefined
  if (Object.prototype.hasOwnProperty.call(data, field)) return data[field]
  if (!field.includes('.')) return undefined
  let cursor: unknown = data
  for (const part of field.split('.')) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, part)) {
      return undefined
    }
    cursor = cursor[part]
  }
  return cursor
}

function stringifyKey(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return canonicalJson(value)
}

function parseData(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Preserve the earliest valid `firstSeenAt` timestamp when re-upserting an existing
 * `(schema_id, record_key)` row so re-ingestion or backfills never move `firstSeenAt` forward.
 */
function preserveEarliestFirstSeenAt(
  existingData: Record<string, unknown>,
  incomingData: Record<string, unknown>,
): Record<string, unknown> {
  const existingFirst = typeof existingData.firstSeenAt === 'string' ? existingData.firstSeenAt.trim() : ''
  const existingMs = existingFirst ? Date.parse(existingFirst) : Number.NaN
  if (!Number.isFinite(existingMs)) return incomingData

  const incomingFirst = typeof incomingData.firstSeenAt === 'string' ? incomingData.firstSeenAt.trim() : ''
  const incomingMs = incomingFirst ? Date.parse(incomingFirst) : Number.NaN
  if (!Number.isFinite(incomingMs) || existingMs < incomingMs) {
    return { ...incomingData, firstSeenAt: existingFirst }
  }
  return incomingData
}

function mapSchema(row: SchemaRow): KnowledgeSchema {
  let jsonSchema: JsonSchema = {}
  try {
    const parsed: unknown = JSON.parse(row.json_schema_json)
    if (isPlainObject(parsed)) jsonSchema = parsed as JsonSchema
  } catch {
    jsonSchema = {}
  }
  return {
    schemaId: row.schema_id,
    name: row.name,
    description: row.description,
    version: row.version,
    primaryKey: row.primary_key,
    dedupKey: row.dedup_key,
    updatePolicy: row.update_policy,
    jsonSchema,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapRecord(row: RecordRow): StoredRecord {
  return {
    rowId: row.row_id,
    schemaId: row.schema_id,
    recordKey: row.record_key,
    version: row.version,
    isLatest: row.is_latest === 1,
    data: parseData(row.data_json),
    dataHash: row.data_hash,
    sourceId: row.source_id,
    signalId: row.signal_id,
    observedAt: row.observed_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => deepEqual(item, b[i]))
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const aKeys = Object.keys(aObj)
    const bKeys = Object.keys(bObj)
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(bObj, key) && deepEqual(aObj[key], bObj[key]))
  }
  return false
}

const OPERATOR_KEYS = new Set([
  'eq',
  'neq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'in',
  'nin',
])

function isOperatorObject(value: unknown): value is QueryFilterOperators {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => OPERATOR_KEYS.has(key))
}

function comparable(value: unknown): number | string | null {
  if (typeof value === 'number') return value
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  return null
}

function compareValues(left: unknown, right: unknown, operator: 'gt' | 'gte' | 'lt' | 'lte'): boolean {
  const a = comparable(left)
  const b = comparable(right)
  if (a === null || b === null) return false
  if (typeof a !== typeof b) {
    // Mixed numeric/string range comparisons are not meaningful.
    if (!(typeof a === 'number' && typeof b === 'number')) return false
  }
  const av = a as number | string
  const bv = b as number | string
  if (operator === 'gt') return av > bv
  if (operator === 'gte') return av >= bv
  if (operator === 'lt') return av < bv
  return av <= bv
}

function matchesContains(haystack: unknown, needle: unknown): boolean {
  if (typeof haystack === 'string' && typeof needle === 'string') {
    return haystack.includes(needle)
  }
  if (Array.isArray(haystack)) {
    return haystack.some((item) => deepEqual(item, needle))
  }
  return false
}

function matchesCondition(value: unknown, condition: QueryFilterValue): boolean {
  if (isOperatorObject(condition)) {
    for (const key of Object.keys(condition) as Array<keyof QueryFilterOperators>) {
      const expected = condition[key]
      switch (key) {
        case 'eq':
          if (!deepEqual(value, expected)) return false
          break
        case 'neq':
        case 'ne':
          if (deepEqual(value, expected)) return false
          break
        case 'gt':
          if (!compareValues(value, expected, 'gt')) return false
          break
        case 'gte':
          if (!compareValues(value, expected, 'gte')) return false
          break
        case 'lt':
          if (!compareValues(value, expected, 'lt')) return false
          break
        case 'lte':
          if (!compareValues(value, expected, 'lte')) return false
          break
        case 'contains':
          if (!matchesContains(value, expected)) return false
          break
        case 'in':
          if (!Array.isArray(expected) || !expected.some((item) => deepEqual(value, item))) return false
          break
        case 'nin':
          if (!Array.isArray(expected) || expected.some((item) => deepEqual(value, item))) return false
          break
      }
    }
    return true
  }
  return deepEqual(value, condition)
}

function compareForSort(a: unknown, b: unknown): number {
  const aMissing = a === undefined || a === null
  const bMissing = b === undefined || b === null
  if (aMissing && bMissing) return 0
  if (aMissing) return 1
  if (bMissing) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  return String(a).localeCompare(String(b))
}

function toValidationError(prefix: string, issues: SchemaValidationIssue[]): SchemaValidationError {
  const detail = issues.map((item) => {
    const path = item.path ? `${prefix}.${item.path}` : prefix
    return `${path}: ${item.message}`
  })
  return new SchemaValidationError(detail.join('; '), issues)
}

/** Key used for append duplicate checks. */
function dedupIdentity(data: Record<string, unknown>, schema: KnowledgeSchema): string | null {
  if (schema.dedupKey) {
    const key = stringifyKey(getFieldValue(data, schema.dedupKey))
    if (key !== null) return key
  }
  return stringifyKey(getFieldValue(data, schema.primaryKey))
}

export class CustomSchemaStore {
  readonly db: Database.Database
  private lastWriteMs = 0

  constructor(db: Database.Database) {
    this.db = db
    bootstrapKnowledgeSchema(db)
  }

  private monotonicNowIso(): string {
    let nowMs = Date.now()
    if (nowMs <= this.lastWriteMs) nowMs = this.lastWriteMs + 1
    this.lastWriteMs = nowMs
    return new Date(nowMs).toISOString()
  }

  registerSchema(spec: RegisterSchemaInput): KnowledgeSchema {
    if (!spec || typeof spec !== 'object') {
      throw new SchemaValidationError('schema spec must be an object', [
        { path: '', field: '', keyword: 'schema', message: 'must be an object' },
      ])
    }
    const schemaId = typeof spec.schemaId === 'string' ? spec.schemaId.trim() : ''
    const name = typeof spec.name === 'string' ? spec.name.trim() : ''
    const primaryKey = typeof spec.primaryKey === 'string' ? spec.primaryKey.trim() : ''
    if (!schemaId) {
      throw new SchemaValidationError('schemaId is required', [
        { path: 'schemaId', field: 'schemaId', keyword: 'required', message: 'is required' },
      ])
    }
    if (!name) {
      throw new SchemaValidationError('name is required', [
        { path: 'name', field: 'name', keyword: 'required', message: 'is required' },
      ])
    }
    if (!primaryKey) {
      throw new SchemaValidationError('primaryKey is required', [
        { path: 'primaryKey', field: 'primaryKey', keyword: 'required', message: 'is required' },
      ])
    }
    if (!['upsert', 'append', 'versioned'].includes(spec.updatePolicy)) {
      throw new SchemaValidationError(`unsupported updatePolicy: ${String(spec.updatePolicy)}`, [
        {
          path: 'updatePolicy',
          field: 'updatePolicy',
          keyword: 'enum',
          message: 'must be one of upsert, append, versioned',
        },
      ])
    }
    const rawJsonSchema = spec.jsonSchema ?? spec.schema
    if (rawJsonSchema === undefined) {
      throw new SchemaValidationError('jsonSchema is required', [
        { path: 'jsonSchema', field: 'jsonSchema', keyword: 'required', message: 'is required' },
      ])
    }
    const definitionIssues = validateSchemaDefinition(rawJsonSchema)
    if (definitionIssues.length > 0) {
      throw new SchemaValidationError(
        `Invalid JSON Schema definition: ${definitionIssues.map((i) => `${i.path || '$'}: ${i.message}`).join('; ')}`,
        definitionIssues,
      )
    }
    const jsonSchema = rawJsonSchema as JsonSchema
    const description = spec.description ?? ''
    const dedupKey = spec.dedupKey ?? null
    const schemaJson = JSON.stringify(jsonSchema)
    const now = new Date().toISOString()
    const existingRow = this.db
      .prepare('SELECT * FROM knowledge_schemas WHERE schema_id = ?')
      .get(schemaId) as SchemaRow | undefined
    if (existingRow) {
      const existing = mapSchema(existingRow)
      const unchanged =
        existing.name === name &&
        existing.description === description &&
        existing.primaryKey === primaryKey &&
        existing.dedupKey === dedupKey &&
        existing.updatePolicy === spec.updatePolicy &&
        canonicalJson(existing.jsonSchema) === canonicalJson(jsonSchema)
      if (unchanged) return existing
      this.db
        .prepare(
          `UPDATE knowledge_schemas
              SET name = ?, description = ?, version = ?, primary_key = ?, dedup_key = ?,
                  update_policy = ?, json_schema_json = ?, updated_at = ?
            WHERE schema_id = ?`,
        )
        .run(
          name,
          description,
          existing.version + 1,
          primaryKey,
          dedupKey,
          spec.updatePolicy,
          schemaJson,
          now,
          schemaId,
        )
      return this.getSchema(schemaId) as KnowledgeSchema
    }
    const version = spec.version ?? 1
    this.db
      .prepare(
        `INSERT INTO knowledge_schemas (
          schema_id, name, description, version, primary_key, dedup_key, update_policy,
          json_schema_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(schemaId, name, description, version, primaryKey, dedupKey, spec.updatePolicy, schemaJson, now, now)
    return this.getSchema(schemaId) as KnowledgeSchema
  }

  getSchema(schemaId: string): KnowledgeSchema | null {
    const row = this.db.prepare('SELECT * FROM knowledge_schemas WHERE schema_id = ?').get(schemaId) as
      | SchemaRow
      | undefined
    return row ? mapSchema(row) : null
  }

  listSchemas(): KnowledgeSchema[] {
    const rows = this.db
      .prepare('SELECT * FROM knowledge_schemas ORDER BY schema_id ASC')
      .all() as SchemaRow[]
    return rows.map(mapSchema)
  }

  writeRecords(
    schemaId: string,
    recordsOrRecord: Array<Record<string, unknown>> | Record<string, unknown>,
    opts: WriteRecordsOptions = {},
  ): WriteRecordsResult {
    const schema = this.getSchema(schemaId)
    if (!schema) throw new Error(`Unknown schema: ${schemaId}`)
    const records = Array.isArray(recordsOrRecord) ? recordsOrRecord : [recordsOrRecord]
    if (records.some((record) => !isPlainObject(record))) {
      throw new SchemaValidationError('records must contain JSON objects', [
        { path: '', field: '', keyword: 'type', message: 'must contain JSON objects' },
      ])
    }

    // Validate every record before touching the database so a bad batch never partially lands.
    const prepared: Array<{
      data: Record<string, unknown>
      recordKey: string
      dataJson: string
      dataHash: string
      dedupKey: string | null
    }> = []
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      const validation = validateJsonSchema(schema.jsonSchema, record)
      const issues = [...validation.errors]
      if (isPlainObject(record)) {
        const primaryKeyRaw = getFieldValue(record, schema.primaryKey)
        const dedupKeyRaw = schema.dedupKey ? getFieldValue(record, schema.dedupKey) : undefined
        if (stringifyKey(primaryKeyRaw) === null && stringifyKey(dedupKeyRaw) === null) {
          const keyField = schema.primaryKey
          if (!issues.some((item) => item.path === keyField)) {
            issues.push({
              path: keyField,
              field: keyField,
              keyword: 'required',
              message: 'is required as the primary key',
            })
          }
        }
      }
      if (issues.length > 0) {
        const error = toValidationError(`records[${index}]`, issues)
        // Preserve raw paths on issues for callers that inspect `error.errors`.
        throw error
      }
      const data = record as Record<string, unknown>
      const primaryRaw = getFieldValue(data, schema.primaryKey)
      let recordKey = stringifyKey(primaryRaw)
      if (recordKey === null && schema.dedupKey) {
        recordKey = stringifyKey(getFieldValue(data, schema.dedupKey))
      }
      if (recordKey === null) {
        throw new SchemaValidationError(`records[${index}].${schema.primaryKey}: is required`, [
          {
            path: schema.primaryKey,
            field: schema.primaryKey,
            keyword: 'required',
            message: 'is required',
          },
        ])
      }
      const dataJson = JSON.stringify(data)
      const dataHash = hashData(data)
      prepared.push({
        data,
        recordKey,
        dataJson,
        dataHash,
        dedupKey: dedupIdentity(data, schema),
      })
    }

    const result: WriteRecordsResult = {
      inserted: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      versioned: 0,
      rows: [],
    }
    const observedAt = opts.observedAt ?? new Date().toISOString()
    const sourceId = opts.sourceId ?? null
    const signalId = opts.signalId ?? null
    const updatedAt = this.monotonicNowIso()

    const insertStmt = this.db.prepare(
      `INSERT INTO knowledge_records (
        row_id, schema_id, record_key, version, is_latest, data_json, data_hash,
        source_id, signal_id, observed_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    const latestStmt = this.db.prepare(
      `SELECT * FROM knowledge_records
        WHERE schema_id = ? AND record_key = ? AND is_latest = 1
        ORDER BY version DESC, updated_at DESC LIMIT 1`,
    )
    const updateLatestStmt = this.db.prepare(
      `UPDATE knowledge_records
          SET data_json = ?, data_hash = ?, source_id = ?, signal_id = ?,
              observed_at = ?, updated_at = ?
        WHERE row_id = ?`,
    )
    const markNotLatestStmt = this.db.prepare(
      'UPDATE knowledge_records SET is_latest = 0 WHERE schema_id = ? AND record_key = ? AND is_latest = 1',
    )
    const maxVersionStmt = this.db.prepare(
      'SELECT COALESCE(MAX(version), 0) AS max_version FROM knowledge_records WHERE schema_id = ? AND record_key = ?',
    )

    const run = this.db.transaction(() => {
      if (schema.updatePolicy === 'append') {
        // Load existing dedup identities to detect exact duplicates across batches.
        const existingRows = this.db
          .prepare('SELECT * FROM knowledge_records WHERE schema_id = ?')
          .all(schemaId) as RecordRow[]
        const seen = new Set<string>()
        for (const row of existingRows) {
          const data = parseData(row.data_json)
          const identity = schema.dedupKey
            ? stringifyKey(getFieldValue(data, schema.dedupKey)) ?? row.record_key
            : row.record_key
          seen.add(`${identity}\u0000${row.data_hash}`)
        }
        for (const item of prepared) {
          const identity = item.dedupKey ?? item.recordKey
          const fingerprint = `${identity}\u0000${item.dataHash}`
          if (seen.has(fingerprint)) {
            result.skipped += 1
            continue
          }
          seen.add(fingerprint)
          const maxRow = maxVersionStmt.get(schemaId, item.recordKey) as { max_version: number }
          const version = (maxRow?.max_version ?? 0) + 1
          const rowId = randomUUID()
          insertStmt.run(
            rowId,
            schemaId,
            item.recordKey,
            version,
            1,
            item.dataJson,
            item.dataHash,
            sourceId,
            signalId,
            observedAt,
            updatedAt,
          )
          result.inserted += 1
          result.rows.push({
            rowId,
            schemaId,
            recordKey: item.recordKey,
            version,
            isLatest: true,
            data: item.data,
            dataHash: item.dataHash,
            sourceId,
            signalId,
            observedAt,
            updatedAt,
            deletedAt: null,
          })
        }
        return
      }

      for (const item of prepared) {
        const latestRow = latestStmt.get(schemaId, item.recordKey) as RecordRow | undefined
        let effectiveData = item.data
        let effectiveDataJson = item.dataJson
        let effectiveDataHash = item.dataHash
        if (latestRow) {
          const existingData = parseData(latestRow.data_json)
          const preserved = preserveEarliestFirstSeenAt(existingData, item.data)
          if (preserved !== item.data) {
            effectiveData = preserved
            effectiveDataJson = JSON.stringify(effectiveData)
            effectiveDataHash = hashData(effectiveData)
          }
        }
        if (schema.updatePolicy === 'upsert') {
          if (!latestRow) {
            const rowId = randomUUID()
            insertStmt.run(
              rowId,
              schemaId,
              item.recordKey,
              1,
              1,
              effectiveDataJson,
              effectiveDataHash,
              sourceId,
              signalId,
              observedAt,
              updatedAt,
            )
            result.inserted += 1
            result.rows.push({
              rowId,
              schemaId,
              recordKey: item.recordKey,
              version: 1,
              isLatest: true,
              data: effectiveData,
              dataHash: effectiveDataHash,
              sourceId,
              signalId,
              observedAt,
              updatedAt,
              deletedAt: null,
            })
          } else if (latestRow.data_hash === effectiveDataHash) {
            result.unchanged += 1
          } else {
            updateLatestStmt.run(
              effectiveDataJson,
              effectiveDataHash,
              sourceId,
              signalId,
              observedAt,
              updatedAt,
              latestRow.row_id,
            )
            result.updated += 1
            result.rows.push({
              rowId: latestRow.row_id,
              schemaId,
              recordKey: item.recordKey,
              version: latestRow.version,
              isLatest: true,
              data: effectiveData,
              dataHash: effectiveDataHash,
              sourceId,
              signalId,
              observedAt,
              updatedAt,
              deletedAt: null,
            })
          }
          continue
        }

        // versioned: new row only on content change, old rows preserved with is_latest = 0.
        if (!latestRow) {
          const rowId = randomUUID()
          insertStmt.run(
            rowId,
            schemaId,
            item.recordKey,
            1,
            1,
            effectiveDataJson,
            effectiveDataHash,
            sourceId,
            signalId,
            observedAt,
            updatedAt,
          )
          result.inserted += 1
          result.rows.push({
            rowId,
            schemaId,
            recordKey: item.recordKey,
            version: 1,
            isLatest: true,
            data: effectiveData,
            dataHash: effectiveDataHash,
            sourceId,
            signalId,
            observedAt,
            updatedAt,
            deletedAt: null,
          })
        } else if (latestRow.data_hash === effectiveDataHash) {
          result.unchanged += 1
        } else {
          markNotLatestStmt.run(schemaId, item.recordKey)
          const maxRow = maxVersionStmt.get(schemaId, item.recordKey) as { max_version: number }
          const version = Math.max(latestRow.version, maxRow?.max_version ?? 0) + 1
          const rowId = randomUUID()
          insertStmt.run(
            rowId,
            schemaId,
            item.recordKey,
            version,
            1,
            effectiveDataJson,
            effectiveDataHash,
            sourceId,
            signalId,
            observedAt,
            updatedAt,
          )
          result.updated += 1
          result.versioned += 1
          result.rows.push({
            rowId,
            schemaId,
            recordKey: item.recordKey,
            version,
            isLatest: true,
            data: effectiveData,
            dataHash: effectiveDataHash,
            sourceId,
            signalId,
            observedAt,
            updatedAt,
            deletedAt: null,
          })
        }
      }
    })
    run()
    return result
  }

  queryRecords(schemaId: string, opts: QueryRecordsOptions = {}): StoredRecord[] {
    const schema = this.getSchema(schemaId)
    if (!schema) throw new Error(`Unknown schema: ${schemaId}`)
    const clauses: string[] = ['schema_id = ?', 'deleted_at IS NULL']
    const params: unknown[] = [schemaId]
    if (!opts.includeHistory) clauses.push('is_latest = 1')
    if (opts.since !== undefined) {
      clauses.push('updated_at > ?')
      params.push(opts.since)
    }
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_records WHERE ${clauses.join(' AND ')}`)
      .all(...params) as RecordRow[]
    let records = rows.map(mapRecord)

    const filters = opts.where ? Object.entries(opts.where) : []
    if (filters.length > 0) {
      records = records.filter((record) =>
        filters.every(([field, condition]) => {
          const value = getFieldValue(record.data, field)
          return matchesCondition(value, condition)
        }),
      )
    }

    if (opts.sortBy) {
      const sortBy = opts.sortBy
      const direction = opts.sortDir === 'desc' ? -1 : 1
      records = [...records].sort((a, b) => {
        const cmp = compareForSort(getFieldValue(a.data, sortBy), getFieldValue(b.data, sortBy))
        return cmp * direction
      })
    }

    const offset = opts.offset !== undefined && opts.offset > 0 ? opts.offset : 0
    let sliced = offset > 0 ? records.slice(offset) : records
    if (opts.limit !== undefined) {
      const limit = Math.max(0, opts.limit)
      sliced = sliced.slice(0, limit)
    }
    return sliced
  }
}

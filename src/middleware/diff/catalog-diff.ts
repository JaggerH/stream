import {
  computeRawSignalId,
  type CredibilityTier,
  type RawSignal,
} from '../raw-signal.ts'
import {
  asCredibilityTier,
  isPlainObject,
  nonEmptyString,
  normalizeUrlForIdentity,
  sha256Hex,
  shortHash,
} from '../internal.ts'
import { parseJsonPath, projectByJsonPaths } from './jsonpath.ts'

/**
 * Exact structured JSON catalog diff.
 *
 * Catalog records are plain JSON-like objects. Objects are compared by a canonical,
 * key-sorted serialization after deep-stripping configured volatile fields. Reordering
 * records or object keys therefore produces a zero diff.
 */

export interface CatalogDiffUpdate {
  key: string
  before: unknown
  after: unknown
  changedFields: string[]
}

export interface CatalogDiffResult {
  added: unknown[]
  removed: unknown[]
  updated: CatalogDiffUpdate[]
  unchangedCount: number
}

export interface CatalogDiffOptions {
  ignoreFields?: string[]
  keyFn?: (record: unknown) => string
  /** Optional single JSONPath (with or without `json:` prefix) restricting diff comparison. */
  jsonPath?: string
  /** Optional list of JSONPaths (with or without `json:` prefix) restricting diff comparison. */
  jsonPaths?: string[]
}

export interface JsonSnapshotDiffOptions {
  /** Optional single JSONPath (with or without `json:` prefix) restricting diff comparison. */
  jsonPath?: string
  /** Optional list of JSONPaths (with or without `json:` prefix) restricting diff comparison. */
  jsonPaths?: string[]
  ignoreFields?: string[]
}

export interface JsonSnapshotDiffResult {
  changed: boolean
  before: unknown
  after: unknown
  projectedBefore: unknown
  projectedAfter: unknown
  changedFields: string[]
  canonicalBefore: string
  canonicalAfter: string
  appliedPaths: string[]
}

export interface CatalogDiffSignalOptions {
  ingestedAt?: string
  publishedAt?: string
  credibilityTier?: CredibilityTier
  campTag?: string
  targetSchema?: string
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function serializeCanonical(value: unknown, ignore: Set<string>): string {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null'
  if (type === 'bigint') throw new TypeError('Do not know how to serialize a BigInt')
  if (type === 'undefined' || type === 'function' || type === 'symbol') return 'null'
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? 'null' : JSON.stringify(value.toISOString())
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => serializeCanonical(item, ignore))
    return `[${parts.join(',')}]`
  }
  if (type === 'object') {
    const obj = value as Record<string, unknown>
    const toJSON = obj.toJSON
    if (typeof toJSON === 'function') {
      try {
        const replaced = (toJSON as () => unknown).call(obj)
        if (replaced !== obj) return serializeCanonical(replaced, ignore)
      } catch {
        return 'null'
      }
    }
    const keys = Object.keys(obj)
      .filter((key) => !ignore.has(key))
      .filter((key) => {
        const item = obj[key]
        const itemType = typeof item
        return item !== undefined && itemType !== 'function' && itemType !== 'symbol'
      })
      .sort(compareKeys)
    const parts = keys.map((key) => `${JSON.stringify(key)}:${serializeCanonical(obj[key], ignore)}`)
    return `{${parts.join(',')}}`
  }
  return 'null'
}

/** Stable canonical JSON string with recursively sorted keys and deep-stripped fields. */
export function canonicalCatalogJson(value: unknown, ignoreFields?: string[]): string {
  return serializeCanonical(value, new Set(ignoreFields ?? []))
}

const URL_KEY_FIELDS = new Set(['canonicalUrl', 'url', 'websiteUrl', 'website', 'homepage'])

/**
 * Deterministic identity key for a catalog record.
 * Priority: recordKey -> canonicalUrl -> url -> websiteUrl -> website -> homepage ->
 * id -> companyName -> name -> canonical JSON hash fallback.
 */
export function catalogRecordKey(record: unknown): string {
  if (isPlainObject(record)) {
    for (const field of ['recordKey', 'canonicalUrl', 'url', 'websiteUrl', 'website', 'homepage'] as const) {
      const value = record[field]
      const text = nonEmptyString(value)
      if (!text) continue
      if (URL_KEY_FIELDS.has(field)) {
        return normalizeUrlForIdentity(text) ?? text
      }
      return text
    }
    for (const field of ['id', 'companyName', 'name'] as const) {
      const value = record[field]
      const text = nonEmptyString(value)
      if (text) return text
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
  } else if (typeof record === 'string') {
    const text = record.trim()
    if (text) return text
  } else if (typeof record === 'number' && Number.isFinite(record)) {
    return String(record)
  }
  return sha256Hex(canonicalCatalogJson(record))
}

function resolveJsonPathFilters(opts?: { jsonPath?: string; jsonPaths?: string[] }): string[] {
  if (!opts) return []
  const raw: string[] = []
  if (opts.jsonPath !== undefined) {
    raw.push(opts.jsonPath)
  }
  if (opts.jsonPaths !== undefined) {
    if (!Array.isArray(opts.jsonPaths)) {
      throw new TypeError('jsonPaths must be an array of JSONPath strings')
    }
    raw.push(...opts.jsonPaths)
  }
  if (raw.length === 0) return []
  const normalized = new Set<string>()
  for (const expr of raw) {
    normalized.add(parseJsonPath(expr).normalized)
  }
  return [...normalized].sort(compareKeys)
}

function isSerializablePropertyValue(value: unknown): boolean {
  const type = typeof value
  return value !== undefined && type !== 'function' && type !== 'symbol'
}

function collectChangedFields(
  before: unknown,
  after: unknown,
  ignore: Set<string>,
  prefix: string,
): string[] {
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((key) => !ignore.has(key))
      .sort(compareKeys)
    const out: string[] = []
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key
      const hasBefore =
        Object.prototype.hasOwnProperty.call(before, key) && isSerializablePropertyValue(before[key])
      const hasAfter =
        Object.prototype.hasOwnProperty.call(after, key) && isSerializablePropertyValue(after[key])
      if (!hasBefore && !hasAfter) continue
      if (!hasBefore || !hasAfter) {
        out.push(path)
        continue
      }
      const beforeValue = before[key]
      const afterValue = after[key]
      if (serializeCanonical(beforeValue, ignore) === serializeCanonical(afterValue, ignore)) continue
      if (isPlainObject(beforeValue) && isPlainObject(afterValue)) {
        out.push(...collectChangedFields(beforeValue, afterValue, ignore, path))
      } else {
        out.push(path)
      }
    }
    return out
  }
  return [prefix || '$']
}

function indexRecords(
  records: unknown[],
  keyFn: (record: unknown) => string,
): Map<string, { key: string; record: unknown }> {
  const map = new Map<string, { key: string; record: unknown }>()
  const counts = new Map<string, number>()
  for (const record of records) {
    const rawKey = keyFn(record)
    const base = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim() : sha256Hex(canonicalCatalogJson(record))
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    const key = seen === 0 ? base : `${base}#${seen + 1}`
    map.set(key, { key, record })
  }
  return map
}

/**
 * Compute added / removed / updated records between two catalog snapshots.
 * Record order and object key order are insignificant.
 * When `jsonPath` / `jsonPaths` is supplied, each matched pair is projected
 * through `projectByJsonPaths` before canonical hashing and field diffing.
 */
export function diffCatalogRecords(
  previous: unknown[],
  current: unknown[],
  opts: CatalogDiffOptions = {},
): CatalogDiffResult {
  if (!Array.isArray(previous) || !Array.isArray(current)) {
    throw new TypeError('diffCatalogRecords requires previous and current arrays')
  }
  const ignore = new Set(opts.ignoreFields ?? [])
  const appliedPaths = resolveJsonPathFilters(opts)
  const keyFn = opts.keyFn ?? catalogRecordKey
  const prevIndex = indexRecords(previous, keyFn)
  const currIndex = indexRecords(current, keyFn)

  const added: unknown[] = []
  const removed: unknown[] = []
  const updated: CatalogDiffUpdate[] = []
  let unchangedCount = 0

  for (const [key, curr] of currIndex) {
    const prev = prevIndex.get(key)
    if (!prev) {
      added.push(curr.record)
      continue
    }
    const beforeComparable =
      appliedPaths.length > 0 ? projectByJsonPaths(prev.record, appliedPaths) : prev.record
    const afterComparable =
      appliedPaths.length > 0 ? projectByJsonPaths(curr.record, appliedPaths) : curr.record
    const beforeJson = serializeCanonical(beforeComparable, ignore)
    const afterJson = serializeCanonical(afterComparable, ignore)
    if (beforeJson === afterJson) {
      unchangedCount += 1
      continue
    }
    const changedFields = collectChangedFields(beforeComparable, afterComparable, ignore, '')
    updated.push({
      key,
      before: prev.record,
      after: curr.record,
      changedFields: changedFields.length > 0 ? changedFields : ['$'],
    })
  }

  for (const [key, prev] of prevIndex) {
    if (!currIndex.has(key)) removed.push(prev.record)
  }

  return { added, removed, updated, unchangedCount }
}

/**
 * Diff two single structured JSON snapshots with optional JSONPath sub-field
 * projection (`jsonPath` / `jsonPaths`) and deep `ignoreFields` stripping.
 */
export function diffJsonSnapshots(
  previous: unknown,
  current: unknown,
  opts: JsonSnapshotDiffOptions = {},
): JsonSnapshotDiffResult {
  const appliedPaths = resolveJsonPathFilters(opts)
  const ignore = new Set(opts.ignoreFields ?? [])
  const projectedBefore =
    appliedPaths.length > 0 ? projectByJsonPaths(previous, appliedPaths) : previous
  const projectedAfter =
    appliedPaths.length > 0 ? projectByJsonPaths(current, appliedPaths) : current
  const canonicalBefore = serializeCanonical(projectedBefore, ignore)
  const canonicalAfter = serializeCanonical(projectedAfter, ignore)
  const changed = canonicalBefore !== canonicalAfter
  const changedFields = changed
    ? collectChangedFields(projectedBefore, projectedAfter, ignore, '')
    : []
  return {
    changed,
    before: previous,
    after: current,
    projectedBefore,
    projectedAfter,
    changedFields: changed ? (changedFields.length > 0 ? changedFields : ['$']) : [],
    canonicalBefore,
    canonicalAfter,
    appliedPaths,
  }
}

function recordDisplayName(record: unknown, fallback: string): string {
  if (isPlainObject(record)) {
    for (const field of ['companyName', 'name', 'title', 'label', 'recordKey'] as const) {
      const value = nonEmptyString(record[field])
      if (value) return value
    }
  }
  return fallback
}

function recordCanonicalUrl(record: unknown): string | undefined {
  if (!isPlainObject(record)) return undefined
  for (const field of ['canonicalUrl', 'url', 'websiteUrl', 'website', 'homepage'] as const) {
    const value = record[field]
    if (typeof value !== 'string') continue
    const normalized = normalizeUrlForIdentity(value)
    if (normalized) return normalized
  }
  return undefined
}

function recordTimestamp(record: unknown): string | undefined {
  if (!isPlainObject(record)) return undefined
  for (const field of ['announcedAt', 'publishedAt', 'updatedAt', 'date', 'lastUpdated', 'asOf'] as const) {
    const value = nonEmptyString(record[field])
    if (value) return value
  }
  return undefined
}

/**
 * Convert catalog diff entries into standard L1 `RawSignal`s (`adapter: "catalog-diff"`).
 * Added, updated, and removed entries all emit deterministic signals.
 */
export function catalogDiffToRawSignals(
  sourceId: string,
  diff: CatalogDiffResult,
  opts: CatalogDiffSignalOptions = {},
): RawSignal[] {
  if (typeof sourceId !== 'string' || !sourceId.trim()) {
    throw new Error('catalogDiffToRawSignals requires a non-empty sourceId')
  }
  const ingestedAt = opts.ingestedAt ?? new Date().toISOString()
  const targetSchema = opts.targetSchema?.trim() || 'graphiti'
  const tier = asCredibilityTier(opts.credibilityTier)
  const campTag = nonEmptyString(opts.campTag)
  const signals: RawSignal[] = []

  const emit = (
    action: 'added' | 'updated' | 'removed',
    key: string,
    primary: unknown,
    before: unknown,
    after: unknown,
    changedFields?: string[],
  ): void => {
    const name = recordDisplayName(primary, key)
    const canonicalUrl =
      recordCanonicalUrl(primary) ?? (action === 'updated' ? recordCanonicalUrl(before) : undefined)
    const publishedAt =
      opts.publishedAt ??
      recordTimestamp(primary) ??
      (action === 'updated' ? recordTimestamp(before) : undefined) ??
      ingestedAt

    const primaryJson = serializeCanonical(primary, new Set())
    const seed =
      action === 'updated'
        ? `updated|${key}|${serializeCanonical(before, new Set())}|${serializeCanonical(after, new Set())}`
        : `${action}|${key}|${primaryJson}`

    const bodyText =
      action === 'added'
        ? `Catalog record added: ${name}\n${primaryJson}`
        : action === 'updated'
          ? `Catalog record updated: ${name}\nChanged fields: ${(changedFields ?? ['$']).join(', ')}\n${serializeCanonical(after, new Set())}`
          : `Catalog record removed: ${name}\n${primaryJson}`

    const rawPayload: Record<string, unknown> = {
      action,
      recordKey: key,
      ...(action !== 'added' ? { before } : {}),
      ...(action !== 'removed' ? { after } : {}),
      ...(changedFields ? { changedFields: [...changedFields] } : {}),
    }

    const signal: RawSignal = {
      signalId: computeRawSignalId(sourceId, seed),
      sourceId,
      adapter: 'catalog-diff',
      title: `${action === 'added' ? 'Added' : action === 'updated' ? 'Updated' : 'Removed'}: ${name}`,
      bodyText,
      ...(canonicalUrl ? { canonicalUrl } : {}),
      publishedAt,
      ingestedAt,
      ...(tier !== undefined ? { credibilityTier: tier } : {}),
      ...(campTag ? { campTag } : {}),
      rawPayload,
      targetSchema,
    }
    signals.push(signal)
  }

  for (const record of diff.added) {
    const key = catalogRecordKey(record)
    emit('added', key, record, undefined, record)
  }
  for (const update of diff.updated) {
    emit('updated', update.key, update.after, update.before, update.after, update.changedFields)
  }
  for (const record of diff.removed) {
    const key = catalogRecordKey(record)
    emit('removed', key, record, record, undefined)
  }

  return signals
}

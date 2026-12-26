import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeFetchResponse } from '../../src/adapters/safe-fetch.ts'
import type { Adapter, AdapterFetchResult, SourceExecutionContext } from '../../src/adapters/types.ts'
import type { SourceManifest } from '../../src/manifest/types.ts'
import {
  canonicalCatalogJson,
  catalogRecordKey,
  diffCatalogRecords,
  type CatalogDiffUpdate,
} from '../../src/middleware/diff/catalog-diff.ts'
import { evaluateJsonPath, normalizeJsonPath } from '../../src/middleware/diff/jsonpath.ts'
import { readBoundedText } from './adapter.ts'

export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000
export const DEFAULT_CATALOG_MAX_BYTES = 10_000_000
export const DEFAULT_CATALOG_INITIAL_LIMIT = 10
export const MAX_CATALOG_INITIAL_LIMIT = 200
export const CATALOG_ACCEPT_HEADER = 'application/json, */*;q=0.8'

export interface CatalogDiffAdapterOptions {
  timeoutMs?: number
  maxBytes?: number
  /** Optional directory where baseline snapshots are persisted across restarts. */
  snapshotDir?: string
}

export interface CatalogFetchOptions {
  userAgent?: string
  signal?: AbortSignal
}

const URL_FIELDS = [
  'canonicalUrl',
  'url',
  'link',
  'source',
  'sourceUrl',
  'websiteUrl',
  'website',
  'homepage',
  'reference',
] as const

const TITLE_FIELDS = ['title', 'name', 'companyName', 'label', 'slug', 'id'] as const

const TIMESTAMP_FIELDS = [
  'publishedAt',
  'published_at',
  'announcedAt',
  'updatedAt',
  'updated_at',
  'createdAt',
  'created_at',
  'date',
  'timestamp',
  'time',
] as const

const EXPLICIT_IDENTITY_FIELDS = [
  'recordKey',
  'id',
  'guid',
  'canonicalUrl',
  'url',
  'websiteUrl',
  'website',
  'homepage',
] as const

const AUTHOR_FIELDS = ['author', 'reporter', 'publisher', 'organization', 'org'] as const

const SUMMARY_SKIP_FIELDS = new Set<string>([
  'id',
  'guid',
  'recordKey',
  'title',
  'name',
  'link',
  'url',
  'canonicalUrl',
  'date',
  'publishedAt',
  'published_at',
  'timestamp',
  'time',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readNestedField(record: unknown, fieldPath: string): unknown {
  if (!isPlainObject(record)) return undefined
  if (Object.prototype.hasOwnProperty.call(record, fieldPath)) return record[fieldPath]
  if (!fieldPath.includes('.')) return undefined
  let cursor: unknown = record
  for (const part of fieldPath.split('.')) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, part)) {
      return undefined
    }
    cursor = cursor[part]
  }
  return cursor
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return undefined
    const ms = Math.abs(raw) < 1e11 ? raw * 1000 : raw
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.getTime()
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseTimestampMs(Number(trimmed))
    }
    const parsed = Date.parse(trimmed)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

function extractRecordTimestampMs(record: unknown): number | undefined {
  if (!isPlainObject(record)) return undefined
  for (const field of TIMESTAMP_FIELDS) {
    const ms = parseTimestampMs(record[field])
    if (ms !== undefined) return ms
  }
  return undefined
}

function extractRecordUrl(record: unknown): string | undefined {
  if (!isPlainObject(record)) return undefined
  for (const field of URL_FIELDS) {
    const candidate = nonEmptyString(record[field])
    if (!candidate) continue
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString()
      }
    } catch {
      /* ignore non-URL values (e.g. plain-text source labels) */
    }
  }
  return undefined
}

function extractRecordTitle(record: unknown, fallbackKey: string): string {
  if (isPlainObject(record)) {
    for (const field of TITLE_FIELDS) {
      const value = record[field]
      const text = nonEmptyString(value)
      if (text) return text
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
  }
  return fallbackKey
}

function extractRecordAuthor(record: unknown): string | undefined {
  if (!isPlainObject(record)) return undefined
  for (const field of AUTHOR_FIELDS) {
    const text = nonEmptyString(record[field])
    if (text) return text
  }
  return undefined
}

function formatFieldValue(value: unknown): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value.toLocaleString('en-US') : undefined
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => (typeof entry === 'string' || typeof entry === 'number' ? String(entry).trim() : ''))
      .filter(Boolean)
    return parts.length > 0 ? parts.join(', ') : undefined
  }
  if (isPlainObject(value)) {
    const json = JSON.stringify(value)
    return json.length <= 240 ? json : `${json.slice(0, 237)}...`
  }
  return undefined
}

function formatRecordBody(
  record: unknown,
  title: string,
  action: 'initial' | 'added' | 'updated',
  changedFields?: string[],
): string {
  const lines: string[] = []
  if (action === 'updated' && changedFields && changedFields.length > 0) {
    lines.push(`Updated fields: ${changedFields.join(', ')}`)
  }
  if (isPlainObject(record)) {
    for (const [key, value] of Object.entries(record)) {
      if (SUMMARY_SKIP_FIELDS.has(key)) continue
      const formatted = formatFieldValue(value)
      if (!formatted) continue
      lines.push(`${key}: ${formatted}`)
    }
  } else {
    const formatted = formatFieldValue(record)
    if (formatted) lines.push(formatted)
  }
  if (lines.length === 0) return title
  return lines.join('\n')
}

function defaultRecordKey(record: unknown): string {
  if (isPlainObject(record)) {
    for (const field of EXPLICIT_IDENTITY_FIELDS) {
      const value = record[field]
      const text = nonEmptyString(value)
      if (text) return catalogRecordKey({ [field]: text })
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
    const label = nonEmptyString(record.name) ?? nonEmptyString(record.title) ?? nonEmptyString(record.companyName)
    if (label) {
      const ts = extractRecordTimestampMs(record)
      if (ts !== undefined) return `${label}@${Math.floor(ts / 1000)}`
      return label
    }
  }
  return catalogRecordKey(record)
}

function makeKeyFn(idField: string | undefined): (record: unknown) => string {
  const field = nonEmptyString(idField)
  if (!field) return defaultRecordKey
  return (record: unknown): string => {
    const val = readNestedField(record, field)
    if (typeof val === 'string' && val.trim()) return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
    return defaultRecordKey(record)
  }
}

function parseIgnoreFields(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const list = raw.map((v) => String(v ?? '').trim()).filter(Boolean)
    return list.length > 0 ? list : undefined
  }
  if (typeof raw === 'string' && raw.trim()) {
    const list = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return list.length > 0 ? list : undefined
  }
  return undefined
}

function parseInitialLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CATALOG_INITIAL_LIMIT
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CATALOG_INITIAL_LIMIT
  return Math.min(Math.max(Math.floor(n), 1), MAX_CATALOG_INITIAL_LIMIT)
}

/** Extract the record array from a JSON catalog payload using an optional JSONPath. */
export function extractCatalogRecords(
  payload: unknown,
  jsonPath?: string,
): { records: unknown[]; perRecordJsonPath?: string } {
  const expr = nonEmptyString(jsonPath)
  if (Array.isArray(payload)) {
    if (expr) {
      const normalized = normalizeJsonPath(expr)
      if (normalized.startsWith('$[')) {
        return { records: evaluateJsonPath(payload, normalized) }
      }
      return { records: payload, perRecordJsonPath: expr }
    }
    return { records: payload }
  }

  if (expr) {
    const matched = evaluateJsonPath(payload, expr)
    if (matched.length === 1 && Array.isArray(matched[0])) {
      return { records: matched[0] as unknown[] }
    }
    return { records: matched }
  }

  if (isPlainObject(payload)) {
    for (const key of ['items', 'records', 'data', 'results', 'entries'] as const) {
      if (Array.isArray(payload[key])) {
        return { records: payload[key] as unknown[] }
      }
    }
    return { records: [payload] }
  }

  return { records: [] }
}

function selectRecentRecords(records: unknown[], limit: number): unknown[] {
  const decorated = records.map((record, index) => ({
    record,
    index,
    ts: extractRecordTimestampMs(record),
  }))
  const hasAnyTimestamp = decorated.some((d) => d.ts !== undefined)
  if (hasAnyTimestamp) {
    decorated.sort((a, b) => {
      const ta = a.ts ?? -Infinity
      const tb = b.ts ?? -Infinity
      if (tb !== ta) return tb - ta
      return b.index - a.index
    })
    return decorated.slice(0, limit).map((d) => d.record)
  }
  return records.slice(-limit).reverse()
}

function toCatalogItem(
  record: unknown,
  key: string,
  action: 'initial' | 'added' | 'updated',
  opts: { changedFields?: string[]; ignoreFields?: string[] } = {},
): Record<string, unknown> {
  const baseTitle = extractRecordTitle(record, key)
  const title = action === 'updated' ? `[Updated] ${baseTitle}` : baseTitle
  const url = extractRecordUrl(record)
  const tsMs = extractRecordTimestampMs(record)
  const publishedAt = tsMs !== undefined ? new Date(tsMs).toISOString() : undefined
  const author = extractRecordAuthor(record)
  const stateHash =
    action === 'updated'
      ? createHash('sha256')
          .update(canonicalCatalogJson(record, opts.ignoreFields))
          .digest('hex')
          .slice(0, 12)
      : undefined
  const identity = stateHash ? `${key}#${stateHash}` : key
  const text = formatRecordBody(record, baseTitle, action, opts.changedFields)
  return {
    guid: identity,
    external_id: identity,
    title,
    text,
    ...(url ? { link: url, url } : {}),
    ...(publishedAt ? { pubDate: publishedAt, publishedAt } : {}),
    ...(author ? { author } : {}),
    catalog_action: action,
    record_key: key,
    ...(opts.changedFields ? { changed_fields: opts.changedFields } : {}),
    record,
  }
}

function monitorSnapshotKey(url: string, jsonPath?: string, idField?: string): string {
  const seed = JSON.stringify({ url, jsonPath: jsonPath ?? '', idField: idField ?? '' })
  return createHash('sha256').update(seed).digest('hex').slice(0, 24)
}

function deriveFeedTitle(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.replace(/\/+$/, '')
    return path && path !== '/' ? `${parsed.hostname}${path}` : parsed.hostname
  } catch {
    return undefined
  }
}

/**
 * `catalog-diff` adapter — monitor a JSON list/catalog endpoint server-side.
 *
 * - Uses `safeFetchResponse` + `readBoundedText` (SSRF guard, custom `user_agent`,
 *   streaming byte ceiling, combined timeout + `AbortSignal`).
 * - Initial harvest returns the most recent `initial_limit` (default 10) records sorted
 *   newest-first and establishes the full baseline snapshot.
 * - Subsequent scheduled ticks diff against the baseline via `diffCatalogRecords` and emit
 *   ONLY newly added or modified records (with deterministic `guid` / `external_id` so
 *   dedup prevents duplicate flooding).
 * - Ad-hoc read-only previews (`ctx.readOnly === true`) never mutate or persist the
 *   baseline snapshot and return the latest `initial_limit` records.
 */
export class CatalogDiffAdapter implements Adapter {
  readonly id = 'catalog-diff'
  readonly emptyIsHealthy = true
  private readonly fetchDoc: (url: string, opts?: CatalogFetchOptions) => Promise<string>
  private readonly snapshotDir?: string
  private readonly snapshots = new Map<string, unknown[]>()

  constructor(
    opts: CatalogDiffAdapterOptions = {},
    fetchDoc?: (url: string, fetchOpts?: CatalogFetchOptions) => Promise<string>,
  ) {
    this.snapshotDir = opts.snapshotDir
    this.fetchDoc = fetchDoc ?? ((url, fetchOpts) => defaultFetchJsonText(url, { ...opts, ...fetchOpts }))
  }

  async init(_env: Record<string, string>): Promise<void> {}

  async fetch(
    params: Record<string, unknown>,
    _manifest: SourceManifest,
    ctx?: SourceExecutionContext,
  ): Promise<AdapterFetchResult> {
    const url = String(params.url ?? '').trim()
    if (!url) throw new Error('[catalog-diff] fetch needs a `url` param (the JSON catalog URL)')

    const idField = nonEmptyString(params.id_field ?? params.idField)
    const jsonPath = nonEmptyString(params.json_path ?? params.jsonPath)
    const ignoreFields = parseIgnoreFields(params.ignore_fields ?? params.ignoreFields)
    const userAgent = nonEmptyString(params.user_agent ?? params.userAgent)
    const initialLimit = parseInitialLimit(params.initial_limit ?? params.initialLimit)

    const fetchOpts: CatalogFetchOptions = {
      ...(userAgent ? { userAgent } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    }
    const rawText =
      Object.keys(fetchOpts).length > 0 ? await this.fetchDoc(url, fetchOpts) : await this.fetchDoc(url)

    let payload: unknown
    try {
      payload = JSON.parse(rawText)
    } catch (e) {
      throw new Error(
        `[catalog-diff] ${url}: invalid JSON response (${e instanceof Error ? e.message : String(e)})`,
      )
    }

    const { records, perRecordJsonPath } = extractCatalogRecords(payload, jsonPath)
    const keyFn = makeKeyFn(idField)
    const title = deriveFeedTitle(url)

    // Ad-hoc previews / disk-mode reads must never mutate the scheduled diff baseline or write disk.
    if (ctx?.readOnly === true) {
      const recent = selectRecentRecords(records, initialLimit)
      return {
        items: recent.map((rec) => toCatalogItem(rec, keyFn(rec), 'initial', { ignoreFields })),
        title,
      }
    }

    const snapKey = monitorSnapshotKey(url, jsonPath, idField)
    const previous = this.loadSnapshot(snapKey)

    if (previous === null) {
      this.saveSnapshot(snapKey, records)
      const recent = selectRecentRecords(records, initialLimit)
      return {
        items: recent.map((rec) => toCatalogItem(rec, keyFn(rec), 'initial', { ignoreFields })),
        title,
      }
    }

    const diff = diffCatalogRecords(previous, records, {
      ...(ignoreFields ? { ignoreFields } : {}),
      keyFn,
      ...(perRecordJsonPath ? { jsonPath: perRecordJsonPath } : {}),
    })
    this.saveSnapshot(snapKey, records)

    const emitted: Array<{ item: Record<string, unknown>; ts: number }> = []
    for (const rec of diff.added) {
      emitted.push({
        item: toCatalogItem(rec, keyFn(rec), 'added', { ignoreFields }),
        ts: extractRecordTimestampMs(rec) ?? 0,
      })
    }
    for (const upd of diff.updated as CatalogDiffUpdate[]) {
      emitted.push({
        item: toCatalogItem(upd.after, upd.key, 'updated', {
          changedFields: upd.changedFields,
          ignoreFields,
        }),
        ts: extractRecordTimestampMs(upd.after) ?? 0,
      })
    }
    emitted.sort((a, b) => b.ts - a.ts)

    return {
      items: emitted.map((e) => e.item),
      title,
    }
  }

  private snapshotPath(key: string): string | undefined {
    return this.snapshotDir ? join(this.snapshotDir, `${key}.json`) : undefined
  }

  private loadSnapshot(key: string): unknown[] | null {
    const cached = this.snapshots.get(key)
    if (cached !== undefined) return cached
    const filePath = this.snapshotPath(key)
    if (!filePath || !existsSync(filePath)) return null
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      if (Array.isArray(parsed)) {
        this.snapshots.set(key, parsed)
        return parsed
      }
    } catch {
      /* corrupted snapshot file → treat as uninitialized baseline */
    }
    return null
  }

  private saveSnapshot(key: string, records: unknown[]): void {
    this.snapshots.set(key, records)
    const filePath = this.snapshotPath(key)
    if (!filePath) return
    try {
      mkdirSync(this.snapshotDir!, { recursive: true })
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmpPath, JSON.stringify(records), 'utf8')
      renameSync(tmpPath, filePath)
    } catch {
      /* best-effort persistence; in-memory snapshot remains authoritative for this run */
    }
  }
}

const defaultFetchJsonText = async (
  url: string,
  opts: CatalogDiffAdapterOptions & CatalogFetchOptions = {},
): Promise<string> => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? DEFAULT_CATALOG_MAX_BYTES
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => {
    controller.abort(opts.signal?.reason ?? new Error('aborted'))
  }
  if (opts.signal?.aborted) {
    throw new Error(`[catalog-diff] ${url}: fetch failed (aborted)`)
  }
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()
  try {
    const res = await safeFetchResponse(url, {
      maxBytes,
      timeoutMs,
      signal: controller.signal,
      ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
      headers: { Accept: CATALOG_ACCEPT_HEADER },
    })
    if (!res) {
      if (timedOut) {
        throw new Error(`[catalog-diff] ${url}: fetch failed (timeout after ${timeoutMs}ms)`)
      }
      if (opts.signal?.aborted) {
        throw new Error(`[catalog-diff] ${url}: fetch failed (aborted)`)
      }
      throw new Error(`[catalog-diff] ${url}: fetch failed (not public http(s), timeout, or non-2xx)`)
    }
    try {
      return await readBoundedText(res, maxBytes, controller.signal)
    } catch (e) {
      if (timedOut) {
        throw new Error(`[catalog-diff] ${url}: fetch failed (body read timeout after ${timeoutMs}ms)`)
      }
      if (opts.signal?.aborted) {
        throw new Error(`[catalog-diff] ${url}: fetch failed (aborted)`)
      }
      throw new Error(`[catalog-diff] ${url}: fetch failed (${e instanceof Error ? e.message : String(e)})`)
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onCallerAbort)
  }
}

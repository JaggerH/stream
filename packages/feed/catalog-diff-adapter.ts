import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { safeFetchResponse } from '../../src/adapters/safe-fetch.ts'
import type { Adapter, AdapterFetchResult, SourceExecutionContext } from '../../src/adapters/types.ts'
import type { SourceManifest } from '../../src/manifest/types.ts'
import {
  canonicalCatalogJson,
  catalogRecordKey,
  diffCatalogRecords,
  type CatalogDiffUpdate,
} from '../../src/middleware/diff/catalog-diff.ts'
import {
  CATALOG_EXTRACT_MODES,
  CATALOG_NORMALIZE_KEY_MODES,
  extractCatalogRecordsFromText,
  normalizeCatalogKey,
  readDotPath,
  type CatalogExtractConfig,
  type CatalogExtractMode,
  type CatalogNormalizeKeyMode,
} from '../../src/middleware/diff/extract.ts'
import { evaluateJsonPath, normalizeJsonPath } from '../../src/middleware/diff/jsonpath.ts'
import { readBoundedText } from './adapter.ts'

export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000
export const DEFAULT_CATALOG_MAX_BYTES = 10_000_000
export const DEFAULT_CATALOG_INITIAL_LIMIT = 10
export const MAX_CATALOG_INITIAL_LIMIT = 200
export const CATALOG_ACCEPT_HEADER = 'application/json, */*;q=0.8'
export const CATALOG_HTML_ACCEPT_HEADER = 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'

/**
 * Common volatile engagement/timestamp fields stripped by default when diffing
 * `html-next-data` records (e.g. podcast/post lists embedded in `__NEXT_DATA__`),
 * preventing hourly counter ticks from triggering spurious modified-record floods.
 */
export const DEFAULT_NEXT_DATA_VOLATILE_FIELDS = [
  'playCount',
  'clapCount',
  'commentCount',
  'favoriteCount',
  'play_count',
  'like_count',
  'view_count',
  'comment_count',
  'favorite_count',
  'views',
  'likes',
  'shares',
  'shareCount',
  'share_count',
  'modified',
  'modified_gmt',
  '_links',
  'updatedAt',
  'updated_at',
  'lastUpdated',
  'readCount',
  'read_count',
  'isCollected',
  'isLiked',
  'isPlayed',
] as const

export interface CatalogDiffAdapterOptions {
  timeoutMs?: number
  maxBytes?: number
  /** Optional directory where baseline snapshots are persisted across restarts. */
  snapshotDir?: string
}

export interface CatalogFetchOptions {
  userAgent?: string
  accept?: string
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
  'pubDate',
  'announcedAt',
  'updatedAt',
  'updated_at',
  'createdAt',
  'created_at',
  'date',
  'timestamp',
  'time',
] as const

const IMMUTABLE_TIMESTAMP_FIELDS = [
  'publishedAt',
  'published_at',
  'pubDate',
  'announcedAt',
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
  'eid',
  'episodeId',
  'postId',
  'slug',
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

function extractRecordTimestampMs(record: unknown, publishedField?: string): number | undefined {
  if (!isPlainObject(record)) return undefined
  if (publishedField) {
    const customMs = parseTimestampMs(readDotPath(record, publishedField))
    if (customMs !== undefined) return customMs
  }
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

function extractImmutableTimestampMs(record: unknown): number | undefined {
  if (!isPlainObject(record)) return undefined
  for (const field of IMMUTABLE_TIMESTAMP_FIELDS) {
    const ms = parseTimestampMs(record[field])
    if (ms !== undefined) return ms
  }
  return undefined
}

function defaultRecordKey(record: unknown, ignoreFields?: string[]): string {
  if (isPlainObject(record)) {
    for (const field of EXPLICIT_IDENTITY_FIELDS) {
      const value = record[field]
      const text = nonEmptyString(value)
      if (text) return catalogRecordKey({ [field]: text })
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
    const label = nonEmptyString(record.name) ?? nonEmptyString(record.title) ?? nonEmptyString(record.companyName)
    if (label) {
      const ts = extractImmutableTimestampMs(record)
      if (ts !== undefined) return `${label}@${Math.floor(ts / 1000)}`
      return label
    }
  }
  if (ignoreFields && ignoreFields.length > 0) {
    return createHash('sha256').update(canonicalCatalogJson(record, ignoreFields)).digest('hex')
  }
  return catalogRecordKey(record)
}

function makeKeyFn(
  idField: string | undefined,
  normalizeKey: CatalogNormalizeKeyMode = 'exact',
  ignoreFields?: string[],
): (record: unknown) => string {
  const field = nonEmptyString(idField)
  return (record: unknown): string => {
    let raw: string | undefined
    if (field) {
      const val = readNestedField(record, field)
      if (typeof val === 'string' && val.trim()) raw = val.trim()
      else if (typeof val === 'number' && Number.isFinite(val)) raw = String(val)
    }
    return normalizeCatalogKey(raw ?? defaultRecordKey(record, ignoreFields), normalizeKey)
  }
}

function parseOptionalBoolean(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') {
    if (raw === 1) return true
    if (raw === 0) return false
    return undefined
  }
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase()
    if (lower === 'true' || lower === '1' || lower === 'yes') return true
    if (lower === 'false' || lower === '0' || lower === 'no') return false
  }
  return undefined
}

function parseExtractMode(raw: unknown): CatalogExtractMode {
  const value = nonEmptyString(raw)
  if (!value) return 'json'
  if ((CATALOG_EXTRACT_MODES as readonly string[]).includes(value)) {
    return value as CatalogExtractMode
  }
  throw new Error(
    `[catalog-diff] unsupported extract_mode "${value}" (expected one of: ${CATALOG_EXTRACT_MODES.join(', ')})`,
  )
}

function parseNormalizeKey(raw: unknown): CatalogNormalizeKeyMode {
  const value = nonEmptyString(raw)
  if (!value) return 'exact'
  if ((CATALOG_NORMALIZE_KEY_MODES as readonly string[]).includes(value)) {
    return value as CatalogNormalizeKeyMode
  }
  throw new Error(
    `[catalog-diff] unsupported normalize_key "${value}" (expected one of: ${CATALOG_NORMALIZE_KEY_MODES.join(', ')})`,
  )
}

function parseStringList(raw: unknown): string[] | undefined {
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

function parseIgnoreFields(raw: unknown): string[] | undefined {
  return parseStringList(raw)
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

function selectRecentRecords(records: unknown[], limit: number, publishedField?: string): unknown[] {
  const decorated = records.map((record, index) => ({
    record,
    index,
    ts: extractRecordTimestampMs(record, publishedField),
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
  opts: {
    changedFields?: string[]
    ignoreFields?: string[]
    publishedField?: string
    summaryField?: string
  } = {},
): Record<string, unknown> {
  const baseTitle = extractRecordTitle(record, key)
  const title = action === 'updated' ? `[Updated] ${baseTitle}` : baseTitle
  const url = extractRecordUrl(record)
  const tsMs = extractRecordTimestampMs(record, opts.publishedField)
  const publishedAt = tsMs !== undefined ? new Date(tsMs).toISOString() : undefined
  const author = extractRecordAuthor(record)
  const explicitSummary =
    opts.summaryField && isPlainObject(record)
      ? formatFieldValue(readDotPath(record, opts.summaryField))
      : isPlainObject(record)
        ? nonEmptyString(record.summary)
        : undefined
  const stateHash =
    action === 'updated'
      ? createHash('sha256')
          .update(canonicalCatalogJson(record, opts.ignoreFields))
          .digest('hex')
          .slice(0, 12)
      : undefined
  const identity = stateHash ? `${key}#${stateHash}` : key
  const text = explicitSummary
    ? action === 'updated' && opts.changedFields && opts.changedFields.length > 0
      ? `Updated fields: ${opts.changedFields.join(', ')}\n${explicitSummary}`
      : explicitSummary
    : formatRecordBody(record, baseTitle, action, opts.changedFields)
  return {
    id: identity,
    guid: identity,
    external_id: identity,
    title,
    text,
    ...(explicitSummary ? { summary: explicitSummary } : {}),
    ...(url ? { link: url, url } : {}),
    ...(publishedAt ? { pubDate: publishedAt, publishedAt } : {}),
    ...(author ? { author } : {}),
    catalog_action: action,
    record_key: key,
    ...(opts.changedFields ? { changed_fields: opts.changedFields } : {}),
    record,
  }
}

function monitorSnapshotKey(
  url: string,
  jsonPath?: string,
  idField?: string,
  extractConfig?: CatalogExtractConfig,
): string {
  const isDefaultJson =
    (!extractConfig?.extractMode || extractConfig.extractMode === 'json') &&
    !extractConfig?.itemsPath &&
    !extractConfig?.attrName &&
    !extractConfig?.itemRegex &&
    !extractConfig?.hrefPrefix &&
    !extractConfig?.pathPrefix &&
    (!extractConfig?.normalizeKey || extractConfig.normalizeKey === 'exact')
  const seed = isDefaultJson
    ? JSON.stringify({ url, jsonPath: jsonPath ?? '', idField: idField ?? '' })
    : JSON.stringify({
        url,
        jsonPath: jsonPath ?? '',
        idField: idField ?? '',
        extractMode: extractConfig?.extractMode ?? 'json',
        itemsPath: extractConfig?.itemsPath ?? '',
        attrName: extractConfig?.attrName ?? '',
        itemRegex: extractConfig?.itemRegex ?? '',
        hrefPrefix: extractConfig?.hrefPrefix ?? '',
        pathPrefix: extractConfig?.pathPrefix ?? '',
        normalizeKey: extractConfig?.normalizeKey ?? 'exact',
      })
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
    const extractMode = parseExtractMode(params.extract_mode ?? params.extractMode)
    const itemsPath = nonEmptyString(params.items_path ?? params.itemsPath)
    const attrName = nonEmptyString(params.attr_name ?? params.attrName)
    const itemRegex = nonEmptyString(params.item_regex ?? params.itemRegex)
    const hrefPrefix = nonEmptyString(params.href_prefix ?? params.hrefPrefix)
    const pathPrefix = nonEmptyString(params.path_prefix ?? params.pathPrefix)
    const titleSuffixRegex = nonEmptyString(params.title_suffix_regex ?? params.titleSuffixRegex)
    const normalizeKey = parseNormalizeKey(params.normalize_key ?? params.normalizeKey)
    const excludeValues = parseStringList(params.exclude_values ?? params.excludeValues)
    const urlTemplate = nonEmptyString(params.url_template ?? params.urlTemplate)
    const publishedField = nonEmptyString(params.published_field ?? params.publishedField)
    const summaryField = nonEmptyString(params.summary_field ?? params.summaryField)
    const userIgnoreFields = parseIgnoreFields(params.ignore_fields ?? params.ignoreFields)
    const disableDefaultIgnore =
      parseOptionalBoolean(params.disable_default_ignore_fields ?? params.disableDefaultIgnoreFields) === true
    const ignoreFields =
      extractMode === 'html-next-data' && !disableDefaultIgnore
        ? [...new Set([...DEFAULT_NEXT_DATA_VOLATILE_FIELDS, ...(userIgnoreFields ?? [])])]
        : userIgnoreFields
    const emitOnModify =
      parseOptionalBoolean(params.emit_on_modify ?? params.emitOnModify) ??
      (extractMode !== 'html-next-data')
    const userAgent = nonEmptyString(params.user_agent ?? params.userAgent)
    const initialLimit = parseInitialLimit(params.initial_limit ?? params.initialLimit)

    const extractConfig: CatalogExtractConfig = {
      extractMode,
      ...(itemsPath ? { itemsPath } : {}),
      ...(jsonPath ? { jsonPath } : {}),
      ...(idField ? { idField } : {}),
      ...(attrName ? { attrName } : {}),
      ...(itemRegex ? { itemRegex } : {}),
      ...(hrefPrefix ? { hrefPrefix } : {}),
      ...(pathPrefix ? { pathPrefix } : {}),
      ...(titleSuffixRegex ? { titleSuffixRegex } : {}),
      normalizeKey,
      ...(excludeValues ? { excludeValues } : {}),
      ...(urlTemplate ? { urlTemplate } : {}),
      ...(publishedField ? { publishedField } : {}),
      ...(summaryField ? { summaryField } : {}),
    }

    const fetchOpts: CatalogFetchOptions = {
      ...(userAgent ? { userAgent } : {}),
      ...(extractMode !== 'json' ? { accept: CATALOG_HTML_ACCEPT_HEADER } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    }
    const rawText =
      Object.keys(fetchOpts).length > 0 ? await this.fetchDoc(url, fetchOpts) : await this.fetchDoc(url)

    let records: unknown[]
    let perRecordJsonPath: string | undefined
    try {
      const extracted = await extractCatalogRecordsFromText(rawText, extractConfig, {
        baseUrl: url,
        fetchText: async (secondaryUrl) => {
          const secondaryOpts: CatalogFetchOptions = {
            ...(userAgent ? { userAgent } : {}),
            ...(ctx?.signal ? { signal: ctx.signal } : {}),
          }
          return Object.keys(secondaryOpts).length > 0
            ? await this.fetchDoc(secondaryUrl, secondaryOpts)
            : await this.fetchDoc(secondaryUrl)
        },
        ...(userAgent ? { userAgent } : {}),
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
      })
      records = extracted.records
      perRecordJsonPath = extracted.perRecordJsonPath
    } catch (e) {
      throw new Error(
        `[catalog-diff] ${url}: ${extractMode === 'json' ? 'invalid JSON response' : `extract(${extractMode}) failed`} (${e instanceof Error ? e.message : String(e)})`,
      )
    }

    const keyFn = makeKeyFn(idField, normalizeKey, ignoreFields)
    const title = deriveFeedTitle(url)
    const itemMapOpts = {
      ...(ignoreFields ? { ignoreFields } : {}),
      ...(publishedField ? { publishedField } : {}),
      ...(summaryField ? { summaryField } : {}),
    }

    // Ad-hoc previews / disk-mode reads must never mutate the scheduled diff baseline or write disk.
    if (ctx?.readOnly === true) {
      const recent = selectRecentRecords(records, initialLimit, publishedField)
      return {
        items: recent.map((rec) => toCatalogItem(rec, keyFn(rec), 'initial', itemMapOpts)),
        title,
      }
    }

    const snapKey = monitorSnapshotKey(url, jsonPath, idField, extractConfig)
    const previous = this.loadSnapshot(snapKey)

    if (previous === null) {
      this.saveSnapshot(snapKey, records)
      const recent = selectRecentRecords(records, initialLimit, publishedField)
      return {
        items: recent.map((rec) => toCatalogItem(rec, keyFn(rec), 'initial', itemMapOpts)),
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
        item: toCatalogItem(rec, keyFn(rec), 'added', itemMapOpts),
        ts: extractRecordTimestampMs(rec, publishedField) ?? 0,
      })
    }
    if (emitOnModify) {
      for (const upd of diff.updated as CatalogDiffUpdate[]) {
        emitted.push({
          item: toCatalogItem(upd.after, upd.key, 'updated', {
            ...itemMapOpts,
            changedFields: upd.changedFields,
          }),
          ts: extractRecordTimestampMs(upd.after, publishedField) ?? 0,
        })
      }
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
      if (isPlainObject(parsed) && Array.isArray(parsed.records)) {
        this.snapshots.set(key, parsed.records)
        return parsed.records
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
    const serialized = JSON.stringify(records)
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(tmpPath, serialized, 'utf8')
      renameSync(tmpPath, filePath)
    } catch {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath)
      } catch {
        /* ignore cleanup error */
      }
      try {
        mkdirSync(dirname(filePath), { recursive: true })
        writeFileSync(filePath, serialized, 'utf8')
      } catch {
        /* best-effort persistence; in-memory snapshot remains authoritative for this run */
      }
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
      headers: { Accept: opts.accept ?? CATALOG_ACCEPT_HEADER },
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

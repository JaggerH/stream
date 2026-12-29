import Database from 'better-sqlite3'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { safeFetchResponse } from '../../adapters/safe-fetch.ts'
import { htmlToMarkdown } from '../../content/article-text.ts'
import { extractArticleFromHtml } from '../../content/extract.ts'
import { KnowledgeMiddlewareStore } from '../../knowledge/index.ts'
import type { JsonSchema } from '../../knowledge/schema-validator.ts'
import type { WebhookFetch } from '../../webhooks/index.ts'
import { isPlainObject, nonEmptyString, sha256Hex, shortHash } from '../internal.ts'
import type { CredibilityTier, RawSignal } from '../raw-signal.ts'
import {
  catalogDiffToRawSignals,
  catalogRecordKey,
  diffCatalogRecords,
  type CatalogDiffOptions,
} from './catalog-diff.ts'
import { parseChangeDetectionWebhook } from './changedetection-adapter.ts'
import {
  extractCatalogRecordsFromText,
  normalizeCatalogKey,
  type CatalogExtractMode,
  type CatalogNormalizeKeyMode,
} from './extract.ts'

export type SafeFetchResponseFn = typeof safeFetchResponse

export interface CatalogDiffMonitorConfig {
  id: string
  url: string
  schemaId: string
  label?: string
  idField?: string
  jsonPath?: string
  extractMode?: CatalogExtractMode
  itemsPath?: string
  attrName?: string
  itemRegex?: string
  hrefPrefix?: string
  pathPrefix?: string
  titleSuffixRegex?: string
  normalizeKey?: CatalogNormalizeKeyMode
  excludeValues?: string[]
  urlTemplate?: string
  publishedField?: string
  summaryField?: string
  ignoreFields?: string[]
  /** Emit modified existing records on subsequent ticks. Defaults to `false` for `html-next-data`, `true` otherwise. */
  emitOnModify?: boolean
  userAgent?: string
  headers?: Record<string, string>
  emitWebhook?: boolean
  sourceId?: string
  credibilityTier?: CredibilityTier
  campTag?: string
}

export type CatalogMonitorConfig = CatalogDiffMonitorConfig

export interface PageDiffMonitorConfig {
  id: string
  url: string
  schemaId: string
  title?: string
  userAgent?: string
  headers?: Record<string, string>
  emitWebhook?: boolean
  sourceId?: string
  credibilityTier?: CredibilityTier
  campTag?: string
}

export interface DiffMonitorRuntimeOptions {
  dataDir: string
  knowledge?: KnowledgeMiddlewareStore
  fetchResponse?: SafeFetchResponseFn
  webhookFetch?: WebhookFetch
  allowPrivateHosts?: boolean
  now?: () => string
  dryRun?: boolean
}

export type DiffMonitorStatus = 'baseline_initialized' | 'unchanged' | 'changed' | 'error'

export interface CatalogDiffMonitorResult {
  id: string
  url: string
  schemaId: string
  sourceId: string
  status: DiffMonitorStatus
  isBaseline?: boolean
  totalRecords: number
  added: number
  removed: number
  modified: number
  unchanged: number
  recordsWritten: number
  webhooksDispatched: number
  snapshotPath: string
  addedRecords?: unknown[]
  signals?: RawSignal[]
  error?: string
}

export interface PageDiffMonitorResult {
  id: string
  url: string
  schemaId: string
  sourceId: string
  status: DiffMonitorStatus
  contentHash: string | null
  previousHash: string | null
  addedLines: number
  removedLines: number
  diffSummary?: string
  recordsWritten: number
  webhooksDispatched: number
  snapshotPath: string
  signal?: RawSignal
  error?: string
}

const CATALOG_DIFF_DEFAULT_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['signalId', 'monitorId', 'action', 'recordKey', 'observedAt'],
  properties: {
    signalId: { type: 'string' },
    monitorId: { type: 'string' },
    sourceId: { type: 'string' },
    action: { type: 'string' },
    recordKey: { type: 'string' },
    title: { type: 'string' },
    canonicalUrl: { type: 'string' },
    bodyText: { type: 'string' },
    changedFields: { type: 'array', items: { type: 'string' } },
    publishedAt: { type: 'string' },
    observedAt: { type: 'string' },
  },
  additionalProperties: true,
}

const PAGE_DIFF_DEFAULT_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['signalId', 'monitorId', 'url', 'contentHash', 'observedAt'],
  properties: {
    signalId: { type: 'string' },
    monitorId: { type: 'string' },
    sourceId: { type: 'string' },
    title: { type: 'string' },
    url: { type: 'string' },
    previousHash: { type: 'string' },
    contentHash: { type: 'string' },
    addedLines: { type: 'number' },
    removedLines: { type: 'number' },
    diff: { type: 'string' },
    diffAdded: { type: 'string' },
    diffRemoved: { type: 'string' },
    bodyText: { type: 'string' },
    publishedAt: { type: 'string' },
    observedAt: { type: 'string' },
  },
  additionalProperties: true,
}

function safeMonitorSegment(id: string): string {
  const trimmed = id.trim()
  if (!trimmed) throw new Error('Monitor id must be a non-empty string')
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '')
  if (cleaned && cleaned === trimmed && cleaned.length <= 80 && !cleaned.includes('..')) {
    return cleaned
  }
  const base = (cleaned || 'monitor').slice(0, 60)
  return `${base}-${shortHash(trimmed, 8)}`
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

function makeKeyFn(
  idField: string | undefined,
  normalizeKey: CatalogNormalizeKeyMode | undefined,
): ((record: unknown) => string) | undefined {
  const field = nonEmptyString(idField)
  const normMode: CatalogNormalizeKeyMode = normalizeKey ?? 'exact'
  if (!field && normMode === 'exact') return undefined
  return (record: unknown): string => {
    let raw: string | undefined
    if (field) {
      const val = readNestedField(record, field)
      if (typeof val === 'string' && val.trim()) raw = val.trim()
      else if (typeof val === 'number' && Number.isFinite(val)) raw = String(val)
    }
    const base = raw ?? catalogRecordKey(record)
    return normalizeCatalogKey(base, normMode)
  }
}

function withKnowledge<T>(
  options: DiffMonitorRuntimeOptions,
  fn: (knowledge: KnowledgeMiddlewareStore) => Promise<T>,
): Promise<T> {
  if (options.knowledge) return fn(options.knowledge)
  const dbPath = join(options.dataDir, 'knowledge.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  const knowledge = new KnowledgeMiddlewareStore(db, {
    ...(options.allowPrivateHosts !== undefined ? { allowPrivateHosts: options.allowPrivateHosts } : {}),
    ...(options.webhookFetch ? { fetch: options.webhookFetch } : {}),
  })
  return fn(knowledge).finally(() => {
    db.close()
  })
}

function ensureMonitorSchema(
  knowledge: KnowledgeMiddlewareStore,
  schemaId: string,
  name: string,
  description: string,
  jsonSchema: JsonSchema,
): string {
  const existing = knowledge.schemas.getSchema(schemaId)
  if (existing) return existing.primaryKey
  const registered = knowledge.schemas.registerSchema({
    schemaId,
    name,
    description,
    primaryKey: 'signalId',
    updatePolicy: 'upsert',
    jsonSchema,
  })
  return registered.primaryKey
}

function writeSnapshotFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

function readPreviousCatalogRecords(snapshotPath: string): unknown[] | null {
  if (!existsSync(snapshotPath)) return null
  const raw = readFileSync(snapshotPath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (Array.isArray(parsed)) return parsed
  if (isPlainObject(parsed) && Array.isArray(parsed.records)) return parsed.records
  return []
}

/**
 * Poll a JSON catalog endpoint, compare against the persisted baseline snapshot at
 * `<dataDir>/monitors/catalog/<id>.json`, and persist only real additions/removals/modifications
 * into `knowledge.db` (initializing a silent baseline on the very first run).
 */
export async function runCatalogDiffMonitor(
  config: CatalogDiffMonitorConfig,
  options: DiffMonitorRuntimeOptions,
): Promise<CatalogDiffMonitorResult> {
  const id = nonEmptyString(config?.id)
  const url = nonEmptyString(config?.url)
  const schemaId = nonEmptyString(config?.schemaId)
  if (!id || !url || !schemaId) {
    throw new Error('runCatalogDiffMonitor requires non-empty id, url, and schemaId')
  }

  const sourceId = nonEmptyString(config.sourceId) ?? `catalog-diff:${id}`
  const snapshotPath = join(options.dataDir, 'monitors', 'catalog', `${safeMonitorSegment(id)}.json`)
  const fetchImpl = options.fetchResponse ?? safeFetchResponse
  const nowIso = (options.now ?? (() => new Date().toISOString()))()
  const dryRun = options.dryRun === true

  const extractMode = config.extractMode ?? 'json'
  const requestHeaders: Record<string, string> | undefined =
    extractMode === 'json'
      ? config.headers
      : {
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          ...(config.headers ?? {}),
        }

  let res: Response | null
  try {
    res = await fetchImpl(url, {
      maxBytes: 20_000_000,
      timeoutMs: 20_000,
      ...(config.userAgent ? { userAgent: config.userAgent } : {}),
      ...(requestHeaders ? { headers: requestHeaders } : {}),
    })
  } catch (err) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'error',
      totalRecords: 0,
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  if (!res) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'error',
      totalRecords: 0,
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      error: `Failed to fetch catalog from ${url}`,
    }
  }

  let records: unknown[]
  let perRecordJsonPath: string | undefined
  try {
    const rawText = await res.text()
    const extracted = await extractCatalogRecordsFromText(rawText, config, {
      baseUrl: res.url || url,
      fetchResponse: fetchImpl,
      timeoutMs: 20_000,
      maxBytes: 20_000_000,
      ...(config.userAgent ? { userAgent: config.userAgent } : {}),
      ...(config.headers ? { headers: config.headers } : {}),
    })
    records = extracted.records
    perRecordJsonPath = extracted.perRecordJsonPath
  } catch (err) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'error',
      totalRecords: 0,
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  const previousRecords = readPreviousCatalogRecords(snapshotPath)

  const snapshotBody = JSON.stringify(
    {
      id,
      url,
      schemaId,
      capturedAt: nowIso,
      totalRecords: records.length,
      records,
    },
    null,
    2,
  )

  if (previousRecords === null) {
    if (!dryRun) {
      writeSnapshotFile(snapshotPath, snapshotBody)
    }
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'baseline_initialized',
      isBaseline: true,
      totalRecords: records.length,
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: records.length,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
    }
  }

  const DEFAULT_NEXT_DATA_IGNORE = [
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
  ]
  const effectiveIgnoreFields =
    extractMode === 'html-next-data'
      ? [...new Set([...DEFAULT_NEXT_DATA_IGNORE, ...(config.ignoreFields ?? [])])]
      : config.ignoreFields
  const emitOnModify = config.emitOnModify ?? extractMode !== 'html-next-data'

  const keyFn = makeKeyFn(config.idField, config.normalizeKey)
  const diffOpts: CatalogDiffOptions = {
    ...(effectiveIgnoreFields?.length ? { ignoreFields: effectiveIgnoreFields } : {}),
    ...(keyFn ? { keyFn } : {}),
    ...(perRecordJsonPath ? { jsonPath: perRecordJsonPath } : {}),
  }

  const rawDiff = diffCatalogRecords(previousRecords, records, diffOpts)
  const diff = emitOnModify ? rawDiff : { ...rawDiff, updated: [] }
  const added = diff.added.length
  const removed = diff.removed.length
  const modified = diff.updated.length

  if (added === 0 && removed === 0 && modified === 0) {
    if (!dryRun && rawDiff.updated.length > 0) {
      writeSnapshotFile(snapshotPath, snapshotBody)
    }
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'unchanged',
      totalRecords: records.length,
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: diff.unchangedCount,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
    }
  }

  const signals = catalogDiffToRawSignals(sourceId, diff, {
    ingestedAt: nowIso,
    targetSchema: schemaId,
    ...(config.credibilityTier !== undefined ? { credibilityTier: config.credibilityTier } : {}),
    ...(config.campTag ? { campTag: config.campTag } : {}),
  })

  if (dryRun) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'changed',
      isBaseline: false,
      totalRecords: records.length,
      added,
      removed,
      modified,
      unchanged: diff.unchangedCount,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      addedRecords: diff.added,
      signals,
    }
  }

  const { recordsWritten, webhooksDispatched } = await withKnowledge(options, async (knowledge) => {
    const primaryKeyField = ensureMonitorSchema(
      knowledge,
      schemaId,
      `Catalog Diff: ${id}`,
      `Structured catalog diff events for monitor ${id}`,
      CATALOG_DIFF_DEFAULT_JSON_SCHEMA,
    )

    const items = signals.map((sig) => {
      const payloadRec = (sig.rawPayload ?? {}) as Record<string, unknown>
      const recordKey = String(payloadRec.recordKey ?? sig.signalId)
      const record: Record<string, unknown> = {
        signalId: sig.signalId,
        monitorId: id,
        sourceId,
        action: String(payloadRec.action ?? 'updated'),
        recordKey,
        title: sig.title ?? recordKey,
        ...(sig.canonicalUrl ? { canonicalUrl: sig.canonicalUrl } : {}),
        bodyText: sig.bodyText,
        ...(Array.isArray(payloadRec.changedFields) ? { changedFields: payloadRec.changedFields } : {}),
        ...(payloadRec.before !== undefined ? { before: payloadRec.before } : {}),
        ...(payloadRec.after !== undefined ? { after: payloadRec.after } : {}),
        publishedAt: sig.publishedAt,
        observedAt: nowIso,
      }
      if (record[primaryKeyField] === undefined) {
        record[primaryKeyField] = primaryKeyField === 'recordKey' ? recordKey : sig.signalId
      }
      return record
    })

    const writeResult = knowledge.schemas.writeRecords(schemaId, items, {
      sourceId,
      observedAt: nowIso,
    })
    const written = writeResult.inserted + writeResult.updated + writeResult.versioned

    let dispatched = 0
    if (config.emitWebhook) {
      const dispatchRes = await knowledge.webhooks.dispatcher.dispatchEvent({
        eventType: 'records.changed',
        schemaId,
        sourceId,
        ...(config.campTag ? { campTag: config.campTag } : {}),
        items,
      })
      dispatched = dispatchRes.deliveries.length
    }

    return { recordsWritten: written, webhooksDispatched: dispatched }
  })

  writeSnapshotFile(snapshotPath, snapshotBody)

  return {
    id,
    url,
    schemaId,
    sourceId,
    status: 'changed',
    isBaseline: false,
    totalRecords: records.length,
    added,
    removed,
    modified,
    unchanged: diff.unchangedCount,
    recordsWritten,
    webhooksDispatched,
    snapshotPath,
    addedRecords: diff.added,
    signals,
  }
}

// ─── HTML Page Diff Monitor ──────────────────────────────────────────────────

function normalizePageMarkdown(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .join('\n')
}

interface LineDiffSummary {
  unified: string
  addedText: string
  removedText: string
  addedLines: number
  removedLines: number
}

/**
 * Compute a concise unified-style line diff between two normalized markdown snapshots.
 * Uses exact LCS for snapshots up to 400 lines per side and falls back to linear set-based
 * diffing for very large documents so runtime stays bounded.
 */
export function computeMarkdownLineDiff(previous: string, current: string): LineDiffSummary {
  const prevLines = previous ? previous.split('\n') : []
  const currLines = current ? current.split('\n') : []

  const ops: Array<{ kind: 'same' | 'add' | 'del'; line: string }> = []

  if (prevLines.length <= 400 && currLines.length <= 400) {
    const m = prevLines.length
    const n = currLines.length
    const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (prevLines[i] === currLines[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1
        } else {
          dp[i]![j] = dp[i + 1]![j]! >= dp[i]![j + 1]! ? dp[i + 1]![j]! : dp[i]![j + 1]!
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (prevLines[i] === currLines[j]) {
        ops.push({ kind: 'same', line: prevLines[i]! })
        i += 1
        j += 1
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ kind: 'del', line: prevLines[i]! })
        i += 1
      } else {
        ops.push({ kind: 'add', line: currLines[j]! })
        j += 1
      }
    }
    while (i < m) ops.push({ kind: 'del', line: prevLines[i++]! })
    while (j < n) ops.push({ kind: 'add', line: currLines[j++]! })
  } else {
    const prevSet = new Set(prevLines)
    const currSet = new Set(currLines)
    for (const line of prevLines) {
      if (!currSet.has(line)) ops.push({ kind: 'del', line })
    }
    for (const line of currLines) {
      if (!prevSet.has(line)) ops.push({ kind: 'add', line })
    }
  }

  const added: string[] = []
  const removed: string[] = []
  const diffLines: string[] = []

  for (const op of ops) {
    if (op.kind === 'add') {
      added.push(op.line)
      diffLines.push(`+ ${op.line}`)
    } else if (op.kind === 'del') {
      removed.push(op.line)
      diffLines.push(`- ${op.line}`)
    }
  }

  return {
    unified: diffLines.slice(0, 120).join('\n'),
    addedText: added.slice(0, 80).join('\n'),
    removedText: removed.slice(0, 80).join('\n'),
    addedLines: added.length,
    removedLines: removed.length,
  }
}

/**
 * Poll an HTML page, extract normalized Markdown via `extractArticleFromHtml` + `htmlToMarkdown`,
 * compare against `<dataDir>/monitors/pages/<id>.md`, and persist changes through
 * `parseChangeDetectionWebhook` into `knowledge.db`.
 */
export async function runPageDiffMonitor(
  config: PageDiffMonitorConfig,
  options: DiffMonitorRuntimeOptions,
): Promise<PageDiffMonitorResult> {
  const id = nonEmptyString(config?.id)
  const url = nonEmptyString(config?.url)
  const schemaId = nonEmptyString(config?.schemaId)
  if (!id || !url || !schemaId) {
    throw new Error('runPageDiffMonitor requires non-empty id, url, and schemaId')
  }

  const sourceId = nonEmptyString(config.sourceId) ?? `page-diff:${id}`
  const snapshotPath = join(options.dataDir, 'monitors', 'pages', `${safeMonitorSegment(id)}.md`)
  const fetchImpl = options.fetchResponse ?? safeFetchResponse
  const nowIso = (options.now ?? (() => new Date().toISOString()))()
  const dryRun = options.dryRun === true

  let res: Response | null
  try {
    res = await fetchImpl(url, {
      maxBytes: 5_000_000,
      timeoutMs: 20_000,
      ...(config.userAgent ? { userAgent: config.userAgent } : {}),
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*',
        ...(config.headers ?? {}),
      },
    })
  } catch (err) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'error',
      contentHash: null,
      previousHash: null,
      addedLines: 0,
      removedLines: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  if (!res) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'error',
      contentHash: null,
      previousHash: null,
      addedLines: 0,
      removedLines: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      error: `Failed to fetch HTML page from ${url}`,
    }
  }

  const html = await res.text()
  const finalUrl = res.url || url
  const extracted = extractArticleFromHtml(html, finalUrl)
  const markdownRaw = extracted?.html ? htmlToMarkdown(extracted.html) : htmlToMarkdown(html)
  const markdown = normalizePageMarkdown(markdownRaw)
  const contentHash = sha256Hex(markdown)

  if (!existsSync(snapshotPath)) {
    if (!dryRun) {
      writeSnapshotFile(snapshotPath, markdown)
    }
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'baseline_initialized',
      contentHash,
      previousHash: null,
      addedLines: 0,
      removedLines: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
    }
  }

  const previousMarkdown = normalizePageMarkdown(readFileSync(snapshotPath, 'utf8'))
  const previousHash = sha256Hex(previousMarkdown)

  if (previousHash === contentHash) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'unchanged',
      contentHash,
      previousHash,
      addedLines: 0,
      removedLines: 0,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
    }
  }

  const diff = computeMarkdownLineDiff(previousMarkdown, markdown)
  const signal = parseChangeDetectionWebhook(
    {
      watch_url: finalUrl,
      watch_title: nonEmptyString(config.title) ?? extracted?.title,
      watch_uuid: id,
      current_snapshot: markdown.slice(0, 8000),
      diff: diff.unified,
      diff_added: diff.addedText,
      diff_removed: diff.removedText,
      triggered_text: diff.unified || `Page updated (${diff.addedLines} added, ${diff.removedLines} removed)`,
      ts: nowIso,
    },
    {
      sourceId,
      ingestedAt: nowIso,
      ...(config.credibilityTier !== undefined ? { credibilityTier: config.credibilityTier } : {}),
      ...(config.campTag ? { campTag: config.campTag } : {}),
      targetSchema: schemaId,
    },
  )

  if (dryRun) {
    return {
      id,
      url,
      schemaId,
      sourceId,
      status: 'changed',
      contentHash,
      previousHash,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diffSummary: diff.unified,
      recordsWritten: 0,
      webhooksDispatched: 0,
      snapshotPath,
      signal,
    }
  }

  const { recordsWritten, webhooksDispatched } = await withKnowledge(options, async (knowledge) => {
    const primaryKeyField = ensureMonitorSchema(
      knowledge,
      schemaId,
      `Page Diff: ${nonEmptyString(config.title) ?? id}`,
      `HTML page diff events for monitor ${id}`,
      PAGE_DIFF_DEFAULT_JSON_SCHEMA,
    )

    const record: Record<string, unknown> = {
      signalId: signal.signalId,
      monitorId: id,
      sourceId,
      title: signal.title ?? nonEmptyString(config.title) ?? id,
      url: signal.canonicalUrl ?? finalUrl,
      previousHash,
      contentHash,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diff: diff.unified,
      diffAdded: diff.addedText,
      diffRemoved: diff.removedText,
      bodyText: signal.bodyText,
      publishedAt: signal.publishedAt,
      observedAt: nowIso,
    }
    if (record[primaryKeyField] === undefined) {
      record[primaryKeyField] = signal.signalId
    }

    const writeResult = knowledge.schemas.writeRecords(schemaId, [record], {
      sourceId,
      signalId: signal.signalId,
      observedAt: nowIso,
    })
    const written = writeResult.inserted + writeResult.updated + writeResult.versioned

    let dispatched = 0
    if (config.emitWebhook) {
      const dispatchRes = await knowledge.webhooks.dispatcher.dispatchEvent({
        eventType: 'records.changed',
        schemaId,
        sourceId,
        ...(config.campTag ? { campTag: config.campTag } : {}),
        items: [record],
      })
      dispatched = dispatchRes.deliveries.length
    }

    return { recordsWritten: written, webhooksDispatched: dispatched }
  })

  writeSnapshotFile(snapshotPath, markdown)

  return {
    id,
    url,
    schemaId,
    sourceId,
    status: 'changed',
    contentHash,
    previousHash,
    addedLines: diff.addedLines,
    removedLines: diff.removedLines,
    diffSummary: diff.unified,
    recordsWritten,
    webhooksDispatched,
    snapshotPath,
    signal,
  }
}

import Database from 'better-sqlite3'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SafeFetchResponseFn } from './diff/poller.ts'
import {
  runCatalogDiffMonitor,
  runPageDiffMonitor,
  type CatalogDiffMonitorConfig,
  type CatalogDiffMonitorResult,
  type PageDiffMonitorConfig,
  type PageDiffMonitorResult,
} from './diff/poller.ts'
import {
  clusterSignalsWithLlm,
  detectBlindspots,
  evaluateBridging,
  isGenericBridgingSourceId,
  validateMergeGroup,
  type AttributionOptions,
  type BlindspotAlert,
  type BridgingPolicy,
  type BridgingSignal,
  type ClusterableSignal,
  type EventCluster,
  type LlmClientConfig,
} from '../intelligence/index.ts'
import {
  DEFAULT_AGGREGATOR_DOMAINS,
  detectAggregatorKind,
} from '../intelligence/attribution.ts'
import { KnowledgeMiddlewareStore, type Belief, type StoredRecord } from '../knowledge/index.ts'
import type { JsonSchema } from '../knowledge/schema-validator.ts'
import type { WebhookFetch } from '../webhooks/index.ts'
import {
  detectCrossDayContradictions,
  extractSubjectEntity,
  isPotentialContradictionPair,
} from './contradiction.ts'
import {
  GENERIC_CONSOLIDATION_TOKENS,
  isRoutineSecFiling,
} from './digest.ts'
import {
  enrichCatalogAdditions,
  PRIMARY_EVENT_CARDS_JSON_SCHEMA,
  PRIMARY_EVENT_CARDS_SCHEMA_ID,
  type CatalogAdditionInput,
} from './enrich.ts'
import {
  isPlainObject,
  nonEmptyString,
  normalizeUrlForIdentity,
  shortHash,
  slugify,
} from './internal.ts'
import { computeRawSignalId, type CredibilityTier } from './raw-signal.ts'

/**
 * Built-in Harvest -> L2-L5 middleware batch cycle (`src/middleware/cycle.ts`).
 *
 * Embeddable-engine D1 compliant: zero `process.env` reads. Every path, LLM config,
 * monitor config, and toggle is passed explicitly via `MiddlewareCycleOptions`.
 */

export interface SourceMetaEntry {
  campTag?: string
  credibilityTier?: CredibilityTier
  role?: string
}

export type SourceMetaMap = Record<string, SourceMetaEntry>

export interface SourceMetaFile {
  sources?: SourceMetaMap
  domains?: SourceMetaMap
  bridgingPolicy?: BridgingPolicy
  [streamIdOrKey: string]: SourceMetaEntry | SourceMetaMap | BridgingPolicy | undefined
}

export interface MonitorsConfig {
  catalogMonitors?: CatalogDiffMonitorConfig[]
  pageMonitors?: PageDiffMonitorConfig[]
  attributionOptions?: AttributionOptions
  bridgingPolicy?: BridgingPolicy
  namespace?: string
  channels?: string[]
  sourceMeta?: SourceMetaMap | SourceMetaFile
  domains?: SourceMetaMap
}

export interface CycleWatermark {
  lastRunAt: string
  lastItemCreatedAt?: string
  lastSeq?: number
}

export interface MiddlewareCycleOptions {
  dataDir: string
  sinceHours?: number
  llmConfig?: LlmClientConfig
  monitorsConfig?: MonitorsConfig
  attributionOptions?: AttributionOptions
  bridgingPolicy?: BridgingPolicy
  namespace?: string
  /** Optional channel IDs or labels (from `stream.db`'s `channels` table) to restrict the cycle scan. */
  channels?: string[]
  /** Optional per-source metadata (`streamId`/`sourceId` -> `{ campTag, credibilityTier, role }`, or `{ sources, domains }`). */
  sourceMeta?: SourceMetaMap | SourceMetaFile
  /** Optional URL-domain fallback metadata (`domain` -> `{ campTag, credibilityTier, role }`). */
  domains?: SourceMetaMap
  dispatchWebhooks?: boolean
  dryRun?: boolean
  maxItems?: number
  allowPrivateHosts?: boolean
  fetchResponse?: SafeFetchResponseFn
  webhookFetch?: WebhookFetch
  now?: () => string
}

export interface MiddlewareCycleReport {
  scannedItems: number
  rawItemCount: number
  clustersFormed: number
  clusterCount: number
  foldedItems: number
  foldedCount: number
  foldRate: number
  clusterMethod: 'llm' | 'deterministic'
  fallbackReason: string | null
  provenanceResolved: number
  blindspotsDetected: number
  contradictionsDetected: number
  enrichedPrimaryEvents: number
  beliefsWritten: number
  recordsWritten: number
  l5SourcesUpdated: number
  catalogMonitors: CatalogDiffMonitorResult[]
  pageMonitors: PageDiffMonitorResult[]
  webhooksDispatched: number
  warnings: string[]
  watermarkUpdated: boolean
  dryRun: boolean
  startedAt: string
  finishedAt: string
}

interface StreamMeta {
  id: string
  label?: string
  campTag?: string
  sourceId?: string
  feedUrl?: string
}

interface ResolvedSourceMetaIndex {
  bySource: Map<string, SourceMetaEntry>
  byDomain: Map<string, SourceMetaEntry>
  declaredCamps: string[]
  bridgingPolicy?: BridgingPolicy
}

interface HarvestedItemRecord {
  signal: ClusterableSignal
  seq?: number
  createdAt: string
}

const INTEL_EVENTS_SCHEMA_ID = 'intel_events'

const INTEL_EVENTS_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['clusterId', 'title', 'primarySourceId', 'signalCount', 'observedAt'],
  properties: {
    clusterId: { type: 'string' },
    title: { type: 'string' },
    summary: { type: 'string' },
    primaryUrl: { type: 'string' },
    primaryDomain: { type: 'string' },
    primarySourceId: { type: 'string' },
    attributionReason: { type: 'string' },
    matchedDomain: { type: 'string' },
    matchedPreset: { type: 'string' },
    penetratedFromAggregator: { type: 'boolean' },
    signalCount: { type: 'number' },
    echoCount: { type: 'number' },
    sources: { type: 'array', items: { type: 'string' } },
    mergeMethod: { type: 'string' },
    bridgingStatus: { type: 'string' },
    bridgingMultiplier: { type: 'number' },
    isBlindspot: { type: 'boolean' },
    campTag: { type: 'string' },
    credibilityTier: { type: 'number' },
    firstSeenAt: { type: 'string' },
    publishedAt: { type: 'string' },
    observedAt: { type: 'string' },
  },
  additionalProperties: true,
}

function isGenericSourceId(raw: string | undefined): boolean {
  return isGenericBridgingSourceId(raw)
}

function stripHtmlBasic(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return stripHtmlBasic(raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' '))
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function pickEarliestIso(candidates: ReadonlyArray<unknown>): string | undefined {
  let bestIso: string | undefined
  let bestMs = Number.POSITIVE_INFINITY
  for (const raw of candidates) {
    const iso = nonEmptyString(raw)
    if (!iso) continue
    const ms = parseIsoMs(iso)
    if (ms === null) continue
    if (ms < bestMs) {
      bestMs = ms
      bestIso = iso
    }
  }
  return bestIso
}

function normalizeHost(raw: string): string | null {
  let value = raw.trim()
  if (!value) return null
  if (value.includes('://') || value.includes('/') || value.includes(':')) {
    try {
      const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      value = parsed.hostname
    } catch {
      return null
    }
  }
  value = value.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
  if (!value || /\s/.test(value)) return null
  return value
}

function parseCredibilityTier(raw: unknown): CredibilityTier | undefined {
  if (raw === 1 || raw === 2 || raw === 3 || raw === 4) return raw
  if (typeof raw === 'string' && /^[1-4]$/.test(raw.trim())) {
    return Number(raw.trim()) as CredibilityTier
  }
  return undefined
}

function parseSourceMetaEntry(raw: unknown): SourceMetaEntry | null {
  if (!isPlainObject(raw)) return null
  const campTag = nonEmptyString(raw.campTag) ?? nonEmptyString(raw.camp_tag) ?? nonEmptyString(raw.camp)
  const credibilityTier = parseCredibilityTier(raw.credibilityTier ?? raw.credibility_tier)
  const role = nonEmptyString(raw.role)
  if (!campTag && credibilityTier === undefined && !role) return null
  return {
    ...(campTag ? { campTag } : {}),
    ...(credibilityTier !== undefined ? { credibilityTier } : {}),
    ...(role ? { role } : {}),
  }
}

function mergeSourceMetaEntry(base: SourceMetaEntry | undefined, override: SourceMetaEntry | undefined): SourceMetaEntry {
  const campTag = override?.campTag ?? base?.campTag
  const credibilityTier = override?.credibilityTier ?? base?.credibilityTier
  const role = override?.role ?? base?.role
  return {
    ...(campTag ? { campTag } : {}),
    ...(credibilityTier !== undefined ? { credibilityTier } : {}),
    ...(role ? { role } : {}),
  }
}

function ingestSourceMetaLayer(
  layer: SourceMetaMap | SourceMetaFile | undefined,
  bySource: Map<string, SourceMetaEntry>,
  byDomain: Map<string, SourceMetaEntry>,
  policyOut: { value?: BridgingPolicy },
): void {
  if (!layer || !isPlainObject(layer)) return

  if (isPlainObject(layer.bridgingPolicy)) {
    policyOut.value = { ...(policyOut.value ?? {}), ...(layer.bridgingPolicy as BridgingPolicy) }
  }

  const rawSources = layer.sources
  const hasNestedSources = isPlainObject(rawSources) && parseSourceMetaEntry(rawSources) === null
  if (hasNestedSources) {
    for (const [key, val] of Object.entries(rawSources as Record<string, unknown>)) {
      const id = key.trim()
      const entry = parseSourceMetaEntry(val)
      if (id && entry) bySource.set(id, mergeSourceMetaEntry(bySource.get(id), entry))
    }
  }

  const rawDomains = layer.domains
  const hasNestedDomains = isPlainObject(rawDomains) && parseSourceMetaEntry(rawDomains) === null
  if (hasNestedDomains) {
    for (const [key, val] of Object.entries(rawDomains as Record<string, unknown>)) {
      const host = normalizeHost(key)
      const entry = parseSourceMetaEntry(val)
      if (host && entry) byDomain.set(host, mergeSourceMetaEntry(byDomain.get(host), entry))
    }
  }

  for (const [key, val] of Object.entries(layer)) {
    if (key === 'bridgingPolicy') continue
    if (key === 'sources' && hasNestedSources) continue
    if (key === 'domains' && hasNestedDomains) continue
    const id = key.trim()
    const entry = parseSourceMetaEntry(val)
    if (id && entry) bySource.set(id, mergeSourceMetaEntry(bySource.get(id), entry))
  }
}

function buildSourceMetaIndex(
  monitorsConfig: MonitorsConfig | undefined,
  sourceMeta: SourceMetaMap | SourceMetaFile | undefined,
  domains: SourceMetaMap | undefined,
): ResolvedSourceMetaIndex {
  const bySource = new Map<string, SourceMetaEntry>()
  const byDomain = new Map<string, SourceMetaEntry>()
  const policyHolder: { value?: BridgingPolicy } = {}

  ingestSourceMetaLayer(monitorsConfig?.sourceMeta, bySource, byDomain, policyHolder)
  if (monitorsConfig?.domains && isPlainObject(monitorsConfig.domains)) {
    for (const [key, val] of Object.entries(monitorsConfig.domains)) {
      const host = normalizeHost(key)
      const entry = parseSourceMetaEntry(val)
      if (host && entry) byDomain.set(host, mergeSourceMetaEntry(byDomain.get(host), entry))
    }
  }

  ingestSourceMetaLayer(sourceMeta, bySource, byDomain, policyHolder)
  if (domains && isPlainObject(domains)) {
    for (const [key, val] of Object.entries(domains)) {
      const host = normalizeHost(key)
      const entry = parseSourceMetaEntry(val)
      if (host && entry) byDomain.set(host, mergeSourceMetaEntry(byDomain.get(host), entry))
    }
  }

  const declaredCamps: string[] = []
  const seenCamps = new Set<string>()
  const collectCamp = (entry: SourceMetaEntry): void => {
    if (entry.campTag && !seenCamps.has(entry.campTag)) {
      seenCamps.add(entry.campTag)
      declaredCamps.push(entry.campTag)
    }
  }
  for (const entry of bySource.values()) collectCamp(entry)
  for (const entry of byDomain.values()) collectCamp(entry)

  return {
    bySource,
    byDomain,
    declaredCamps,
    ...(policyHolder.value ? { bridgingPolicy: policyHolder.value } : {}),
  }
}

function lookupDomainMeta(
  byDomain: ReadonlyMap<string, SourceMetaEntry>,
  url: string | undefined,
): SourceMetaEntry | undefined {
  if (!url || byDomain.size === 0) return undefined
  const host = normalizeHost(url)
  if (!host) return undefined
  const exact = byDomain.get(host)
  if (exact) return exact
  let bestDomain = ''
  let bestEntry: SourceMetaEntry | undefined
  for (const [domain, entry] of byDomain.entries()) {
    if (host.endsWith(`.${domain}`) && domain.length > bestDomain.length) {
      bestDomain = domain
      bestEntry = entry
    }
  }
  return bestEntry
}

function lookupSourceMeta(
  index: ResolvedSourceMetaIndex,
  streamId: string | undefined,
  sourceId: string | undefined,
  url: string | undefined,
): { exact?: SourceMetaEntry; domain?: SourceMetaEntry } {
  const byStream = streamId ? index.bySource.get(streamId) : undefined
  const bySrc = sourceId ? index.bySource.get(sourceId) : undefined
  const exact = byStream || bySrc ? mergeSourceMetaEntry(bySrc, byStream) : undefined
  const domain = lookupDomainMeta(index.byDomain, url)
  return {
    ...(exact ? { exact } : {}),
    ...(domain ? { domain } : {}),
  }
}

function normalizeChannelFilter(channels: readonly string[] | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of channels ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function resolveWatermarkPath(dataDir: string, namespace: string, channels: readonly string[]): string {
  if (namespace === 'default' && channels.length === 0) {
    return join(dataDir, 'monitors', 'cycle-watermark.json')
  }
  const sortedChannels = [...channels].map((c) => c.toLowerCase()).sort()
  const scopeKey = `${namespace}\u0000${sortedChannels.join('\u0000')}`
  const parts: string[] = []
  if (namespace !== 'default') parts.push(`ns-${slugify(namespace, 'ns').slice(0, 32)}`)
  if (sortedChannels.length > 0) {
    parts.push(`ch-${slugify(sortedChannels.join('_'), 'ch').slice(0, 40)}`)
  }
  return join(dataDir, 'monitors', `cycle-watermark.${parts.join('.')}-${shortHash(scopeKey, 8)}.json`)
}

function resolveChannelStreamIds(
  streamDbPath: string,
  requestedChannels: readonly string[],
  warnings: string[],
): Set<string> {
  const allowed = new Set<string>()
  if (!existsSync(streamDbPath)) {
    warnings.push(`Cannot resolve channels (${requestedChannels.join(', ')}): ${streamDbPath} not found`)
    return allowed
  }

  let db: Database.Database | null = null
  try {
    db = new Database(streamDbPath, { readonly: true, fileMustExist: true })
    const tables = listTables(db)
    if (!tables.has('channels')) {
      warnings.push(`Cannot resolve channels (${requestedChannels.join(', ')}): no channels table in ${streamDbPath}`)
      return allowed
    }
    const cols = listColumns(db, 'channels')
    if (!cols.has('id') || !cols.has('stream_ids')) {
      warnings.push(`Cannot resolve channels (${requestedChannels.join(', ')}): channels table missing id/stream_ids`)
      return allowed
    }
    const selectCols = ['id', 'stream_ids']
    if (cols.has('label')) selectCols.push('label')

    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM channels`).all() as Array<Record<string, unknown>>
    for (const req of requestedChannels) {
      const reqLower = req.toLowerCase()
      const matched = rows.filter((row) => {
        const id = nonEmptyString(row.id)
        const label = nonEmptyString(row.label)
        return (
          id === req ||
          label === req ||
          id?.toLowerCase() === reqLower ||
          label?.toLowerCase() === reqLower
        )
      })
      if (matched.length === 0) {
        warnings.push(`Channel "${req}" not found in ${streamDbPath}`)
        continue
      }
      for (const row of matched) {
        if (typeof row.stream_ids !== 'string' || !row.stream_ids.trim()) continue
        try {
          const decoded: unknown = JSON.parse(row.stream_ids)
          if (Array.isArray(decoded)) {
            for (const sid of decoded) {
              const s = nonEmptyString(sid)
              if (s) allowed.add(s)
            }
          }
        } catch {
          warnings.push(`Channel "${nonEmptyString(row.id) ?? req}" has malformed stream_ids JSON`)
        }
      }
    }
  } catch (err) {
    warnings.push(`Could not read channels from ${streamDbPath}: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    db?.close()
  }

  return allowed
}

function extractUrlsFromRawText(raw: string): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  const push = (u: string): void => {
    const cleaned = u.trim().replace(/[)\]}>.,;:'"`]+$/g, '')
    if (!cleaned || seen.has(cleaned)) return
    seen.add(cleaned)
    urls.push(cleaned)
  }
  for (const m of raw.matchAll(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    const href = m[1] ?? m[2]
    if (href && /^https?:\/\//i.test(href.trim())) push(href)
  }
  for (const m of raw.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    if (m[0]) push(m[0])
  }
  return urls
}

function readWatermark(watermarkPath: string, warnings: string[]): CycleWatermark | null {
  if (!existsSync(watermarkPath)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(watermarkPath, 'utf8'))
    if (!isPlainObject(parsed)) return null
    const lastRunAt = nonEmptyString(parsed.lastRunAt)
    if (!lastRunAt || parseIsoMs(lastRunAt) === null) return null
    const lastItemCreatedAt = nonEmptyString(parsed.lastItemCreatedAt)
    const lastSeq = typeof parsed.lastSeq === 'number' && Number.isFinite(parsed.lastSeq) ? parsed.lastSeq : undefined
    return {
      lastRunAt,
      ...(lastItemCreatedAt ? { lastItemCreatedAt } : {}),
      ...(lastSeq !== undefined ? { lastSeq } : {}),
    }
  } catch (err) {
    warnings.push(`Failed to read cycle watermark (${watermarkPath}): ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

function writeWatermark(watermarkPath: string, watermark: CycleWatermark): void {
  mkdirSync(dirname(watermarkPath), { recursive: true })
  writeFileSync(watermarkPath, `${JSON.stringify(watermark, null, 2)}\n`, 'utf8')
}

function listTables(db: Database.Database): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function listColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function loadStreamMetadata(streamDbPath: string, warnings: string[]): Map<string, StreamMeta> {
  const map = new Map<string, StreamMeta>()
  if (!existsSync(streamDbPath)) return map

  let db: Database.Database | null = null
  try {
    db = new Database(streamDbPath, { readonly: true, fileMustExist: true })
    const tables = listTables(db)
    if (!tables.has('streams')) return map
    const cols = listColumns(db, 'streams')
    if (!cols.has('id')) return map

    const selectCols = ['id']
    for (const c of ['label', 'name', 'options', 'members', 'camp_tag', 'source_id']) {
      if (cols.has(c)) selectCols.push(c)
    }

    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM streams`).all() as Array<Record<string, unknown>>
    for (const row of rows) {
      const id = nonEmptyString(row.id)
      if (!id) continue
      let campTag = nonEmptyString(row.camp_tag)
      let sourceId = nonEmptyString(row.source_id)
      let feedUrl: string | undefined
      if (typeof row.options === 'string' && row.options.trim()) {
        try {
          const opts = JSON.parse(row.options) as Record<string, unknown>
          if (!campTag) {
            campTag = nonEmptyString(opts.campTag) ?? nonEmptyString(opts.camp_tag) ?? nonEmptyString(opts.camp)
          }
          if (!sourceId) {
            sourceId = nonEmptyString(opts.sourceId) ?? nonEmptyString(opts.source_id)
          }
        } catch {
          // ignore malformed options JSON
        }
      }
      if (typeof row.members === 'string' && row.members.trim()) {
        try {
          const members = JSON.parse(row.members) as unknown
          if (Array.isArray(members)) {
            for (const m of members) {
              if (!isPlainObject(m) || !isPlainObject(m.params)) continue
              const u = nonEmptyString(m.params.url)
              if (u) {
                feedUrl = u
                break
              }
            }
          }
        } catch {
          // ignore malformed members JSON
        }
      }
      const label = nonEmptyString(row.label) ?? nonEmptyString(row.name)
      map.set(id, {
        id,
        ...(label ? { label } : {}),
        ...(campTag ? { campTag } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(feedUrl ? { feedUrl } : {}),
      })
    }
  } catch (err) {
    warnings.push(`Could not read streams metadata from ${streamDbPath}: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    db?.close()
  }

  return map
}

function resolveItemSourceId(
  rowStreamId: string | undefined,
  rowSourceId: string | undefined,
  parsedSourceId: string | undefined,
  streamMeta: StreamMeta | undefined,
  canonicalUrl?: string,
): string {
  const explicitStreamMeta =
    streamMeta?.sourceId && !isGenericSourceId(streamMeta.sourceId) ? streamMeta.sourceId : undefined
  const explicitParsed = parsedSourceId && !isGenericSourceId(parsedSourceId) ? parsedSourceId : undefined
  const explicitRow = rowSourceId && !isGenericSourceId(rowSourceId) ? rowSourceId : undefined
  const explicitStreamId = rowStreamId && !isGenericSourceId(rowStreamId) ? rowStreamId : undefined
  const hostFallback = canonicalUrl ? normalizeHost(canonicalUrl) ?? undefined : undefined
  return (
    explicitStreamMeta ??
    explicitParsed ??
    explicitRow ??
    explicitStreamId ??
    hostFallback ??
    parsedSourceId ??
    rowSourceId ??
    'stream:unknown'
  )
}

function readItemsFromSqlite(
  dbPath: string,
  streamMetaMap: Map<string, StreamMeta>,
  sourceMetaIndex: ResolvedSourceMetaIndex,
  allowedStreamIds: ReadonlySet<string> | undefined,
  aggregatorDomains: readonly string[],
  cutoffMs: number,
  strictCutoff: boolean,
  watermarkSeq: number | undefined,
  maxItems: number,
  nowIso: string,
  warnings: string[],
): HarvestedItemRecord[] {
  if (!existsSync(dbPath)) return []
  if (allowedStreamIds !== undefined && allowedStreamIds.size === 0) return []
  if (maxItems <= 0) return []

  let db: Database.Database | null = null
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const tables = listTables(db)
    const tableName = tables.has('items') ? 'items' : tables.has('harvested_items') ? 'harvested_items' : null
    if (!tableName) return []

    const cols = listColumns(db, tableName)
    const orderClause = cols.has('seq')
      ? 'ORDER BY seq DESC'
      : cols.has('created_at')
        ? 'ORDER BY created_at DESC'
        : cols.has('fetched_at')
          ? 'ORDER BY fetched_at DESC'
          : ''

    const limit = Math.max(maxItems * 2, 1000)
    let rows: Array<Record<string, unknown>>
    if (allowedStreamIds !== undefined && cols.has('stream_id') && allowedStreamIds.size <= 500) {
      const streamList = [...allowedStreamIds]
      const placeholders = streamList.map(() => '?').join(', ')
      rows = db
        .prepare(`SELECT * FROM ${tableName} WHERE stream_id IN (${placeholders}) ${orderClause} LIMIT ?`)
        .all(...streamList, limit) as Array<Record<string, unknown>>
    } else {
      rows = db.prepare(`SELECT * FROM ${tableName} ${orderClause} LIMIT ?`).all(limit) as Array<
        Record<string, unknown>
      >
    }

    const results: HarvestedItemRecord[] = []
    for (const row of rows) {
      const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? row.seq : undefined
      let parsed: Record<string, unknown> | null = null
      if (typeof row.json === 'string' && row.json.trim()) {
        try {
          const decoded: unknown = JSON.parse(row.json)
          if (isPlainObject(decoded)) parsed = decoded
        } catch {
          warnings.push(`Skipped row with malformed JSON in ${dbPath}`)
          continue
        }
      }

      // Skip items already folded/muted by the deterministic ad-filter.
      if (parsed && isPlainObject(parsed.muted) && parsed.muted.rule) {
        continue
      }

      const rowStreamId = nonEmptyString(row.stream_id) ?? nonEmptyString(parsed?.stream_id)
      if (allowedStreamIds !== undefined && (!rowStreamId || !allowedStreamIds.has(rowStreamId))) {
        continue
      }

      const createdAtRaw =
        nonEmptyString(row.created_at) ??
        nonEmptyString(row.ingested_at) ??
        nonEmptyString(row.fetched_at) ??
        nonEmptyString(parsed?.fetched_at) ??
        nonEmptyString(row.timestamp) ??
        nonEmptyString(row.published_at) ??
        nonEmptyString(parsed?.timestamp) ??
        nowIso

      const firstSeenAt =
        pickEarliestIso([
          parsed?.fetched_at,
          row.created_at,
          row.ingested_at,
          row.fetched_at,
        ]) ?? createdAtRaw

      const createdMs = parseIsoMs(createdAtRaw)
      if (watermarkSeq !== undefined && seq !== undefined) {
        if (seq <= watermarkSeq) continue
      } else if (createdMs !== null) {
        if (strictCutoff ? createdMs <= cutoffMs : createdMs < cutoffMs) continue
      }

      const rowSourceId = nonEmptyString(row.source_id) ?? nonEmptyString(row.source)
      const parsedSourceId = nonEmptyString(parsed?.source_id)
      const streamMeta = rowStreamId ? streamMetaMap.get(rowStreamId) : undefined

      const contentObj = parsed && isPlainObject(parsed.content) ? parsed.content : undefined
      const rawObj = parsed && isPlainObject(parsed.raw) ? parsed.raw : undefined
      const rawTitle =
        nonEmptyString(parsed?.title) ??
        nonEmptyString(row.title) ??
        nonEmptyString(contentObj?.title)
      const title = rawTitle ? cleanText(rawTitle) : ''

      const rawBodyHtml =
        nonEmptyString(parsed?.body_html) ??
        nonEmptyString(row.body_html) ??
        nonEmptyString(rawObj?.description)
      const rawContentText = nonEmptyString(contentObj?.text)
      const rawComments = nonEmptyString(rawObj?.comments)

      const rawBody =
        nonEmptyString(parsed?.body_text) ??
        rawContentText ??
        rawBodyHtml ??
        nonEmptyString(row.body_text) ??
        nonEmptyString(row.body) ??
        nonEmptyString(row.content) ??
        nonEmptyString(row.description) ??
        nonEmptyString(row.summary) ??
        ''
      const bodyText = cleanText(rawBody)

      const rawUrl =
        nonEmptyString(parsed?.url) ??
        nonEmptyString(contentObj?.url) ??
        nonEmptyString(row.canonical_url) ??
        nonEmptyString(row.url) ??
        nonEmptyString(row.link)
      const canonicalUrl = rawUrl ? (normalizeUrlForIdentity(rawUrl) ?? rawUrl) : undefined
      const sourceId = resolveItemSourceId(rowStreamId, rowSourceId, parsedSourceId, streamMeta, canonicalUrl)

      if (!title && !bodyText && !canonicalUrl) continue

      const externalId =
        nonEmptyString(row.id) ??
        nonEmptyString(row.item_id) ??
        nonEmptyString(row.signal_id) ??
        nonEmptyString(parsed?.id) ??
        canonicalUrl ??
        `${title}|${createdAtRaw}`

      const signalId = computeRawSignalId(sourceId, externalId)
      const publishedAt =
        nonEmptyString(parsed?.timestamp) ??
        nonEmptyString(row.published_at) ??
        nonEmptyString(row.timestamp) ??
        createdAtRaw
      const author = nonEmptyString(parsed?.author) ?? nonEmptyString(row.author)

      const metaMatch = lookupSourceMeta(sourceMetaIndex, rowStreamId, sourceId, canonicalUrl)
      const itemCampTag =
        nonEmptyString(row.camp_tag) ??
        nonEmptyString(row.camp) ??
        nonEmptyString(parsed?.campTag) ??
        nonEmptyString(parsed?.camp_tag)
      const campTag =
        metaMatch.exact?.campTag ??
        itemCampTag ??
        streamMeta?.campTag ??
        metaMatch.domain?.campTag

      const itemCredibilityTier = parseCredibilityTier(
        row.credibility_tier ?? row.credibilityTier ?? parsed?.credibilityTier ?? parsed?.credibility_tier,
      )
      const credibilityTier =
        metaMatch.exact?.credibilityTier ??
        itemCredibilityTier ??
        metaMatch.domain?.credibilityTier

      const sourceRole = metaMatch.exact?.role ?? metaMatch.domain?.role

      // Collect outbound links from raw HTML / description / comments / content.text / media / attachments
      // before HTML stripping destroys <a href="..."> attributes, so L2 aggregator penetration sees them.
      const outboundUrls: string[] = []
      const seenOutbound = new Set<string>()
      const pushOutbound = (candidate: string | undefined): void => {
        if (!candidate) return
        const trimmed = candidate.trim()
        if (!trimmed || seenOutbound.has(trimmed)) return
        seenOutbound.add(trimmed)
        outboundUrls.push(trimmed)
      }
      if (rawObj) {
        pushOutbound(nonEmptyString(rawObj.outboundUrl))
        if (Array.isArray(rawObj.outboundUrls)) {
          for (const u of rawObj.outboundUrls) pushOutbound(nonEmptyString(u))
        }
        if (Array.isArray(rawObj.outboundLinks)) {
          for (const u of rawObj.outboundLinks) pushOutbound(nonEmptyString(u))
        }
      }
      if (Array.isArray(parsed?.attachments)) {
        for (const u of parsed.attachments) pushOutbound(nonEmptyString(u))
      }
      if (Array.isArray(contentObj?.media)) {
        for (const m of contentObj.media) {
          if (!isPlainObject(m)) continue
          if (m.kind === 'link') pushOutbound(nonEmptyString(m.url))
          pushOutbound(nonEmptyString(m.page_url))
        }
      }
      for (const blob of [rawBodyHtml, nonEmptyString(rawObj?.description), rawComments, rawContentText]) {
        if (!blob) continue
        for (const u of extractUrlsFromRawText(blob)) pushOutbound(u)
      }

      // Detect aggregator origin from source role, feed subscription URL, source_route, or RSS <comments>.
      const sourceRoute = nonEmptyString(parsed?.source_route)
      let detectedAggregator =
        sourceRole && /^(?:aggregator|relay|digest)$/i.test(sourceRole)
          ? 'aggregator'
          : null
      if (!detectedAggregator) {
        for (const originUrl of [streamMeta?.feedUrl, sourceRoute, rawComments]) {
          if (!originUrl) continue
          const kind = detectAggregatorKind({ url: originUrl }, aggregatorDomains)
          if (kind) {
            detectedAggregator = kind
            break
          }
        }
      }

      const rawPayload: Record<string, unknown> = {
        ...(parsed ? { streamItemId: parsed.id, sourceRoute: parsed.source_route } : {}),
        ...(rowStreamId ? { streamId: rowStreamId } : {}),
        ...(streamMeta?.label ? { streamLabel: streamMeta.label } : {}),
        ...(streamMeta?.feedUrl ? { feedUrl: streamMeta.feedUrl } : {}),
        ...(rawComments ? { commentsUrl: rawComments } : {}),
        ...(sourceRole ? { sourceRole } : {}),
        ...(outboundUrls.length > 0 ? { outboundUrls } : {}),
      }

      const signal: ClusterableSignal = {
        signalId,
        sourceId,
        ...(title ? { title } : {}),
        bodyText,
        ...(rawBodyHtml ? { description: rawBodyHtml } : {}),
        ...(outboundUrls.length > 0 ? { outboundUrls } : {}),
        ...(detectedAggregator ? { sourceKind: detectedAggregator } : {}),
        ...(canonicalUrl ? { canonicalUrl, url: canonicalUrl } : {}),
        ...(author ? { author } : {}),
        publishedAt,
        ingestedAt: createdAtRaw,
        firstSeenAt,
        ...(campTag ? { campTag } : {}),
        ...(credibilityTier !== undefined ? { credibilityTier } : {}),
        rawPayload,
      }

      results.push({ signal, ...(seq !== undefined ? { seq } : {}), createdAt: createdAtRaw })
      if (results.length >= maxItems) break
    }

    return results.reverse()
  } catch (err) {
    warnings.push(`Could not read harvested items from ${dbPath}: ${err instanceof Error ? err.message : String(err)}`)
    return []
  } finally {
    db?.close()
  }
}

function resolveClusterFirstSeenAt(
  cluster: EventCluster<ClusterableSignal>,
  existingFirstSeenAt: string | undefined,
  nowIso: string,
): string {
  return (
    pickEarliestIso([
      existingFirstSeenAt,
      ...cluster.signals.map((s) => s.firstSeenAt ?? s.ingestedAt),
    ]) ??
    cluster.primary.firstSeenAt ??
    cluster.primary.ingestedAt ??
    nowIso
  )
}

const CROSS_CYCLE_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'it', 'its',
  'this', 'that', 'these', 'those', 'into', 'over', 'after', 'before', 'about', 'new', 'now',
  'report', 'reports', 'says', 'said', 'news', 'update', 'updates', 'announces', 'announced',
  'launches', 'launched', 'releases', 'released', 'via', 'how', 'why', 'what', 'more', 'will',
  'coverage', 'review', 'analysis', 'latest', 'today', 'official', 'can', 'may', 'see', 'sees',
  ...GENERIC_CONSOLIDATION_TOKENS,
])

const RECENT_CLUSTER_LOOKBACK_HOURS = 48
const RECENT_CLUSTER_MAX_EVENTS = 200
const BLINDSPOT_MAX_AGE_HOURS = 72

interface ActiveIntelEvent {
  clusterId: string
  record: Record<string, unknown>
  normalizedUrl?: string
  primaryDomain?: string
  primaryDomains: string[]
  entityKey?: string
  titleTokens: Set<string>
  sources: string[]
  campTags: string[]
  campCounts: Record<string, number>
  campSources: Record<string, string[]>
  signalIds: string[]
  signalCount: number
  echoCount: number
  firstSeenAt: string
  publishedAt: string
  credibilityTier?: number
  dirty: boolean
  absorbed?: boolean
}

function tokenizeForCrossCycle(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '')
    if (tok.length >= 2 && !CROSS_CYCLE_STOPWORDS.has(tok)) tokens.add(tok)
  }
  const cjkChunks = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  for (const chunk of cjkChunks) {
    if (chunk.length <= 4) tokens.add(chunk)
    for (let i = 0; i < chunk.length - 1; i += 1) {
      tokens.add(chunk.slice(i, i + 2))
    }
  }
  return tokens
}

function tokenOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { shared: number; jaccard: number } {
  if (a.size === 0 || b.size === 0) return { shared: 0, jaccard: 0 }
  let shared = 0
  for (const tok of a) {
    if (b.has(tok)) shared += 1
  }
  const union = a.size + b.size - shared
  return { shared, jaccard: union > 0 ? shared / union : 0 }
}

function normalizeEntityMatchKey(raw: string | undefined, primaryDomain?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().toLowerCase().replace(/^www\./, '')
  if (!trimmed) return undefined
  if (primaryDomain && trimmed === primaryDomain.toLowerCase().replace(/^www\./, '')) return undefined
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(trimmed)) return undefined
  if (CROSS_CYCLE_STOPWORDS.has(trimmed)) return undefined
  const norm = trimmed.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
  if (norm.length < 3 || CROSS_CYCLE_STOPWORDS.has(norm)) return undefined
  return norm
}

function isStrongCrossCycleLexicalMatch(
  tokensA: ReadonlySet<string>,
  tokensB: ReadonlySet<string>,
  entityA: string | undefined,
  entityB: string | undefined,
): { matched: boolean; shared: number; jaccard: number; sameEntity: boolean } {
  const { shared, jaccard } = tokenOverlap(tokensA, tokensB)
  const sameEntity = Boolean(entityA && entityB && entityA === entityB)
  const matched =
    (shared >= 2 && jaccard >= 0.5) ||
    (sameEntity && ((shared >= 1 && jaccard >= 0.35) || shared >= 2)) ||
    (shared >= 3 && jaccard >= 0.4)
  return { matched, shared, jaccard, sameEntity }
}

function resolveDistinctPublisherSource(
  sourceId: string | undefined,
  streamId: string | undefined,
  domainOrUrl: string | undefined,
): string {
  if (sourceId && !isGenericSourceId(sourceId)) return sourceId
  if (streamId && !isGenericSourceId(streamId)) return streamId
  const host = domainOrUrl ? normalizeHost(domainOrUrl) : null
  if (host) return host
  return sourceId ?? streamId ?? 'stream:unknown'
}

function loadRecentIntelEvents(
  knowledge: KnowledgeMiddlewareStore,
  startedMs: number,
  lookbackHours = RECENT_CLUSTER_LOOKBACK_HOURS,
  maxEvents = RECENT_CLUSTER_MAX_EVENTS,
): ActiveIntelEvent[] {
  if (!knowledge.schemas.getSchema(INTEL_EVENTS_SCHEMA_ID)) return []
  const cutoffMs = startedMs - lookbackHours * 3_600_000
  const rows: StoredRecord[] = knowledge.schemas.queryRecords(INTEL_EVENTS_SCHEMA_ID, {
    limit: maxEvents * 3,
    sortDir: 'desc',
  })

  const out: ActiveIntelEvent[] = []
  for (const row of rows) {
    const d = row.data
    const anchorMs =
      parseIsoMs(d.observedAt) ?? parseIsoMs(row.observedAt) ?? parseIsoMs(d.firstSeenAt) ?? parseIsoMs(row.updatedAt)
    if (anchorMs === null || anchorMs < cutoffMs || anchorMs > startedMs + 60_000) continue

    const clusterId = nonEmptyString(d.clusterId) ?? row.recordKey
    const title = nonEmptyString(d.title) ?? clusterId
    const primaryUrl = nonEmptyString(d.primaryUrl)
    const normalizedUrl = primaryUrl ? (normalizeUrlForIdentity(primaryUrl) ?? primaryUrl) : undefined
    const primaryDomain = nonEmptyString(d.primaryDomain) ?? (primaryUrl ? normalizeHost(primaryUrl) ?? undefined : undefined)
    const primaryDomains: string[] = []
    if (primaryDomain) primaryDomains.push(primaryDomain)
    if (Array.isArray(d.primaryDomains)) {
      for (const dom of d.primaryDomains) {
        const s = nonEmptyString(dom)
        if (s && !primaryDomains.includes(s)) primaryDomains.push(s)
      }
    }
    const primarySourceId = nonEmptyString(d.primarySourceId) ?? row.sourceId ?? 'unknown'
    const rawSources = Array.isArray(d.sources)
      ? [...new Set(d.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
      : [primarySourceId]
    const sources = rawSources.map((s) =>
      isGenericSourceId(s) && primaryDomain ? primaryDomain : s,
    )
    const dedupSources = [...new Set(sources)]
    const campTags: string[] = []
    if (nonEmptyString(d.campTag)) campTags.push(nonEmptyString(d.campTag)!)
    if (Array.isArray(d.campTags)) {
      for (const c of d.campTags) {
        const s = nonEmptyString(c)
        if (s && !campTags.includes(s)) campTags.push(s)
      }
    }
    const campCounts: Record<string, number> = {}
    if (isPlainObject(d.campCounts)) {
      for (const [k, v] of Object.entries(d.campCounts)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) campCounts[k] = v
      }
    }
    const signalCount =
      typeof d.signalCount === 'number' && Number.isFinite(d.signalCount) && d.signalCount > 0
        ? Math.floor(d.signalCount)
        : 1
    if (Object.keys(campCounts).length === 0 && campTags.length > 0) {
      if (campTags.length === 1) {
        campCounts[campTags[0]!] = signalCount
      } else {
        for (const c of campTags) campCounts[c] = 1
      }
    }
    const campSources: Record<string, string[]> = {}
    if (isPlainObject(d.campSources)) {
      for (const [camp, rawList] of Object.entries(d.campSources)) {
        if (!Array.isArray(rawList)) continue
        const list = [
          ...new Set(
            rawList
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .map((s) => (isGenericSourceId(s) && primaryDomain ? primaryDomain : s)),
          ),
        ]
        if (list.length > 0) campSources[camp] = list
      }
    }
    if (Object.keys(campSources).length === 0 && campTags.length > 0) {
      const effectivePool = dedupSources.filter((s) => !isGenericSourceId(s))
      const fallbackPool = effectivePool.length > 0 ? effectivePool : primaryDomains.length > 0 ? primaryDomains : dedupSources
      campTags.forEach((camp, idx) => {
        const chosen = fallbackPool[idx % Math.max(1, fallbackPool.length)]
        if (chosen) campSources[camp] = [chosen]
      })
    }
    const signalIds = Array.isArray(d.signalIds)
      ? [...new Set(d.signalIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
      : []
    const echoCount =
      typeof d.echoCount === 'number' && Number.isFinite(d.echoCount) && d.echoCount > 0
        ? Math.floor(d.echoCount)
        : signalCount
    const firstSeenAt = nonEmptyString(d.firstSeenAt) ?? row.observedAt
    const publishedAt = nonEmptyString(d.publishedAt) ?? firstSeenAt
    const credibilityTier = parseCredibilityTier(d.credibilityTier)
    const entity =
      nonEmptyString(d.entity) ??
      extractSubjectEntity(title, nonEmptyString(d.summary), primaryDomain)
    const entityKey = normalizeEntityMatchKey(entity, primaryDomain)

    out.push({
      clusterId,
      record: { ...d },
      ...(normalizedUrl ? { normalizedUrl } : {}),
      ...(primaryDomain ? { primaryDomain } : {}),
      primaryDomains,
      ...(entityKey ? { entityKey } : {}),
      titleTokens: tokenizeForCrossCycle(title),
      sources: dedupSources,
      campTags,
      campCounts,
      campSources,
      signalIds,
      signalCount,
      echoCount,
      firstSeenAt,
      publishedAt,
      ...(credibilityTier !== undefined ? { credibilityTier } : {}),
      dirty: false,
    })
    if (out.length >= maxEvents) break
  }
  return out
}

function buildBridgingSignalsFromActiveEvent(ev: ActiveIntelEvent): BridgingSignal[] {
  const combined: BridgingSignal[] = []
  const seenIds = new Set<string>()
  const nonGenericFallback = ev.sources.filter((s) => !isGenericSourceId(s))
  const fallbackPool =
    nonGenericFallback.length > 0
      ? nonGenericFallback
      : ev.primaryDomains.length > 0
        ? ev.primaryDomains
        : ev.sources.length > 0
          ? ev.sources
          : [nonEmptyString(ev.record.primarySourceId) ?? 'prior']

  let fallbackCursor = 0
  let syntheticIdx = 0
  for (const [camp, rawCount] of Object.entries(ev.campCounts)) {
    const count = Math.max(0, Math.floor(rawCount))
    const campSrcPool = (ev.campSources[camp] ?? []).filter((s) => !isGenericSourceId(s))
    for (let i = 0; i < count; i += 1) {
      const sigId = ev.signalIds[syntheticIdx] ?? `evt:${ev.clusterId}:${camp}:${i}`
      syntheticIdx += 1
      if (seenIds.has(sigId)) continue
      seenIds.add(sigId)
      const sourceId =
        campSrcPool.length > 0
          ? campSrcPool[i % campSrcPool.length]!
          : fallbackPool[fallbackCursor++ % fallbackPool.length]!
      const domain = ev.primaryDomains[i % Math.max(1, ev.primaryDomains.length)] ?? ev.primaryDomain
      combined.push({
        signalId: sigId,
        sourceId,
        campTag: camp,
        ...(domain ? { primaryDomain: domain } : {}),
      })
    }
  }
  return combined
}

function mergeActiveEventIntoTarget(
  target: ActiveIntelEvent,
  incoming: ActiveIntelEvent,
  bridgingPolicy: BridgingPolicy,
  mergeMethod: 'canonical_url' | 'lexical_merge' | 'llm_semantic',
  startedAt: string,
): void {
  const firstSeenAt = pickEarliestIso([target.firstSeenAt, incoming.firstSeenAt]) ?? target.firstSeenAt
  for (const sid of incoming.signalIds) {
    if (!target.signalIds.includes(sid)) target.signalIds.push(sid)
  }
  for (const src of incoming.sources) {
    const resolved = isGenericSourceId(src) && incoming.primaryDomain ? incoming.primaryDomain : src
    if (!target.sources.includes(resolved)) target.sources.push(resolved)
  }
  for (const dom of incoming.primaryDomains) {
    if (!target.primaryDomains.includes(dom)) target.primaryDomains.push(dom)
  }
  for (const camp of incoming.campTags) {
    if (!target.campTags.includes(camp)) target.campTags.push(camp)
    target.campCounts[camp] = (target.campCounts[camp] ?? 0) + Math.max(1, incoming.campCounts[camp] ?? 1)
    const incomingCampSrcs = incoming.campSources[camp] ?? []
    const list = target.campSources[camp] ?? []
    for (const src of incomingCampSrcs) {
      if (!list.includes(src)) list.push(src)
    }
    if (list.length === 0) {
      const fallback = incoming.primaryDomain ?? incoming.sources.find((s) => !isGenericSourceId(s))
      if (fallback) list.push(fallback)
    }
    if (list.length > 0) target.campSources[camp] = list
  }
  for (const tok of incoming.titleTokens) {
    target.titleTokens.add(tok)
  }

  target.signalCount = Math.max(target.signalCount + incoming.signalCount, target.signalIds.length)
  target.echoCount = Math.max(target.echoCount + incoming.echoCount, target.sources.length)
  target.firstSeenAt = firstSeenAt
  if (incoming.credibilityTier !== undefined) {
    target.credibilityTier =
      target.credibilityTier !== undefined
        ? Math.min(target.credibilityTier, incoming.credibilityTier)
        : incoming.credibilityTier
  }

  const combinedSignals = buildBridgingSignalsFromActiveEvent(target)
  const recomputedBridging = evaluateBridging(combinedSignals, bridgingPolicy)
  const effectiveMergeMethod =
    mergeMethod === 'llm_semantic'
      ? 'llm_semantic'
      : mergeMethod === 'canonical_url' && target.record.mergeMethod !== 'llm_semantic'
        ? 'canonical_url'
        : target.record.mergeMethod === 'llm_semantic'
          ? 'llm_semantic'
          : 'lexical_merge'

  target.record = {
    ...target.record,
    clusterId: target.clusterId,
    signalCount: target.signalCount,
    echoCount: target.echoCount,
    sources: [...target.sources],
    primaryDomains: [...target.primaryDomains],
    signalIds: [...target.signalIds],
    campTags: [...target.campTags],
    ...(target.campTags[0] ? { campTag: nonEmptyString(target.record.campTag) ?? target.campTags[0] } : {}),
    campCounts: { ...target.campCounts },
    campSources: { ...target.campSources },
    mergeMethod: effectiveMergeMethod,
    bridgingStatus: recomputedBridging.status,
    bridgingMultiplier: recomputedBridging.multiplier,
    isBridged: recomputedBridging.multiplier > 1,
    ...(target.credibilityTier !== undefined ? { credibilityTier: target.credibilityTier } : {}),
    firstSeenAt,
    observedAt: startedAt,
  }
  target.dirty = true
  incoming.absorbed = true
}

function refoldRecentIntelEvents(
  recentEvents: ActiveIntelEvent[],
  bridgingPolicy: BridgingPolicy,
  startedAt: string,
): { absorbedClusterIds: string[]; refoldedCount: number } {
  const absorbedClusterIds: string[] = []
  let refoldedCount = 0

  for (let i = 0; i < recentEvents.length; i += 1) {
    const target = recentEvents[i]!
    if (target.absorbed) continue
    const targetTitle = nonEmptyString(target.record.title) ?? target.clusterId

    for (let j = i + 1; j < recentEvents.length; j += 1) {
      const cand = recentEvents[j]!
      if (cand.absorbed) continue
      const candTitle = nonEmptyString(cand.record.title) ?? cand.clusterId

      const sameUrl = Boolean(target.normalizedUrl && cand.normalizedUrl && target.normalizedUrl === cand.normalizedUrl)
      if (!sameUrl) {
        if (isPotentialContradictionPair(targetTitle, candTitle)) continue
        const lex = isStrongCrossCycleLexicalMatch(
          target.titleTokens,
          cand.titleTokens,
          target.entityKey,
          cand.entityKey,
        )
        if (!lex.matched) continue
      }

      const targetSynth: ClusterableSignal = {
        signalId: `existing:${target.clusterId}`,
        sourceId: nonEmptyString(target.record.primarySourceId) ?? 'existing-a',
        title: targetTitle,
        bodyText: nonEmptyString(target.record.summary) ?? '',
        ...(nonEmptyString(target.record.primaryUrl) ? { canonicalUrl: String(target.record.primaryUrl) } : {}),
      }
      const candSynth: ClusterableSignal = {
        signalId: `existing:${cand.clusterId}`,
        sourceId: nonEmptyString(cand.record.primarySourceId) ?? 'existing-b',
        title: candTitle,
        bodyText: nonEmptyString(cand.record.summary) ?? '',
        ...(nonEmptyString(cand.record.primaryUrl) ? { canonicalUrl: String(cand.record.primaryUrl) } : {}),
      }
      if (!validateMergeGroup([targetSynth, candSynth]).allowed) continue

      mergeActiveEventIntoTarget(
        target,
        cand,
        bridgingPolicy,
        sameUrl ? 'canonical_url' : 'lexical_merge',
        startedAt,
      )
      absorbedClusterIds.push(cand.clusterId)
      refoldedCount += 1
    }

    // Backfill bridging upgrade on any already-multi-camp event whose prior bridging was
    // blocked by a generic plugin sourceId (e.g. `feed:feed-url`).
    if (
      !target.dirty &&
      target.campTags.length >= 2 &&
      (bridgingPolicy.declaredCamps?.length ?? 0) >= 2 &&
      (typeof target.record.bridgingMultiplier !== 'number' || target.record.bridgingMultiplier <= 1)
    ) {
      const combinedSignals = buildBridgingSignalsFromActiveEvent(target)
      const recomputed = evaluateBridging(combinedSignals, bridgingPolicy)
      if (recomputed.multiplier > 1) {
        target.record = {
          ...target.record,
          sources: [...target.sources],
          primaryDomains: [...target.primaryDomains],
          campSources: { ...target.campSources },
          bridgingStatus: recomputed.status,
          bridgingMultiplier: recomputed.multiplier,
          isBridged: true,
          observedAt: startedAt,
        }
        target.dirty = true
      }
    }
  }

  return { absorbedClusterIds, refoldedCount }
}

async function confirmCrossCycleMatchesWithLlm(
  llmConfig: LlmClientConfig,
  candidates: Array<{
    newIdx: number
    existingIdx: number
    newTitle: string
    newSummary: string
    existingTitle: string
    existingSummary: string
  }>,
  warnings: string[],
): Promise<Map<number, number>> {
  const confirmed = new Map<number, number>()
  const baseUrl = nonEmptyString(llmConfig.baseUrl)
  const model = nonEmptyString(llmConfig.model)
  const apiKey = nonEmptyString(llmConfig.apiKey)
  if (!baseUrl || !model || !apiKey || candidates.length === 0) return confirmed

  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const endpoint = trimmedBase.endsWith('/chat/completions')
    ? trimmedBase
    : `${trimmedBase}/chat/completions`
  const fetchImpl = llmConfig.fetchImpl ?? globalThis.fetch
  const timeoutMs = typeof llmConfig.timeoutMs === 'number' && llmConfig.timeoutMs > 0 ? llmConfig.timeoutMs : 20_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 400,
        messages: [
          {
            role: 'system',
            content:
              'You are a strict event deduplication judge. For each candidate pair, decide whether NEW and EXISTING report the EXACT SAME underlying news event/release/filing. Reject pairs that merely share a company or topic. Return strict JSON ONLY: {"matches": [<pairIndex>, ...]}',
          },
          {
            role: 'user',
            content: JSON.stringify(
              candidates.map((c, idx) => ({
                pairIndex: idx,
                newTitle: c.newTitle,
                newSummary: c.newSummary.slice(0, 180),
                existingTitle: c.existingTitle,
                existingSummary: c.existingSummary.slice(0, 180),
              })),
            ),
          },
        ],
      }),
      signal: controller.signal,
    })
    if (!res.ok) return confirmed
    const payload = (await res.json()) as Record<string, unknown>
    const choices = Array.isArray(payload?.choices) ? payload.choices : []
    const first = isPlainObject(choices[0]) ? choices[0] : null
    const msg = first && isPlainObject(first.message) ? first.message : null
    const content = typeof msg?.content === 'string' ? msg.content.trim() : ''
    if (!content) return confirmed
    const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    const parsed = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned) as unknown
    if (isPlainObject(parsed) && Array.isArray(parsed.matches)) {
      for (const m of parsed.matches) {
        if (typeof m === 'number' && Number.isInteger(m) && m >= 0 && m < candidates.length) {
          const cand = candidates[m]!
          if (!confirmed.has(cand.newIdx)) confirmed.set(cand.newIdx, cand.existingIdx)
        }
      }
    }
  } catch (err) {
    warnings.push(
      `cross-cycle LLM match confirmation failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    clearTimeout(timer)
  }
  return confirmed
}

function buildClusterEventRecord(
  cluster: EventCluster<ClusterableSignal>,
  blindspotClusterIds: ReadonlySet<string>,
  firstSeenAt: string,
  nowIso: string,
): Record<string, unknown> {
  const primary = cluster.primary
  const title = nonEmptyString(primary.title) ?? primary.bodyText?.slice(0, 120) ?? cluster.clusterId
  const summary = (primary.bodyText ?? '').slice(0, 500)
  const primaryUrl = cluster.attribution.resolvedPrimaryUrl ?? primary.canonicalUrl ?? primary.url
  const primaryDomain = cluster.attribution.resolvedPrimaryDomain ?? (primaryUrl ? normalizeHost(primaryUrl) ?? undefined : undefined)
  const entity =
    nonEmptyString((primary as { entity?: unknown }).entity) ??
    extractSubjectEntity(title, summary, primaryDomain ?? primary.sourceId)
  const sourceLabel = nonEmptyString(primary.rawPayload?.streamLabel)
  const campTags: string[] = []
  const campCounts: Record<string, number> = {}
  const campSources: Record<string, string[]> = {}
  const primaryDomains: string[] = []
  const resolvedSources: string[] = []
  if (primaryDomain) primaryDomains.push(primaryDomain)
  for (const sig of cluster.signals) {
    const sigUrl = sig.canonicalUrl ?? sig.url
    const sigHost = sigUrl ? normalizeHost(sigUrl) ?? undefined : undefined
    if (sigHost && !primaryDomains.includes(sigHost)) primaryDomains.push(sigHost)
    const sigStreamId = nonEmptyString(sig.rawPayload?.streamId)
    const pubSource = resolveDistinctPublisherSource(sig.sourceId, sigStreamId, sigHost ?? primaryDomain)
    if (!resolvedSources.includes(pubSource)) resolvedSources.push(pubSource)
    const c = nonEmptyString(sig.campTag)
    if (!c) continue
    if (!campTags.includes(c)) campTags.push(c)
    campCounts[c] = (campCounts[c] ?? 0) + 1
    const list = campSources[c] ?? []
    if (!list.includes(pubSource)) list.push(pubSource)
    campSources[c] = list
  }
  const campTag = primary.campTag ?? campTags[0]
  const credibilityTier =
    primary.credibilityTier ?? cluster.signals.find((s) => s.credibilityTier !== undefined)?.credibilityTier
  const signalIds = [...new Set(cluster.signals.map((s) => s.signalId))]
  const effectiveSources = resolvedSources.length > 0 ? resolvedSources : cluster.sources
  return {
    clusterId: cluster.clusterId,
    title,
    ...(summary ? { summary } : {}),
    ...(primaryUrl ? { primaryUrl } : {}),
    ...(primaryDomain ? { primaryDomain } : {}),
    ...(primaryDomains.length > 0 ? { primaryDomains } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
    entity,
    primarySourceId: primary.sourceId,
    attributionReason: cluster.attribution.reason,
    ...(cluster.attribution.matchedDomain ? { matchedDomain: cluster.attribution.matchedDomain } : {}),
    ...(cluster.attribution.matchedPreset ? { matchedPreset: cluster.attribution.matchedPreset } : {}),
    penetratedFromAggregator: cluster.attribution.penetratedFromAggregator,
    signalCount: cluster.signals.length,
    echoCount: cluster.attribution.echoCount,
    sources: effectiveSources,
    signalIds,
    mergeMethod: cluster.mergeMethod,
    bridgingStatus: cluster.bridging.status,
    bridgingMultiplier: cluster.bridging.multiplier,
    isBridged: cluster.bridging.multiplier > 1,
    isBlindspot: blindspotClusterIds.has(cluster.clusterId),
    ...(campTag ? { campTag } : {}),
    ...(campTags.length > 0 ? { campTags } : {}),
    ...(Object.keys(campCounts).length > 0 ? { campCounts } : {}),
    ...(Object.keys(campSources).length > 0 ? { campSources } : {}),
    ...(credibilityTier !== undefined ? { credibilityTier } : {}),
    firstSeenAt,
    publishedAt: primary.publishedAt ?? nowIso,
    observedAt: nowIso,
  }
}

function writeClusterBelief(
  knowledge: KnowledgeMiddlewareStore,
  cluster: EventCluster<ClusterableSignal>,
  blindspotClusterIds: ReadonlySet<string>,
  namespace: string,
  firstSeenAt: string,
  nowIso: string,
  overrideClusterId?: string,
): Belief {
  const primary = cluster.primary
  const effectiveClusterId = overrideClusterId ?? cluster.clusterId
  const beliefId = `belief:cycle:${shortHash(effectiveClusterId, 16)}`
  const campTag = primary.campTag ?? cluster.signals.find((s) => s.campTag)?.campTag ?? null
  const existing = knowledge.beliefs.get(beliefId)
  if (existing) {
    return (
      knowledge.beliefs.reinforce(beliefId, {
        verifiedAt: nowIso,
        signalId: primary.signalId,
        ...(campTag ? { campTag } : {}),
      }) ?? existing
    )
  }

  const domainOrSource = cluster.attribution.resolvedPrimaryDomain ?? primary.sourceId
  const title = nonEmptyString(primary.title) ?? primary.bodyText?.slice(0, 160) ?? effectiveClusterId
  const explicitEntity = nonEmptyString((primary as { entity?: unknown }).entity)
  const entityName = explicitEntity ?? extractSubjectEntity(title, primary.bodyText, domainOrSource)
  const entityId = `entity:${slugify(entityName, 'source')}`
  const claimText = title.length >= 16 || !primary.bodyText
    ? title
    : `${title} — ${primary.bodyText.slice(0, 180)}`

  const baseConfidence =
    cluster.attribution.reason === 'official_domain'
      ? 0.85
      : cluster.attribution.reason === 'first_party_author' || cluster.attribution.reason === 'outbound_primary'
        ? 0.75
        : 0.65
  const confidence = Math.min(0.98, Math.max(0.25, Math.round(baseConfidence * cluster.bridging.multiplier * 100) / 100))
  const credibilityTier =
    primary.credibilityTier ?? cluster.signals.find((s) => s.credibilityTier !== undefined)?.credibilityTier

  return knowledge.beliefs.upsert({
    id: beliefId,
    namespace,
    entityId,
    entityName,
    relation: 'reported_event',
    claimText,
    tier: cluster.attribution.reason === 'official_domain' ? 'structural' : 'tactical',
    confidence,
    validFrom: primary.publishedAt ?? nowIso,
    eventDate: primary.publishedAt ?? nowIso,
    sessionDate: nowIso,
    recordedAt: nowIso,
    lastVerifiedAt: nowIso,
    sourceSignalIds: cluster.signals.map((s) => s.signalId),
    campTag,
    metadata: {
      clusterId: effectiveClusterId,
      primarySourceId: primary.sourceId,
      primaryDomain: domainOrSource,
      primaryUrl: cluster.attribution.resolvedPrimaryUrl ?? primary.canonicalUrl ?? null,
      attributionReason: cluster.attribution.reason,
      penetratedFromAggregator: cluster.attribution.penetratedFromAggregator,
      ...(credibilityTier !== undefined ? { credibilityTier } : {}),
      firstSeenAt,
      echoCount: cluster.attribution.echoCount,
      bridgingStatus: cluster.bridging.status,
      bridgingMultiplier: cluster.bridging.multiplier,
      isBlindspot: blindspotClusterIds.has(effectiveClusterId),
    },
  })
}

/**
 * Execute one full Stream middleware batch cycle:
 * 1. Read harvested items from `<dataDir>/stream.db` + `<dataDir>/cache.db` since watermark / `sinceHours`.
 * 2. L2 cleaning, primary-source attribution (with all default industry presets), and LLM or deterministic clustering.
 * 3. L4 cross-camp bridging & blindspot detection.
 * 4. L3 persistence (`intel_events` custom schema + representative bi-temporal beliefs) and L5 reputation health updates.
 * 5. Optional catalog-diff & page-diff monitors + HMAC-signed webhook dispatch.
 */
export async function runMiddlewareCycle(
  options: MiddlewareCycleOptions,
): Promise<MiddlewareCycleReport> {
  const dataDir = nonEmptyString(options?.dataDir)
  if (!dataDir) throw new Error('runMiddlewareCycle requires a non-empty dataDir')

  const nowFn = options.now ?? (() => new Date().toISOString())
  const startedAt = nowFn()
  const startedMs = parseIsoMs(startedAt) ?? Date.now()
  const sinceHours =
    typeof options.sinceHours === 'number' && Number.isFinite(options.sinceHours) && options.sinceHours > 0
      ? options.sinceHours
      : 24
  const maxItems =
    typeof options.maxItems === 'number' && Number.isFinite(options.maxItems) && options.maxItems > 0
      ? Math.floor(options.maxItems)
      : 500
  const dryRun = options.dryRun === true
  const dispatchWebhooks = options.dispatchWebhooks === true
  const namespace = nonEmptyString(options.namespace) ?? nonEmptyString(options.monitorsConfig?.namespace) ?? 'default'
  const requestedChannels = normalizeChannelFilter(options.channels ?? options.monitorsConfig?.channels)

  const warnings: string[] = []
  const watermarkPath = resolveWatermarkPath(dataDir, namespace, requestedChannels)
  const watermark = readWatermark(watermarkPath, warnings)

  const windowCutoffMs = startedMs - sinceHours * 3_600_000
  const watermarkMs = watermark ? parseIsoMs(watermark.lastItemCreatedAt ?? watermark.lastRunAt) : null
  const useWatermarkCutoff = watermarkMs !== null && watermarkMs > windowCutoffMs
  const effectiveCutoffMs = useWatermarkCutoff ? watermarkMs : windowCutoffMs

  const streamDbPath = join(dataDir, 'stream.db')
  const cacheDbPath = join(dataDir, 'cache.db')
  const legacyItemsDbPath = join(dataDir, 'items.db')

  const streamMetaMap = loadStreamMetadata(streamDbPath, warnings)
  const sourceMetaIndex = buildSourceMetaIndex(options.monitorsConfig, options.sourceMeta, options.domains)
  const allowedStreamIds =
    requestedChannels.length > 0
      ? resolveChannelStreamIds(streamDbPath, requestedChannels, warnings)
      : undefined

  const attributionOptions: AttributionOptions = {
    presets: 'all',
    includeDefaults: true,
    ...(options.monitorsConfig?.attributionOptions ?? {}),
    ...(options.attributionOptions ?? {}),
  }
  const effectiveAggregatorDomains = attributionOptions.replaceAggregatorDomains
    ? [...(attributionOptions.aggregatorDomains ?? [])]
    : [...DEFAULT_AGGREGATOR_DOMAINS, ...(attributionOptions.aggregatorDomains ?? [])]

  const seenSignalIds = new Set<string>()
  const harvestedRecords: HarvestedItemRecord[] = []
  const appendRecords = (records: HarvestedItemRecord[]): void => {
    for (const rec of records) {
      if (seenSignalIds.has(rec.signal.signalId)) continue
      seenSignalIds.add(rec.signal.signalId)
      harvestedRecords.push(rec)
    }
  }

  const primaryItemsDb = existsSync(cacheDbPath)
    ? cacheDbPath
    : existsSync(legacyItemsDbPath)
      ? legacyItemsDbPath
      : null

  if (primaryItemsDb) {
    appendRecords(
      readItemsFromSqlite(
        primaryItemsDb,
        streamMetaMap,
        sourceMetaIndex,
        allowedStreamIds,
        effectiveAggregatorDomains,
        effectiveCutoffMs,
        useWatermarkCutoff,
        watermark?.lastSeq,
        maxItems,
        startedAt,
        warnings,
      ),
    )
  } else {
    warnings.push(`No cache.db found under ${dataDir}; skipping harvested item scan`)
  }

  // Some deployments or fixtures also store an `items` table directly in `stream.db`.
  if (existsSync(streamDbPath)) {
    appendRecords(
      readItemsFromSqlite(
        streamDbPath,
        streamMetaMap,
        sourceMetaIndex,
        allowedStreamIds,
        effectiveAggregatorDomains,
        effectiveCutoffMs,
        useWatermarkCutoff,
        undefined,
        Math.max(0, maxItems - harvestedRecords.length),
        startedAt,
        warnings,
      ),
    )
  }

  const signals = harvestedRecords.map((r) => r.signal)
  const rawItemCount = signals.length

  const rawBridgingPolicy: BridgingPolicy = {
    ...(options.monitorsConfig?.bridgingPolicy ?? {}),
    ...(sourceMetaIndex.bridgingPolicy ?? {}),
    ...(options.bridgingPolicy ?? {}),
  }
  const autoDeclaredCamps =
    rawBridgingPolicy.declaredCamps && rawBridgingPolicy.declaredCamps.length > 0
      ? rawBridgingPolicy.declaredCamps
      : sourceMetaIndex.declaredCamps.length >= 2
        ? sourceMetaIndex.declaredCamps
        : []
  const bridgingPolicy: BridgingPolicy = {
    ...(autoDeclaredCamps.length >= 2 ? { mode: 'news_cluster' as const } : {}),
    ...rawBridgingPolicy,
    ...(autoDeclaredCamps.length > 0 ? { declaredCamps: autoDeclaredCamps } : {}),
  }

  const clusterResult = await clusterSignalsWithLlm(signals, {
    ...(options.llmConfig ? { llmConfig: options.llmConfig } : {}),
    fallbackOnError: true,
    attributionOptions,
    bridgingPolicy,
  })

  const clusters = clusterResult.clusters
  const clusterMethod: 'llm' | 'deterministic' =
    clusterResult.mode === 'llm' ? 'llm' : 'deterministic'

  const provenanceResolved = clusters.filter(
    (c) =>
      c.attribution.reason === 'official_domain' ||
      c.attribution.reason === 'first_party_author' ||
      c.attribution.reason === 'outbound_primary' ||
      Boolean(c.attribution.resolvedPrimaryUrl),
  ).length

  const declaredCamps = bridgingPolicy.declaredCamps ?? []

  // Open knowledge.db once for cross-cycle L2 folding + L4 48h blindspots + L3 + L5 + monitors + webhooks
  let knowledgeDb: Database.Database | null = null
  let knowledge: KnowledgeMiddlewareStore | null = null
  const knowledgeDbPath = join(dataDir, 'knowledge.db')
  if (!dryRun) {
    mkdirSync(dirname(knowledgeDbPath), { recursive: true })
    knowledgeDb = new Database(knowledgeDbPath)
    knowledgeDb.pragma('journal_mode = WAL')
    knowledge = new KnowledgeMiddlewareStore(knowledgeDb, {
      ...(options.allowPrivateHosts !== undefined ? { allowPrivateHosts: options.allowPrivateHosts } : {}),
      ...(options.webhookFetch ? { fetch: options.webhookFetch } : {}),
    })
  } else if (existsSync(knowledgeDbPath)) {
    knowledgeDb = new Database(knowledgeDbPath, { readonly: true, fileMustExist: true })
    knowledge = new KnowledgeMiddlewareStore(knowledgeDb)
  }

  let beliefsWritten = 0
  let recordsWritten = 0
  let webhooksDispatched = 0
  let contradictionsDetected = 0
  let enrichedPrimaryEvents = 0
  let crossCycleFoldedCount = 0
  let blindspots: BlindspotAlert[] = []
  const updatedL5Sources = new Set<string>()
  const catalogMonitors: CatalogDiffMonitorResult[] = []
  const pageMonitors: PageDiffMonitorResult[] = []
  const writtenBeliefs: Belief[] = []

  try {
    const existingFirstSeenByClusterId = new Map<string, string>()
    const recentEvents = knowledge ? loadRecentIntelEvents(knowledge, startedMs) : []
    for (const ev of recentEvents) {
      existingFirstSeenByClusterId.set(ev.clusterId, ev.firstSeenAt)
    }

    if (knowledge && !dryRun && clusters.length > 0) {
      if (!knowledge.schemas.getSchema(INTEL_EVENTS_SCHEMA_ID)) {
        knowledge.schemas.registerSchema({
          schemaId: INTEL_EVENTS_SCHEMA_ID,
          name: 'Intelligence Events',
          description: 'Deduplicated L2/L4 intelligence event clusters produced by Stream middleware cycles.',
          primaryKey: 'clusterId',
          updatePolicy: 'upsert',
          jsonSchema: INTEL_EVENTS_JSON_SCHEMA,
        })
      } else {
        const existingRows = knowledge.schemas.queryRecords(INTEL_EVENTS_SCHEMA_ID, {
          where: { clusterId: { in: clusters.map((c) => c.clusterId) } },
          limit: clusters.length,
        })
        for (const row of existingRows) {
          const cid = nonEmptyString(row.data.clusterId) ?? row.recordKey
          const fsa = nonEmptyString(row.data.firstSeenAt)
          if (cid && fsa) existingFirstSeenByClusterId.set(cid, fsa)
        }
      }
    }

    // 48h active-pool backfill re-fold: merge any overlapping/cross-camp clusters already
    // persisted in recentEvents (and upgrade legacy rows blocked by generic `feed:feed-url`).
    const { absorbedClusterIds } =
      recentEvents.length > 0
        ? refoldRecentIntelEvents(recentEvents, bridgingPolicy, startedAt)
        : { absorbedClusterIds: [] as string[] }
    const activeRecentEvents = recentEvents.filter((ev) => !ev.absorbed)

    // Cross-cycle L2 folding: match newly formed clusters against trailing 48h active intel_events
    const directMatches = new Map<number, { existingIdx: number; method: 'canonical_url' | 'lexical_merge' | 'llm_semantic' }>()
    const llmBorderlineCandidates: Array<{
      newIdx: number
      existingIdx: number
      newTitle: string
      newSummary: string
      existingTitle: string
      existingSummary: string
    }> = []

    if (activeRecentEvents.length > 0 && clusters.length > 0) {
      const recentByUrl = new Map<string, number>()
      const recentByClusterId = new Map<string, number>()
      activeRecentEvents.forEach((ev, idx) => {
        recentByClusterId.set(ev.clusterId, idx)
        if (ev.normalizedUrl && !recentByUrl.has(ev.normalizedUrl)) {
          recentByUrl.set(ev.normalizedUrl, idx)
        }
      })

      for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
        const cluster = clusters[cIdx]!
        const primary = cluster.primary
        const title = nonEmptyString(primary.title) ?? primary.bodyText?.slice(0, 120) ?? cluster.clusterId
        const summary = (primary.bodyText ?? '').slice(0, 300)
        const primaryUrl = cluster.attribution.resolvedPrimaryUrl ?? primary.canonicalUrl ?? primary.url
        const normUrl = primaryUrl ? (normalizeUrlForIdentity(primaryUrl) ?? primaryUrl) : undefined
        const primaryDomain =
          cluster.attribution.resolvedPrimaryDomain ?? (primaryUrl ? normalizeHost(primaryUrl) ?? undefined : undefined)

        // 1. Exact clusterId or normalized URL match
        const byCid = recentByClusterId.get(cluster.clusterId)
        if (byCid !== undefined) {
          directMatches.set(cIdx, { existingIdx: byCid, method: 'canonical_url' })
          continue
        }
        if (normUrl && recentByUrl.has(normUrl)) {
          directMatches.set(cIdx, { existingIdx: recentByUrl.get(normUrl)!, method: 'canonical_url' })
          continue
        }

        // 2. Tightened lexical / specific-entity overlap against recent 48h clusters (with anti-over-merge guard)
        const newTokens = tokenizeForCrossCycle(title)
        const newEntityKey = normalizeEntityMatchKey(
          extractSubjectEntity(title, summary, primaryDomain ?? primary.sourceId),
          primaryDomain,
        )

        let bestIdx = -1
        let bestScore = 0
        let borderlineIdx = -1
        let borderlineScore = 0

        for (let eIdx = 0; eIdx < activeRecentEvents.length; eIdx += 1) {
          const ev = activeRecentEvents[eIdx]!
          const existingTitle = nonEmptyString(ev.record.title) ?? ev.clusterId
          // Never fold a contradicting/reversing event (e.g. "cancels" vs "confirms" or price change)
          // into the prior announcement cluster — reversals must become distinct beliefs for L3.
          if (isPotentialContradictionPair(existingTitle, title)) continue

          const lex = isStrongCrossCycleLexicalMatch(newTokens, ev.titleTokens, newEntityKey, ev.entityKey)

          if (lex.matched) {
            const existingSynthetic: ClusterableSignal = {
              signalId: `existing:${ev.clusterId}`,
              sourceId: nonEmptyString(ev.record.primarySourceId) ?? 'existing',
              title: existingTitle,
              bodyText: nonEmptyString(ev.record.summary) ?? '',
              ...(nonEmptyString(ev.record.primaryUrl) ? { canonicalUrl: String(ev.record.primaryUrl) } : {}),
            }
            const guardCheck = validateMergeGroup([existingSynthetic, primary])
            if (!guardCheck.allowed) continue
            const score = lex.jaccard + lex.shared * 0.1 + (lex.sameEntity ? 0.15 : 0)
            if (score > bestScore) {
              bestScore = score
              bestIdx = eIdx
            }
          } else if (options.llmConfig && (lex.sameEntity || lex.shared >= 2)) {
            const score = lex.jaccard + lex.shared * 0.1 + (lex.sameEntity ? 0.2 : 0)
            if (score > borderlineScore) {
              borderlineScore = score
              borderlineIdx = eIdx
            }
          }
        }

        if (bestIdx >= 0) {
          directMatches.set(cIdx, { existingIdx: bestIdx, method: 'lexical_merge' })
        } else if (borderlineIdx >= 0 && llmBorderlineCandidates.length < 25) {
          const ev = activeRecentEvents[borderlineIdx]!
          llmBorderlineCandidates.push({
            newIdx: cIdx,
            existingIdx: borderlineIdx,
            newTitle: title,
            newSummary: summary,
            existingTitle: nonEmptyString(ev.record.title) ?? ev.clusterId,
            existingSummary: nonEmptyString(ev.record.summary) ?? '',
          })
        }
      }

      // 3. Optional LLM semantic confirmation for borderline cross-cycle candidates (e.g. cross-lingual)
      if (options.llmConfig && llmBorderlineCandidates.length > 0) {
        const llmMatches = await confirmCrossCycleMatchesWithLlm(
          options.llmConfig,
          llmBorderlineCandidates,
          warnings,
        )
        for (const [newIdx, existingIdx] of llmMatches.entries()) {
          const cluster = clusters[newIdx]!
          const ev = activeRecentEvents[existingIdx]!
          const existingSynthetic: ClusterableSignal = {
            signalId: `existing:${ev.clusterId}`,
            sourceId: nonEmptyString(ev.record.primarySourceId) ?? 'existing',
            title: nonEmptyString(ev.record.title) ?? ev.clusterId,
            bodyText: nonEmptyString(ev.record.summary) ?? '',
            ...(nonEmptyString(ev.record.primaryUrl) ? { canonicalUrl: String(ev.record.primaryUrl) } : {}),
          }
          if (validateMergeGroup([existingSynthetic, cluster.primary]).allowed) {
            directMatches.set(newIdx, { existingIdx, method: 'llm_semantic' })
          }
        }
      }
    }

    // Helper: fold a newly formed cluster into an existing ActiveIntelEvent (cross-cycle or intra-cycle)
    const foldClusterIntoActiveEvent = (
      ev: ActiveIntelEvent,
      c: EventCluster<ClusterableSignal>,
      method: 'canonical_url' | 'lexical_merge' | 'llm_semantic',
    ): Record<string, unknown> => {
      const firstSeenAt = resolveClusterFirstSeenAt(c, ev.firstSeenAt, startedAt)
      const newUniqueSignals = c.signals.filter((s) => !ev.signalIds.includes(s.signalId))
      for (const s of newUniqueSignals) ev.signalIds.push(s.signalId)

      let addedNewSource = false
      for (const s of c.signals) {
        const sigUrl = s.canonicalUrl ?? s.url
        const sigHost = sigUrl ? normalizeHost(sigUrl) ?? undefined : undefined
        if (sigHost && !ev.primaryDomains.includes(sigHost)) ev.primaryDomains.push(sigHost)
        const sigStreamId = nonEmptyString(s.rawPayload?.streamId)
        const pubSource = resolveDistinctPublisherSource(s.sourceId, sigStreamId, sigHost)
        if (!ev.sources.includes(pubSource)) {
          ev.sources.push(pubSource)
          addedNewSource = true
        }
        const camp = nonEmptyString(s.campTag)
        if (camp) {
          if (!ev.campTags.includes(camp)) ev.campTags.push(camp)
          ev.campCounts[camp] = (ev.campCounts[camp] ?? 0) + (newUniqueSignals.includes(s) ? 1 : 0)
          if (ev.campCounts[camp] === 0) ev.campCounts[camp] = 1
          const list = ev.campSources[camp] ?? []
          if (!list.includes(pubSource)) list.push(pubSource)
          ev.campSources[camp] = list
        }
      }
      const cTitle = nonEmptyString(c.primary.title) ?? ''
      for (const tok of tokenizeForCrossCycle(cTitle)) ev.titleTokens.add(tok)

      const addedCount = Math.max(newUniqueSignals.length, addedNewSource ? 1 : 0)
      ev.signalCount = Math.max(ev.signalCount + addedCount, ev.signalIds.length)
      ev.echoCount = Math.max(ev.echoCount + addedCount, ev.sources.length)
      ev.firstSeenAt = firstSeenAt
      if (c.primary.credibilityTier !== undefined) {
        ev.credibilityTier =
          ev.credibilityTier !== undefined
            ? Math.min(ev.credibilityTier, c.primary.credibilityTier)
            : c.primary.credibilityTier
      }

      const combinedSignals = buildBridgingSignalsFromActiveEvent(ev)
      const recomputedBridging = evaluateBridging(combinedSignals, bridgingPolicy)
      const effectiveMergeMethod =
        method === 'llm_semantic'
          ? 'llm_semantic'
          : method === 'canonical_url' && ev.record.mergeMethod !== 'llm_semantic'
            ? 'canonical_url'
            : ev.record.mergeMethod === 'llm_semantic'
              ? 'llm_semantic'
              : 'lexical_merge'

      const updatedRecord: Record<string, unknown> = {
        ...ev.record,
        clusterId: ev.clusterId,
        signalCount: ev.signalCount,
        echoCount: ev.echoCount,
        sources: [...ev.sources],
        primaryDomains: [...ev.primaryDomains],
        signalIds: [...ev.signalIds],
        campTags: [...ev.campTags],
        ...(ev.campTags[0] ? { campTag: nonEmptyString(ev.record.campTag) ?? ev.campTags[0] } : {}),
        campCounts: { ...ev.campCounts },
        campSources: { ...ev.campSources },
        mergeMethod: effectiveMergeMethod,
        bridgingStatus: recomputedBridging.status,
        bridgingMultiplier: recomputedBridging.multiplier,
        isBridged: recomputedBridging.multiplier > 1,
        ...(ev.credibilityTier !== undefined ? { credibilityTier: ev.credibilityTier } : {}),
        firstSeenAt,
        observedAt: startedAt,
      }
      ev.record = updatedRecord
      ev.dirty = true
      return updatedRecord
    }

    // Apply cross-cycle & intra-cycle folds & build event records
    const clusterFirstSeenMap = new Map<string, string>()
    const clusterEffectiveIdMap = new Map<number, string>()
    const newActiveEvents: ActiveIntelEvent[] = []
    const mergedExistingByClusterId = new Map<string, Record<string, unknown>>()

    for (const ev of activeRecentEvents) {
      if (ev.dirty) mergedExistingByClusterId.set(ev.clusterId, ev.record)
    }

    for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
      const c = clusters[cIdx]!
      const match = directMatches.get(cIdx)
      if (match) {
        const ev = activeRecentEvents[match.existingIdx]!
        const updatedRecord = foldClusterIntoActiveEvent(ev, c, match.method)
        clusterFirstSeenMap.set(ev.clusterId, ev.firstSeenAt)
        clusterEffectiveIdMap.set(cIdx, ev.clusterId)
        mergedExistingByClusterId.set(ev.clusterId, updatedRecord)
        crossCycleFoldedCount += c.signals.length
        continue
      }

      // Intra-cycle lexical fold: check against earlier new clusters created in this same cycle
      // (catches cross-camp / multi-publisher coverage of the same story when running deterministically).
      const primary = c.primary
      const title = nonEmptyString(primary.title) ?? primary.bodyText?.slice(0, 120) ?? c.clusterId
      const summary = (primary.bodyText ?? '').slice(0, 300)
      const primaryUrl = c.attribution.resolvedPrimaryUrl ?? primary.canonicalUrl ?? primary.url
      const normUrl = primaryUrl ? (normalizeUrlForIdentity(primaryUrl) ?? primaryUrl) : undefined
      const primaryDomain =
        c.attribution.resolvedPrimaryDomain ?? (primaryUrl ? normalizeHost(primaryUrl) ?? undefined : undefined)
      const newTokens = tokenizeForCrossCycle(title)
      const newEntityKey = normalizeEntityMatchKey(
        extractSubjectEntity(title, summary, primaryDomain ?? primary.sourceId),
        primaryDomain,
      )

      let intraMatch: { ev: ActiveIntelEvent; method: 'canonical_url' | 'lexical_merge' } | null = null
      for (const existingNew of newActiveEvents) {
        const existingTitle = nonEmptyString(existingNew.record.title) ?? existingNew.clusterId
        const sameUrl = Boolean(normUrl && existingNew.normalizedUrl && normUrl === existingNew.normalizedUrl)
        if (!sameUrl) {
          if (isPotentialContradictionPair(existingTitle, title)) continue
          const lex = isStrongCrossCycleLexicalMatch(
            newTokens,
            existingNew.titleTokens,
            newEntityKey,
            existingNew.entityKey,
          )
          if (!lex.matched) continue
        }
        const existingSynthetic: ClusterableSignal = {
          signalId: `new:${existingNew.clusterId}`,
          sourceId: nonEmptyString(existingNew.record.primarySourceId) ?? 'new',
          title: existingTitle,
          bodyText: nonEmptyString(existingNew.record.summary) ?? '',
          ...(nonEmptyString(existingNew.record.primaryUrl) ? { canonicalUrl: String(existingNew.record.primaryUrl) } : {}),
        }
        if (!validateMergeGroup([existingSynthetic, primary]).allowed) continue
        intraMatch = { ev: existingNew, method: sameUrl ? 'canonical_url' : 'lexical_merge' }
        break
      }

      if (intraMatch) {
        foldClusterIntoActiveEvent(intraMatch.ev, c, intraMatch.method)
        clusterFirstSeenMap.set(intraMatch.ev.clusterId, intraMatch.ev.firstSeenAt)
        clusterEffectiveIdMap.set(cIdx, intraMatch.ev.clusterId)
        crossCycleFoldedCount += c.signals.length
        continue
      }

      const firstSeenAt = resolveClusterFirstSeenAt(c, existingFirstSeenByClusterId.get(c.clusterId), startedAt)
      clusterFirstSeenMap.set(c.clusterId, firstSeenAt)
      clusterEffectiveIdMap.set(cIdx, c.clusterId)
      const rec = buildClusterEventRecord(c, new Set(), firstSeenAt, startedAt)
      const campTags = Array.isArray(rec.campTags) ? (rec.campTags as string[]) : []
      const campCounts = isPlainObject(rec.campCounts) ? { ...(rec.campCounts as Record<string, number>) } : {}
      const campSources = isPlainObject(rec.campSources)
        ? Object.fromEntries(
            Object.entries(rec.campSources as Record<string, string[]>).map(([k, v]) => [k, [...v]]),
          )
        : {}
      const primaryDomains = Array.isArray(rec.primaryDomains) ? [...(rec.primaryDomains as string[])] : []
      const sources = Array.isArray(rec.sources) ? [...(rec.sources as string[])] : [primary.sourceId]
      const signalIds = Array.isArray(rec.signalIds) ? [...(rec.signalIds as string[])] : [primary.signalId]
      newActiveEvents.push({
        clusterId: c.clusterId,
        record: rec,
        ...(normUrl ? { normalizedUrl: normUrl } : {}),
        ...(primaryDomain ? { primaryDomain } : {}),
        primaryDomains,
        ...(newEntityKey ? { entityKey: newEntityKey } : {}),
        titleTokens: newTokens,
        sources,
        campTags,
        campCounts,
        campSources,
        signalIds,
        signalCount: c.signals.length,
        echoCount: c.attribution.echoCount,
        firstSeenAt,
        publishedAt: primary.publishedAt ?? startedAt,
        ...(parseCredibilityTier(rec.credibilityTier) !== undefined
          ? { credibilityTier: parseCredibilityTier(rec.credibilityTier) }
          : {}),
        dirty: true,
      })
    }

    const mergedEventRecords = newActiveEvents.map((ev) => ev.record)

    // L4: blindspot detection across the active 48h event pool (fresh <= 72h events covered exclusively by 1 camp)
    const allEventRecordsToWrite = [...mergedExistingByClusterId.values(), ...mergedEventRecords]
    const blindspotClusterIds = new Set<string>()
    if (declaredCamps.length >= 2) {
      const blindspotCutoffMs = startedMs - BLINDSPOT_MAX_AGE_HOURS * 3_600_000
      const poolById = new Map<string, Record<string, unknown>>()
      for (const ev of activeRecentEvents) poolById.set(ev.clusterId, ev.record)
      for (const rec of allEventRecordsToWrite) {
        const cid = nonEmptyString(rec.clusterId)
        if (cid) poolById.set(cid, rec)
      }

      const freshPoolRecords = [...poolById.values()].filter((rec) => {
        const pubMs = parseIsoMs(rec.publishedAt) ?? parseIsoMs(rec.firstSeenAt) ?? parseIsoMs(rec.observedAt)
        return pubMs === null || pubMs >= blindspotCutoffMs
      })

      const poolEventsForDetector = freshPoolRecords
        .filter((rec) => {
          const title = nonEmptyString(rec.title) ?? ''
          const summary = nonEmptyString(rec.summary) ?? ''
          return !isRoutineSecFiling({ title, summary })
        })
        .map((rec) => {
          const campCounts: Record<string, number> = {}
          if (isPlainObject(rec.campCounts)) {
            for (const [k, v] of Object.entries(rec.campCounts)) {
              if (typeof v === 'number' && Number.isFinite(v) && v > 0) campCounts[k] = v
            }
          }
          if (Object.keys(campCounts).length === 0) {
            const tags = Array.isArray(rec.campTags)
              ? rec.campTags.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              : nonEmptyString(rec.campTag)
                ? [nonEmptyString(rec.campTag)!]
                : []
            const sigCount = typeof rec.signalCount === 'number' && rec.signalCount > 0 ? rec.signalCount : 1
            if (tags.length === 1) campCounts[tags[0]!] = sigCount
            else for (const t of tags) campCounts[t] = 1
          }
          return {
            eventId: nonEmptyString(rec.clusterId) ?? 'unknown',
            title: nonEmptyString(rec.title) ?? nonEmptyString(rec.clusterId) ?? 'Untitled',
            campCounts,
            signalCount: typeof rec.signalCount === 'number' ? rec.signalCount : 1,
          }
        })

      blindspots = detectBlindspots(poolEventsForDetector, {
        declaredCamps,
        ...(bridgingPolicy.bridgingPairs?.length ? { bridgingPairs: bridgingPolicy.bridgingPairs } : {}),
        minLeadingCampSamples: 2,
      })
      for (const b of blindspots) {
        if (b.eventId) blindspotClusterIds.add(b.eventId)
      }

      // Also include high-signal fresh Tier-1 single-camp events (excluding routine SEC Form 3/4/5/6-K)
      const declaredSet = new Set(declaredCamps)
      for (const rec of freshPoolRecords) {
        const cid = nonEmptyString(rec.clusterId)
        if (!cid || blindspotClusterIds.has(cid)) continue
        const title = nonEmptyString(rec.title) ?? cid
        const summary = nonEmptyString(rec.summary) ?? ''
        if (isRoutineSecFiling({ title, summary })) continue
        const tier = parseCredibilityTier(rec.credibilityTier)
        if (tier !== 1) continue
        const tags = Array.isArray(rec.campTags)
          ? [...new Set(rec.campTags.filter((x): x is string => typeof x === 'string' && declaredSet.has(x.trim())))]
          : nonEmptyString(rec.campTag) && declaredSet.has(nonEmptyString(rec.campTag)!)
            ? [nonEmptyString(rec.campTag)!]
            : []
        if (tags.length !== 1) continue
        const leadingCamp = tags[0]!
        const silentCamps = declaredCamps.filter((c) => c !== leadingCamp)
        if (silentCamps.length === 0) continue
        const campCounts: Record<string, number> = {}
        for (const c of declaredCamps) campCounts[c] = c === leadingCamp ? (typeof rec.signalCount === 'number' ? rec.signalCount : 1) : 0
        blindspotClusterIds.add(cid)
        blindspots.push({
          eventId: cid,
          eventTitle: title,
          leadingCamp,
          leadingCount: campCounts[leadingCamp]!,
          silentCamps,
          signalCount: typeof rec.signalCount === 'number' ? rec.signalCount : 1,
          suggestedCounterQuery: `Find ${silentCamps.join(' / ')} counter-coverage for "${title}" (${leadingCamp} Tier-1 lead)`,
          campCounts,
          bridgingPair: null,
        })
      }
    }

    for (const rec of allEventRecordsToWrite) {
      const cid = nonEmptyString(rec.clusterId)
      if (cid) rec.isBlindspot = blindspotClusterIds.has(cid)
    }

    const eventRecords = allEventRecordsToWrite

    if (knowledge && !dryRun && (eventRecords.length > 0 || absorbedClusterIds.length > 0)) {
      if (eventRecords.length > 0) {
        if (!knowledge.schemas.getSchema(INTEL_EVENTS_SCHEMA_ID)) {
          knowledge.schemas.registerSchema({
            schemaId: INTEL_EVENTS_SCHEMA_ID,
            name: 'Intelligence Events',
            description: 'Deduplicated L2/L4 intelligence event clusters produced by Stream middleware cycles.',
            primaryKey: 'clusterId',
            updatePolicy: 'upsert',
            jsonSchema: INTEL_EVENTS_JSON_SCHEMA,
          })
        }
        const writeRes = knowledge.schemas.writeRecords(INTEL_EVENTS_SCHEMA_ID, eventRecords, {
          sourceId: 'middleware:cycle',
          observedAt: startedAt,
        })
        recordsWritten += writeRes.inserted + writeRes.updated + writeRes.versioned
      }

      if (absorbedClusterIds.length > 0) {
        const softDeleteStmt = knowledge.db.prepare(
          `UPDATE knowledge_records SET deleted_at = ? WHERE schema_id = ? AND record_key = ? AND deleted_at IS NULL`,
        )
        for (const absorbedId of absorbedClusterIds) {
          softDeleteStmt.run(startedAt, INTEL_EVENTS_SCHEMA_ID, absorbedId)
        }
      }

      for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
        const cluster = clusters[cIdx]!
        const effectiveId = clusterEffectiveIdMap.get(cIdx) ?? cluster.clusterId
        const firstSeenAt = clusterFirstSeenMap.get(effectiveId) ?? startedAt
        const belief = writeClusterBelief(
          knowledge,
          cluster,
          blindspotClusterIds,
          namespace,
          firstSeenAt,
          startedAt,
          effectiveId,
        )
        writtenBeliefs.push(belief)
        beliefsWritten += 1
      }

      // L3: cross-day contradiction detection against active prior beliefs
      if (writtenBeliefs.length > 0) {
        const contradictionRes = await detectCrossDayContradictions(knowledge, writtenBeliefs, {
          ...(options.llmConfig ? { llm: options.llmConfig } : {}),
        })
        contradictionsDetected += contradictionRes.contradictions.length
        for (const w of contradictionRes.warnings) warnings.push(w)
      }
    }

    // L5: update source health telemetry for every scanned source
    if (knowledge && !dryRun && signals.length > 0) {
      const primarySourceSignal = new Map<string, string>()
      for (const cluster of clusters) {
        if (!primarySourceSignal.has(cluster.primary.sourceId)) {
          primarySourceSignal.set(cluster.primary.sourceId, cluster.primary.signalId)
        }
      }
      const allScannedSources = new Set(signals.map((s) => s.sourceId))
      for (const sourceId of allScannedSources) {
        const primarySigId = primarySourceSignal.get(sourceId)
        if (primarySigId) {
          knowledge.intelligence.reputation.recordFeedback({
            sourceId,
            signalId: primarySigId,
            action: 'engage',
            recordedAt: startedAt,
          })
        } else {
          knowledge.intelligence.reputation.touchSource(sourceId, { recordedAt: startedAt })
        }
        updatedL5Sources.add(sourceId)
      }
    }

    // Catalog-diff monitors
    for (const mon of options.monitorsConfig?.catalogMonitors ?? []) {
      const effectiveMon: CatalogDiffMonitorConfig = {
        ...mon,
        emitWebhook: mon.emitWebhook ?? dispatchWebhooks,
      }
      const res = await runCatalogDiffMonitor(effectiveMon, {
        dataDir,
        ...(knowledge && !dryRun ? { knowledge } : {}),
        ...(options.fetchResponse ? { fetchResponse: options.fetchResponse } : {}),
        ...(options.webhookFetch ? { webhookFetch: options.webhookFetch } : {}),
        ...(options.allowPrivateHosts !== undefined ? { allowPrivateHosts: options.allowPrivateHosts } : {}),
        now: nowFn,
        dryRun,
      })
      catalogMonitors.push(res)
      recordsWritten += res.recordsWritten
      webhooksDispatched += res.webhooksDispatched
      if (res.status === 'error') {
        warnings.push(`catalogMonitor[${mon.id}]: ${res.error ?? 'unknown error'}`)
      } else if (knowledge && !dryRun) {
        if (res.status === 'changed') {
          knowledge.intelligence.reputation.recordFeedback({
            sourceId: res.sourceId,
            action: 'engage',
            recordedAt: startedAt,
          })

          // 5-field primary-event enrichment on newly added catalog entries (never on baseline init)
          if (res.isBaseline !== true && res.added > 0) {
            const addedSignals = (res.signals ?? []).filter((s) => {
              const p = s.rawPayload as Record<string, unknown> | undefined
              return p?.action === 'added'
            })
            const additions: CatalogAdditionInput[] =
              addedSignals.length > 0
                ? addedSignals.map((sig) => ({
                    investor: nonEmptyString(mon.label) ?? mon.id,
                    company: sig.title,
                    sourceMonitorId: mon.id,
                    firstSeenAt: startedAt,
                    ...(sig.canonicalUrl ? { companyUrl: sig.canonicalUrl } : {}),
                    evidence: sig.bodyText,
                    record: (sig.rawPayload as Record<string, unknown> | undefined)?.after,
                  }))
                : (res.addedRecords ?? []).map((rec) => ({
                    investor: nonEmptyString(mon.label) ?? mon.id,
                    sourceMonitorId: mon.id,
                    firstSeenAt: startedAt,
                    record: rec,
                  }))

            if (additions.length > 0) {
              const enriched = await enrichCatalogAdditions(additions, {
                ...(options.llmConfig ? { llm: options.llmConfig } : {}),
                now: startedAt,
              })
              for (const w of enriched.warnings) warnings.push(w)
              if (enriched.cards.length > 0) {
                if (!knowledge.schemas.getSchema(PRIMARY_EVENT_CARDS_SCHEMA_ID)) {
                  knowledge.schemas.registerSchema({
                    schemaId: PRIMARY_EVENT_CARDS_SCHEMA_ID,
                    name: 'Primary Event Cards',
                    description: '5-field plain-Chinese enriched primary-market event cards.',
                    primaryKey: 'cardId',
                    updatePolicy: 'upsert',
                    jsonSchema: PRIMARY_EVENT_CARDS_JSON_SCHEMA,
                  })
                }
                const cardWrite = knowledge.schemas.writeRecords(
                  PRIMARY_EVENT_CARDS_SCHEMA_ID,
                  enriched.cards as unknown as Array<Record<string, unknown>>,
                  {
                    sourceId: res.sourceId,
                    observedAt: startedAt,
                  },
                )
                enrichedPrimaryEvents += enriched.cards.length
                recordsWritten += cardWrite.inserted + cardWrite.updated + cardWrite.versioned
              }
            }
          }
        } else {
          knowledge.intelligence.reputation.touchSource(res.sourceId, { recordedAt: startedAt })
        }
        updatedL5Sources.add(res.sourceId)
      }
    }

    // HTML page-diff monitors
    for (const mon of options.monitorsConfig?.pageMonitors ?? []) {
      const effectiveMon: PageDiffMonitorConfig = {
        ...mon,
        emitWebhook: mon.emitWebhook ?? dispatchWebhooks,
      }
      const res = await runPageDiffMonitor(effectiveMon, {
        dataDir,
        ...(knowledge && !dryRun ? { knowledge } : {}),
        ...(options.fetchResponse ? { fetchResponse: options.fetchResponse } : {}),
        ...(options.webhookFetch ? { webhookFetch: options.webhookFetch } : {}),
        ...(options.allowPrivateHosts !== undefined ? { allowPrivateHosts: options.allowPrivateHosts } : {}),
        now: nowFn,
        dryRun,
      })
      pageMonitors.push(res)
      recordsWritten += res.recordsWritten
      webhooksDispatched += res.webhooksDispatched
      if (res.status === 'error') {
        warnings.push(`pageMonitor[${mon.id}]: ${res.error ?? 'unknown error'}`)
      } else if (knowledge && !dryRun) {
        if (res.status === 'changed') {
          knowledge.intelligence.reputation.recordFeedback({
            sourceId: res.sourceId,
            signalId: res.signal?.signalId,
            action: 'engage',
            recordedAt: startedAt,
          })
        } else {
          knowledge.intelligence.reputation.touchSource(res.sourceId, { recordedAt: startedAt })
        }
        updatedL5Sources.add(res.sourceId)
      }
    }

    // Dispatch cycle-level webhooks
    if (knowledge && !dryRun && dispatchWebhooks) {
      if (eventRecords.length > 0) {
        const batchRes = await knowledge.webhooks.dispatcher.dispatchEvent({
          eventType: 'signals.batch',
          schemaId: INTEL_EVENTS_SCHEMA_ID,
          sourceId: 'middleware:cycle',
          namespace,
          items: eventRecords,
        })
        webhooksDispatched += batchRes.deliveries.length
      }
      if (blindspots.length > 0) {
        const blindRes = await knowledge.webhooks.dispatcher.dispatchEvent({
          eventType: 'blindspot.detected',
          namespace,
          isBlindspot: true,
          items: blindspots.map((b) => ({ ...b })),
        })
        webhooksDispatched += blindRes.deliveries.length
      }
    }
  } finally {
    knowledgeDb?.close()
  }

  let watermarkUpdated = false
  if (!dryRun) {
    let maxSeq = watermark?.lastSeq
    let maxCreatedAt = watermark?.lastItemCreatedAt
    for (const rec of harvestedRecords) {
      if (rec.seq !== undefined && (maxSeq === undefined || rec.seq > maxSeq)) {
        maxSeq = rec.seq
      }
      if (!maxCreatedAt || rec.createdAt > maxCreatedAt) {
        maxCreatedAt = rec.createdAt
      }
    }
    writeWatermark(watermarkPath, {
      lastRunAt: startedAt,
      ...(maxCreatedAt ? { lastItemCreatedAt: maxCreatedAt } : {}),
      ...(maxSeq !== undefined ? { lastSeq: maxSeq } : {}),
    })
    watermarkUpdated = true
  }

  const intraCycleFolded = Math.max(0, rawItemCount - clusters.length)
  const foldedCount = Math.min(rawItemCount, intraCycleFolded + crossCycleFoldedCount)
  const clusterCount = clusters.length
  const foldRate = rawItemCount > 0 ? Math.round((foldedCount / rawItemCount) * 10_000) / 10_000 : 0

  const finishedAt = nowFn()
  return {
    scannedItems: rawItemCount,
    rawItemCount,
    clustersFormed: clusterCount,
    clusterCount,
    foldedItems: foldedCount,
    foldedCount,
    foldRate,
    clusterMethod,
    fallbackReason: clusterResult.fallbackReason,
    provenanceResolved,
    blindspotsDetected: blindspots.length,
    contradictionsDetected,
    enrichedPrimaryEvents,
    beliefsWritten,
    recordsWritten,
    l5SourcesUpdated: updatedL5Sources.size,
    catalogMonitors,
    pageMonitors,
    webhooksDispatched,
    warnings,
    watermarkUpdated,
    dryRun,
    startedAt,
    finishedAt,
  }
}

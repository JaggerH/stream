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
  type AttributionOptions,
  type BlindspotAlert,
  type BridgingPolicy,
  type ClusterableSignal,
  type EventCluster,
  type LlmClientConfig,
} from '../intelligence/index.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import type { JsonSchema } from '../knowledge/schema-validator.ts'
import type { WebhookFetch } from '../webhooks/index.ts'
import {
  isPlainObject,
  nonEmptyString,
  normalizeUrlForIdentity,
  shortHash,
  slugify,
} from './internal.ts'
import { computeRawSignalId } from './raw-signal.ts'

/**
 * Built-in Harvest -> L2-L5 middleware batch cycle (`src/middleware/cycle.ts`).
 *
 * Embeddable-engine D1 compliant: zero `process.env` reads. Every path, LLM config,
 * monitor config, and toggle is passed explicitly via `MiddlewareCycleOptions`.
 */

export interface MonitorsConfig {
  catalogMonitors?: CatalogDiffMonitorConfig[]
  pageMonitors?: PageDiffMonitorConfig[]
  attributionOptions?: AttributionOptions
  bridgingPolicy?: BridgingPolicy
  namespace?: string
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
    publishedAt: { type: 'string' },
    observedAt: { type: 'string' },
  },
  additionalProperties: true,
}

const GENERIC_SOURCE_IDS = new Set(['feed-url', 'generic-feed', 'rss', 'rsshub'])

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
      const label = nonEmptyString(row.label) ?? nonEmptyString(row.name)
      map.set(id, {
        id,
        ...(label ? { label } : {}),
        ...(campTag ? { campTag } : {}),
        ...(sourceId ? { sourceId } : {}),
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
): string {
  const explicitParsed = parsedSourceId && !GENERIC_SOURCE_IDS.has(parsedSourceId) ? parsedSourceId : undefined
  const explicitRow = rowSourceId && !GENERIC_SOURCE_IDS.has(rowSourceId) ? rowSourceId : undefined
  return (
    streamMeta?.sourceId ??
    explicitParsed ??
    explicitRow ??
    rowStreamId ??
    parsedSourceId ??
    rowSourceId ??
    'stream:unknown'
  )
}

function readItemsFromSqlite(
  dbPath: string,
  streamMetaMap: Map<string, StreamMeta>,
  cutoffMs: number,
  strictCutoff: boolean,
  watermarkSeq: number | undefined,
  maxItems: number,
  nowIso: string,
  warnings: string[],
): HarvestedItemRecord[] {
  if (!existsSync(dbPath)) return []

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
    const rows = db.prepare(`SELECT * FROM ${tableName} ${orderClause} LIMIT ?`).all(limit) as Array<
      Record<string, unknown>
    >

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

      const createdAtRaw =
        nonEmptyString(row.created_at) ??
        nonEmptyString(row.ingested_at) ??
        nonEmptyString(row.fetched_at) ??
        nonEmptyString(parsed?.fetched_at) ??
        nonEmptyString(row.timestamp) ??
        nonEmptyString(row.published_at) ??
        nonEmptyString(parsed?.timestamp) ??
        nowIso

      const createdMs = parseIsoMs(createdAtRaw)
      if (watermarkSeq !== undefined && seq !== undefined) {
        if (seq <= watermarkSeq) continue
      } else if (createdMs !== null) {
        if (strictCutoff ? createdMs <= cutoffMs : createdMs < cutoffMs) continue
      }

      const rowStreamId = nonEmptyString(row.stream_id) ?? nonEmptyString(parsed?.stream_id)
      const rowSourceId = nonEmptyString(row.source_id) ?? nonEmptyString(row.source)
      const parsedSourceId = nonEmptyString(parsed?.source_id)
      const streamMeta = rowStreamId ? streamMetaMap.get(rowStreamId) : undefined
      const sourceId = resolveItemSourceId(rowStreamId, rowSourceId, parsedSourceId, streamMeta)

      const contentObj = parsed && isPlainObject(parsed.content) ? parsed.content : undefined
      const rawTitle =
        nonEmptyString(parsed?.title) ??
        nonEmptyString(row.title) ??
        nonEmptyString(contentObj?.title)
      const title = rawTitle ? cleanText(rawTitle) : ''

      const rawBody =
        nonEmptyString(parsed?.body_text) ??
        nonEmptyString(contentObj?.text) ??
        nonEmptyString(parsed?.body_html) ??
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
      const campTag =
        nonEmptyString(row.camp_tag) ??
        nonEmptyString(row.camp) ??
        nonEmptyString(parsed?.campTag) ??
        nonEmptyString(parsed?.camp_tag) ??
        streamMeta?.campTag

      const rawPayload: Record<string, unknown> = {
        ...(parsed ? { streamItemId: parsed.id, sourceRoute: parsed.source_route } : {}),
        ...(rowStreamId ? { streamId: rowStreamId } : {}),
        ...(streamMeta?.label ? { streamLabel: streamMeta.label } : {}),
      }

      const signal: ClusterableSignal = {
        signalId,
        sourceId,
        ...(title ? { title } : {}),
        bodyText,
        ...(canonicalUrl ? { canonicalUrl, url: canonicalUrl } : {}),
        ...(author ? { author } : {}),
        publishedAt,
        ingestedAt: createdAtRaw,
        ...(campTag ? { campTag } : {}),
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

function buildClusterEventRecord(
  cluster: EventCluster<ClusterableSignal>,
  blindspotClusterIds: ReadonlySet<string>,
  nowIso: string,
): Record<string, unknown> {
  const primary = cluster.primary
  const title = nonEmptyString(primary.title) ?? primary.bodyText?.slice(0, 120) ?? cluster.clusterId
  const summary = (primary.bodyText ?? '').slice(0, 500)
  const primaryUrl = cluster.attribution.resolvedPrimaryUrl ?? primary.canonicalUrl ?? primary.url
  const primaryDomain = cluster.attribution.resolvedPrimaryDomain
  return {
    clusterId: cluster.clusterId,
    title,
    ...(summary ? { summary } : {}),
    ...(primaryUrl ? { primaryUrl } : {}),
    ...(primaryDomain ? { primaryDomain } : {}),
    primarySourceId: primary.sourceId,
    attributionReason: cluster.attribution.reason,
    ...(cluster.attribution.matchedDomain ? { matchedDomain: cluster.attribution.matchedDomain } : {}),
    ...(cluster.attribution.matchedPreset ? { matchedPreset: cluster.attribution.matchedPreset } : {}),
    penetratedFromAggregator: cluster.attribution.penetratedFromAggregator,
    signalCount: cluster.signals.length,
    echoCount: cluster.attribution.echoCount,
    sources: cluster.sources,
    mergeMethod: cluster.mergeMethod,
    bridgingStatus: cluster.bridging.status,
    bridgingMultiplier: cluster.bridging.multiplier,
    isBlindspot: blindspotClusterIds.has(cluster.clusterId),
    ...(primary.campTag ? { campTag: primary.campTag } : {}),
    publishedAt: primary.publishedAt ?? nowIso,
    observedAt: nowIso,
  }
}

function writeClusterBelief(
  knowledge: KnowledgeMiddlewareStore,
  cluster: EventCluster<ClusterableSignal>,
  blindspotClusterIds: ReadonlySet<string>,
  namespace: string,
  nowIso: string,
): void {
  const primary = cluster.primary
  const beliefId = `belief:cycle:${shortHash(cluster.clusterId, 16)}`
  const existing = knowledge.beliefs.get(beliefId)
  if (existing) {
    knowledge.beliefs.reinforce(beliefId, {
      verifiedAt: nowIso,
      signalId: primary.signalId,
    })
    return
  }

  const domainOrSource = cluster.attribution.resolvedPrimaryDomain ?? primary.sourceId
  const entityId = `entity:${slugify(domainOrSource, 'source')}`
  const entityName = domainOrSource
  const title = nonEmptyString(primary.title) ?? primary.bodyText?.slice(0, 160) ?? cluster.clusterId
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

  knowledge.beliefs.insert({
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
    campTag: primary.campTag ?? null,
    metadata: {
      clusterId: cluster.clusterId,
      primarySourceId: primary.sourceId,
      primaryUrl: cluster.attribution.resolvedPrimaryUrl ?? primary.canonicalUrl ?? null,
      attributionReason: cluster.attribution.reason,
      echoCount: cluster.attribution.echoCount,
      bridgingStatus: cluster.bridging.status,
      bridgingMultiplier: cluster.bridging.multiplier,
      isBlindspot: blindspotClusterIds.has(cluster.clusterId),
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

  const warnings: string[] = []
  const watermarkPath = join(dataDir, 'monitors', 'cycle-watermark.json')
  const watermark = readWatermark(watermarkPath, warnings)

  const windowCutoffMs = startedMs - sinceHours * 3_600_000
  const watermarkMs = watermark ? parseIsoMs(watermark.lastItemCreatedAt ?? watermark.lastRunAt) : null
  const useWatermarkCutoff = watermarkMs !== null && watermarkMs > windowCutoffMs
  const effectiveCutoffMs = useWatermarkCutoff ? watermarkMs : windowCutoffMs

  const streamDbPath = join(dataDir, 'stream.db')
  const cacheDbPath = join(dataDir, 'cache.db')
  const legacyItemsDbPath = join(dataDir, 'items.db')

  const streamMetaMap = loadStreamMetadata(streamDbPath, warnings)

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

  const attributionOptions: AttributionOptions = {
    presets: 'all',
    includeDefaults: true,
    ...(options.monitorsConfig?.attributionOptions ?? {}),
    ...(options.attributionOptions ?? {}),
  }
  const bridgingPolicy: BridgingPolicy = {
    ...(options.monitorsConfig?.bridgingPolicy ?? {}),
    ...(options.bridgingPolicy ?? {}),
  }

  const clusterResult = await clusterSignalsWithLlm(signals, {
    ...(options.llmConfig ? { llmConfig: options.llmConfig } : {}),
    fallbackOnError: true,
    attributionOptions,
    bridgingPolicy,
  })

  const clusters = clusterResult.clusters
  const clusterCount = clusters.length
  const foldedCount = Math.max(0, rawItemCount - clusterCount)
  const foldRate = rawItemCount > 0 ? Math.round((foldedCount / rawItemCount) * 10_000) / 10_000 : 0
  const clusterMethod: 'llm' | 'deterministic' =
    clusterResult.mode === 'llm' ? 'llm' : 'deterministic'

  const provenanceResolved = clusters.filter(
    (c) =>
      c.attribution.reason === 'official_domain' ||
      c.attribution.reason === 'first_party_author' ||
      c.attribution.reason === 'outbound_primary' ||
      Boolean(c.attribution.resolvedPrimaryUrl),
  ).length

  // L4: blindspot detection across clusters when declared camps are configured
  const declaredCamps = bridgingPolicy.declaredCamps ?? []
  const blindspots: BlindspotAlert[] =
    declaredCamps.length >= 2
      ? detectBlindspots(
          clusters.map((c) => ({
            eventId: c.clusterId,
            title: nonEmptyString(c.primary.title) ?? c.clusterId,
            signals: c.signals,
            signalCount: c.signals.length,
          })),
          {
            declaredCamps,
            ...(bridgingPolicy.bridgingPairs?.length ? { bridgingPairs: bridgingPolicy.bridgingPairs } : {}),
          },
        )
      : []
  const blindspotClusterIds = new Set(blindspots.map((b) => b.eventId).filter((x): x is string => Boolean(x)))

  // Open knowledge.db once for L3 + L5 + monitors + webhooks
  let knowledgeDb: Database.Database | null = null
  let knowledge: KnowledgeMiddlewareStore | null = null
  if (!dryRun) {
    const knowledgeDbPath = join(dataDir, 'knowledge.db')
    mkdirSync(dirname(knowledgeDbPath), { recursive: true })
    knowledgeDb = new Database(knowledgeDbPath)
    knowledgeDb.pragma('journal_mode = WAL')
    knowledge = new KnowledgeMiddlewareStore(knowledgeDb, {
      ...(options.allowPrivateHosts !== undefined ? { allowPrivateHosts: options.allowPrivateHosts } : {}),
      ...(options.webhookFetch ? { fetch: options.webhookFetch } : {}),
    })
  }

  let beliefsWritten = 0
  let recordsWritten = 0
  let webhooksDispatched = 0
  const updatedL5Sources = new Set<string>()
  const catalogMonitors: CatalogDiffMonitorResult[] = []
  const pageMonitors: PageDiffMonitorResult[] = []

  try {
    const eventRecords = clusters.map((c) => buildClusterEventRecord(c, blindspotClusterIds, startedAt))

    if (knowledge && clusters.length > 0) {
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

      for (const cluster of clusters) {
        writeClusterBelief(knowledge, cluster, blindspotClusterIds, namespace, startedAt)
        beliefsWritten += 1
      }
    }

    // L5: update source health telemetry for every scanned source
    if (knowledge && signals.length > 0) {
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
        ...(knowledge ? { knowledge } : {}),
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
      } else if (knowledge) {
        if (res.status === 'changed') {
          knowledge.intelligence.reputation.recordFeedback({
            sourceId: res.sourceId,
            action: 'engage',
            recordedAt: startedAt,
          })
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
        ...(knowledge ? { knowledge } : {}),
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
      } else if (knowledge) {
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
    if (knowledge && dispatchWebhooks) {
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

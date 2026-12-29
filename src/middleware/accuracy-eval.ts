import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KnowledgeMiddlewareStore, type StoredRecord } from '../knowledge/index.ts'
import {
  buildDailyDigest,
  isOnTrackCard,
  isRoutineSecFiling,
  isSubstantiveSummary,
  type DailyDigest,
} from './digest.ts'
import { buildPinnedExportPack, type PinnedExportPack } from './export-pack.ts'
import { isPlainObject, nonEmptyString, normalizeUrlForIdentity } from './internal.ts'

/**
 * Built-in reproducible 100-point Accuracy Evaluator (`Accuracy Rubric v1.1`).
 *
 * Evaluates a live or fixture Stream `dataDir` / `KnowledgeMiddlewareStore` across
 * 5 transparent dimensions (target >= 85/100):
 *   1. zeroDuplicates (20 pts)          — 24h dedup ratio in cache.db & intel_events + firstSeenAt immutability
 *   2. freshnessAndIncrement (20 pts)   — digest Top 8 + blindspot freshness, substantive (>=30 char) summaries, valid blindspot
 *   3. trackPrecision (20 pts)          — Top 8 on-track relevance (12 pts) + primaryCapitalTable coverage & consolidation (8 pts, capped when empty)
 *   4. intelligenceDistillation (25 pts)— L2 cross-source folding (7d), L4 bridged+blindspots (7d), L3 contradictions (14d)
 *   5. engineeringHygiene (15 pts)      — source health ratio, webhook delivery success rate, zero export leaks
 *
 * Embeddable-engine D1 compliant: zero `process.env` reads.
 */

export const ACCURACY_RUBRIC_VERSION = '1.1'
export const ACCURACY_TARGET_SCORE = 85

export interface AccuracyEvalOptions {
  /** Existing open KnowledgeMiddlewareStore (if omitted, opens `<dataDir>/knowledge.db`). */
  knowledge?: KnowledgeMiddlewareStore
  /** Data directory holding `knowledge.db`, `cache.db`, `stream.db`, and optional `source-health.json`. */
  dataDir?: string
  /** Optional explicit path to `cache.db`. Defaults to `<dataDir>/cache.db`. */
  cacheDbPath?: string
  /** Optional explicit path to `stream.db`. Defaults to `<dataDir>/stream.db`. */
  streamDbPath?: string
  /** Optional explicit path to `source-health.json`. Defaults to `<dataDir>/source-health.json`. */
  sourceHealthPath?: string
  /** Evaluation lookback window in hours for duplicates & daily digest. Default `24`. */
  hours?: number
  /** Lookback days for primary capital table inspection. Default `30`. */
  days?: number
  /** Maximum true event age (days) for freshness checks. Default `14`. */
  maxEventAgeDays?: number
  /** Channel ID or label for export pack inspection. Default `'default-timeline'`. */
  channel?: string
  /** Optional namespace filter. */
  namespace?: string
  /** Optional custom domain/track keywords for generalist media relevance gating. */
  trackKeywords?: readonly string[]
  /** Optional pre-built digest snapshot to audit directly (defaults to building live from `knowledge`). */
  digestOverride?: DailyDigest
  /** Pass/fail threshold score out of 100. Default `85`. */
  targetScore?: number
  /** Optional reference ISO timestamp for deterministic runs/tests. */
  nowIso?: string
}

export type DimensionStatus = 'pass' | 'warn' | 'fail'

export interface AccuracyDimensionScore {
  score: number
  maxScore: number
  status: DimensionStatus
  summary: string
  issues: string[]
}

export interface AccuracyAttribution {
  dimension: keyof AccuracyEvalDimensions
  lostPoints: number
  reason: string
  recommendation: string
}

export interface AccuracyEvalDimensions {
  zeroDuplicates: AccuracyDimensionScore
  freshnessAndIncrement: AccuracyDimensionScore
  trackPrecision: AccuracyDimensionScore
  intelligenceDistillation: AccuracyDimensionScore
  engineeringHygiene: AccuracyDimensionScore
}

export interface AccuracyEvalMetrics {
  windowHours: number
  cacheTotalItems: number
  cacheDuplicateItems: number
  cacheDuplicateRatio: number
  intelWindowEvents: number
  intelDuplicateEvents: number
  intelDuplicateRatio: number
  effectiveDuplicateRatio: number
  firstSeenViolations: number
  digestTotalCards: number
  digestFreshCards: number
  digestStaleCards: number
  digestNportCards: number
  digestEmptySummaryCards: number
  digestStubSummaryCards: number
  digestOnTrackCards: number
  digestOffTrackCards: number
  blindspotInvalid: boolean
  capitalTableRows: number
  capitalTableDuplicateCompanies: number
  capitalTableEmptySummaryRows: number
  capitalTableOffTrackRows: number
  l2Events7d: number
  l2FoldedEvents7d: number
  l2FoldRate7d: number
  l4BridgedEvents7d: number
  l4FreshBlindspots7d: number
  l3Contradictions14d: number
  sourcesTotal: number
  sourcesUnhealthy: number
  sourceHealthRatio: number
  webhookDeliveriesTotal: number
  webhookDeliveriesSucceeded: number
  webhookSuccessRate: number | null
  exportSensitiveLeaks: number
}

export interface AccuracyEvalReport {
  rubricVersion: typeof ACCURACY_RUBRIC_VERSION
  generatedAt: string
  windowHours: number
  totalScore: number
  targetScore: number
  passed: boolean
  dimensions: AccuracyEvalDimensions
  topAttributions: AccuracyAttribution[]
  metrics: AccuracyEvalMetrics
}

const NPORT_RE = /^n[_-]?port/i

const SENSITIVE_LEAK_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: 'private_or_tailscale_ip',
    re: /\b(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\b/,
  },
  {
    label: 'ipv6_ula',
    re: /\b(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]+\b/i,
  },
  {
    label: 'internal_hostname',
    re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ts\.net|internal|local)\b/i,
  },
  {
    label: 'local_filesystem_path',
    re: /(?:\/(?:home|Users)\/[A-Za-z0-9._-]+|\/root\/[^\s"'<>)\],;:]+|\b[A-Za-z]:\\(?:Users|Windows|Program Files)[^\s"'<>)\],;:]*)/i,
  },
  {
    label: 'credential_or_api_key',
    re: /\b(?:Bearer\s+(?!\[redacted\])[A-Za-z0-9._~+/-]{12,}=*|(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|(?:xox[baprs]|whsec)_[A-Za-z0-9_-]{8,})\b/,
  },
  {
    label: 'sensitive_query_param',
    re: /[?&](?:token|access_token|api_key|apikey|secret|client_secret|password|auth)=(?!\[redacted\])[^&\s"'<>]+/i,
  },
]

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function normalizeTitleKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^\[updated\]\s*/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function normalizeCompanyKey(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/\b(?:inc|incorporated|corp|corporation|llc|ltd|limited|co|company|pbc|lp|holdings|group)\b\.?/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
  return cleaned || raw.trim().toLowerCase()
}

function dimensionStatus(score: number, maxScore: number): DimensionStatus {
  const ratio = maxScore > 0 ? score / maxScore : 1
  if (ratio >= 0.85) return 'pass'
  if (ratio >= 0.6) return 'warn'
  return 'fail'
}

function isNportLike(data: Record<string, unknown>): boolean {
  for (const raw of [data.filingType, data.filing_type, data.form, data.formType, data.form_type]) {
    const s = nonEmptyString(raw)
    if (s && NPORT_RE.test(s.replace(/\s+/g, '_'))) return true
  }
  return false
}

function scanCacheDuplicates(
  cacheDbPath: string | undefined,
  cutoffMs: number,
  nowMs: number,
): { totalItems: number; duplicateItems: number; duplicateRatio: number } {
  if (!cacheDbPath || !existsSync(cacheDbPath)) {
    return { totalItems: 0, duplicateItems: 0, duplicateRatio: 0 }
  }

  let db: Database.Database | null = null
  try {
    db = new Database(cacheDbPath, { readonly: true, fileMustExist: true })
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    )
    const tableName = tables.has('items') ? 'items' : tables.has('harvested_items') ? 'harvested_items' : null
    if (!tableName) return { totalItems: 0, duplicateItems: 0, duplicateRatio: 0 }

    const rows = db.prepare(`SELECT * FROM ${tableName} ORDER BY rowid DESC LIMIT 10000`).all() as Array<
      Record<string, unknown>
    >

    const seenKeys = new Set<string>()
    let totalItems = 0
    let duplicateItems = 0

    for (const row of rows) {
      let parsed: Record<string, unknown> | null = null
      if (typeof row.json === 'string' && row.json.trim()) {
        try {
          const decoded: unknown = JSON.parse(row.json)
          if (isPlainObject(decoded)) parsed = decoded
        } catch {
          // ignore
        }
      }

      const tsIso =
        nonEmptyString(parsed?.fetched_at) ??
        nonEmptyString(row.fetched_at) ??
        nonEmptyString(row.ingested_at) ??
        nonEmptyString(row.created_at) ??
        nonEmptyString(row.timestamp) ??
        nonEmptyString(parsed?.timestamp)
      const tsMs = parseIsoMs(tsIso)
      if (tsMs !== null && (tsMs < cutoffMs || tsMs > nowMs + 60_000)) continue

      totalItems += 1

      const streamId = nonEmptyString(row.stream_id) ?? nonEmptyString(parsed?.stream_id) ?? 'default'
      const rawObj = parsed && isPlainObject(parsed.raw) ? parsed.raw : null
      const rawRecordKey = nonEmptyString(rawObj?.record_key)
      const rawGuid = nonEmptyString(rawObj?.guid) ?? nonEmptyString(rawObj?.external_id)
      const strippedGuid = rawGuid ? rawGuid.replace(/#[0-9a-f]{8,}$/i, '') : undefined
      const rawUrl = nonEmptyString(parsed?.url) ?? nonEmptyString(row.url) ?? nonEmptyString(row.link)
      const normUrl = rawUrl ? (normalizeUrlForIdentity(rawUrl) ?? rawUrl) : undefined
      const rawTitle = nonEmptyString(parsed?.title) ?? nonEmptyString(row.title) ?? ''
      const normTitle = normalizeTitleKey(rawTitle)

      const identity =
        rawRecordKey
          ? `rk:${streamId}::${rawRecordKey}`
          : strippedGuid
            ? `guid:${streamId}::${strippedGuid}`
            : normUrl
              ? `url:${streamId}::${normUrl}`
              : normTitle
                ? `title:${streamId}::${normTitle}`
                : null

      if (!identity) continue
      if (seenKeys.has(identity)) {
        duplicateItems += 1
      } else {
        seenKeys.add(identity)
      }
    }

    const duplicateRatio = totalItems > 0 ? duplicateItems / totalItems : 0
    return { totalItems, duplicateItems, duplicateRatio }
  } catch {
    return { totalItems: 0, duplicateItems: 0, duplicateRatio: 0 }
  } finally {
    db?.close()
  }
}

function scanIntelDuplicatesAndFirstSeen(
  knowledge: KnowledgeMiddlewareStore | undefined,
  cutoffMs: number,
  nowMs: number,
): {
  intelWindowEvents: number
  intelDuplicateEvents: number
  intelDuplicateRatio: number
  firstSeenViolations: number
} {
  if (!knowledge) {
    return {
      intelWindowEvents: 0,
      intelDuplicateEvents: 0,
      intelDuplicateRatio: 0,
      firstSeenViolations: 0,
    }
  }

  let intelWindowEvents = 0
  let intelDuplicateEvents = 0
  let firstSeenViolations = 0

  if (knowledge.schemas.getSchema('intel_events')) {
    const rows = knowledge.schemas.queryRecords('intel_events', { limit: 5000, sortDir: 'desc' })
    const seenUrls = new Set<string>()
    const seenTitles = new Set<string>()
    for (const row of rows) {
      const obsMs = parseIsoMs(row.data.observedAt) ?? parseIsoMs(row.observedAt) ?? parseIsoMs(row.updatedAt)
      if (obsMs === null || obsMs < cutoffMs || obsMs > nowMs + 60_000) continue
      intelWindowEvents += 1

      const rawUrl = nonEmptyString(row.data.primaryUrl) ?? nonEmptyString(row.data.url)
      const normUrl = rawUrl ? (normalizeUrlForIdentity(rawUrl) ?? rawUrl) : undefined
      const normTitle = normalizeTitleKey(nonEmptyString(row.data.title) ?? '')

      let isDup = false
      if (normUrl) {
        if (seenUrls.has(normUrl)) isDup = true
        else seenUrls.add(normUrl)
      }
      if (!isDup && normTitle.length >= 12) {
        if (seenTitles.has(normTitle)) isDup = true
        else seenTitles.add(normTitle)
      }
      if (isDup) intelDuplicateEvents += 1
    }
  }

  // Check firstSeenAt immutability across versioned history & timestamp ordering
  try {
    const histRows = knowledge.db
      .prepare(
        `SELECT schema_id, record_key, version, data_json, observed_at
           FROM knowledge_records
          WHERE deleted_at IS NULL
          ORDER BY schema_id ASC, record_key ASC, version ASC`,
      )
      .all() as Array<{
      schema_id: string
      record_key: string
      version: number
      data_json: string
      observed_at: string
    }>

    const earliestByKey = new Map<string, number>()
    for (const r of histRows) {
      let data: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(r.data_json)
        if (isPlainObject(parsed)) data = parsed
      } catch {
        continue
      }
      const fsMs = parseIsoMs(data.firstSeenAt)
      const obsMs = parseIsoMs(r.observed_at)
      const key = `${r.schema_id}\u0000${r.record_key}`

      if (fsMs !== null) {
        const prev = earliestByKey.get(key)
        if (prev !== undefined && fsMs > prev + 1000) {
          firstSeenViolations += 1
        } else if (prev === undefined || fsMs < prev) {
          earliestByKey.set(key, fsMs)
        }
        // firstSeenAt must not lie meaningfully in the future compared to observed_at
        if (obsMs !== null && fsMs > obsMs + 60_000) {
          firstSeenViolations += 1
        }
      }
    }
  } catch {
    // ignore if table absent
  }

  const intelDuplicateRatio = intelWindowEvents > 0 ? intelDuplicateEvents / intelWindowEvents : 0
  return {
    intelWindowEvents,
    intelDuplicateEvents,
    intelDuplicateRatio,
    firstSeenViolations,
  }
}

function scanIntelligenceDistillation(
  knowledge: KnowledgeMiddlewareStore | undefined,
  nowMs: number,
  namespace: string | undefined,
): {
  l2Events7d: number
  l2FoldedEvents7d: number
  l2FoldRate7d: number
  l4BridgedEvents7d: number
  l4FreshBlindspots7d: number
  l3Contradictions14d: number
} {
  if (!knowledge) {
    return {
      l2Events7d: 0,
      l2FoldedEvents7d: 0,
      l2FoldRate7d: 0,
      l4BridgedEvents7d: 0,
      l4FreshBlindspots7d: 0,
      l3Contradictions14d: 0,
    }
  }

  const cutoff7dMs = nowMs - 7 * 86_400_000
  const cutoff14dIso = new Date(nowMs - 14 * 86_400_000).toISOString()
  const nowIso = new Date(nowMs).toISOString()

  let l2Events7d = 0
  let l2FoldedEvents7d = 0
  let l4BridgedEvents7d = 0
  let l4FreshBlindspots7d = 0

  if (knowledge.schemas.getSchema('intel_events')) {
    const rows: StoredRecord[] = knowledge.schemas.queryRecords('intel_events', { limit: 5000, sortDir: 'desc' })
    for (const row of rows) {
      const d = row.data
      const anchorMs = parseIsoMs(d.observedAt) ?? parseIsoMs(row.observedAt) ?? parseIsoMs(d.firstSeenAt)
      if (anchorMs === null || anchorMs < cutoff7dMs || anchorMs > nowMs + 60_000) continue
      l2Events7d += 1

      const mergeMethod = nonEmptyString(d.mergeMethod)
      const signalCount = typeof d.signalCount === 'number' ? d.signalCount : 1
      const sources = Array.isArray(d.sources) ? d.sources.filter((s) => typeof s === 'string' && s.trim()) : []
      if (
        mergeMethod === 'llm_semantic' ||
        mergeMethod === 'lexical_merge' ||
        mergeMethod === 'canonical_url' ||
        signalCount >= 2 ||
        sources.length >= 2
      ) {
        l2FoldedEvents7d += 1
      }

      const bridgingStatus = nonEmptyString(d.bridgingStatus)
      const bridgingMultiplier = typeof d.bridgingMultiplier === 'number' ? d.bridgingMultiplier : 1
      if (
        bridgingStatus === 'cross_camp_consensus' ||
        bridgingStatus === 'bridging_pair_consensus' ||
        bridgingStatus === 'bridged' ||
        bridgingMultiplier > 1
      ) {
        l4BridgedEvents7d += 1
      }

      if (d.isBlindspot === true) {
        const pubMs = parseIsoMs(d.publishedAt) ?? parseIsoMs(d.firstSeenAt) ?? anchorMs
        if (pubMs >= cutoff7dMs) {
          l4FreshBlindspots7d += 1
        }
      }
    }
  }

  let l3Contradictions14d = 0
  try {
    const nsClause = namespace ? 'AND namespace = ?' : ''
    const nsParams = namespace ? [namespace] : []
    const row = knowledge.db
      .prepare(
        `SELECT COUNT(*) AS cnt
           FROM knowledge_beliefs
          WHERE superseded_by IS NOT NULL
            AND (valid_to >= ? OR recorded_at >= ? OR last_verified_at >= ?)
            AND recorded_at <= ?
            ${nsClause}`,
      )
      .get(cutoff14dIso, cutoff14dIso, cutoff14dIso, nowIso, ...nsParams) as { cnt: number } | undefined
    l3Contradictions14d = row?.cnt ?? 0
  } catch {
    l3Contradictions14d = 0
  }

  const l2FoldRate7d = l2Events7d > 0 ? l2FoldedEvents7d / l2Events7d : 0
  return {
    l2Events7d,
    l2FoldedEvents7d,
    l2FoldRate7d,
    l4BridgedEvents7d,
    l4FreshBlindspots7d,
    l3Contradictions14d,
  }
}

function scanSourceHealthAndWebhooks(
  sourceHealthPath: string | undefined,
  knowledge: KnowledgeMiddlewareStore | undefined,
  cutoff7dIso: string,
): {
  sourcesTotal: number
  sourcesUnhealthy: number
  sourceHealthRatio: number
  webhookDeliveriesTotal: number
  webhookDeliveriesSucceeded: number
  webhookSuccessRate: number | null
} {
  const healthBySource = new Map<string, boolean>()

  if (sourceHealthPath && existsSync(sourceHealthPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(sourceHealthPath, 'utf8'))
      if (isPlainObject(parsed)) {
        for (const [sourceId, entry] of Object.entries(parsed)) {
          if (!isPlainObject(entry)) continue
          const state = nonEmptyString(entry.state)?.toLowerCase()
          const lastOutcome = nonEmptyString(entry.lastOutcome)?.toLowerCase()
          const unhealthy = state === 'dead' || state === 'error' || state === 'degraded' || lastOutcome === 'error'
          healthBySource.set(sourceId, !unhealthy)
        }
      }
    } catch {
      // ignore
    }
  }

  if (knowledge) {
    try {
      for (const h of knowledge.intelligence.reputation.listSourceHealth()) {
        const isHealthy = h.status !== 'quarantined'
        if (!healthBySource.has(h.sourceId) || !isHealthy) {
          healthBySource.set(h.sourceId, isHealthy)
        }
      }
    } catch {
      // ignore
    }
  }

  const sourcesTotal = healthBySource.size
  let sourcesUnhealthy = 0
  for (const ok of healthBySource.values()) {
    if (!ok) sourcesUnhealthy += 1
  }
  const sourceHealthRatio = sourcesTotal > 0 ? (sourcesTotal - sourcesUnhealthy) / sourcesTotal : 1

  let webhookDeliveriesTotal = 0
  let webhookDeliveriesSucceeded = 0
  if (knowledge) {
    try {
      const rows = knowledge.db
        .prepare(
          `SELECT status, COUNT(*) AS cnt
             FROM webhook_deliveries
            WHERE created_at >= ?
            GROUP BY status`,
        )
        .all(cutoff7dIso) as Array<{ status: string; cnt: number }>
      for (const r of rows) {
        webhookDeliveriesTotal += r.cnt
        if (r.status === 'delivered') webhookDeliveriesSucceeded += r.cnt
      }
    } catch {
      // webhook_deliveries table absent
    }
  }
  const webhookSuccessRate =
    webhookDeliveriesTotal > 0 ? webhookDeliveriesSucceeded / webhookDeliveriesTotal : null

  return {
    sourcesTotal,
    sourcesUnhealthy,
    sourceHealthRatio,
    webhookDeliveriesTotal,
    webhookDeliveriesSucceeded,
    webhookSuccessRate,
  }
}

function scanExportPackLeaks(pack: PinnedExportPack): string[] {
  const blobs = [
    pack.markdown,
    pack.opml,
    JSON.stringify(pack.primaryCapitalTable),
    JSON.stringify(pack.dailyDigest),
  ]
  const hits: string[] = []
  const seen = new Set<string>()
  for (const blob of blobs) {
    for (const { label, re } of SENSITIVE_LEAK_PATTERNS) {
      if (re.test(blob) && !seen.has(label)) {
        seen.add(label)
        hits.push(label)
      }
    }
  }
  return hits
}

/**
 * Run the built-in reproducible 100-point `Accuracy Rubric v1.1` evaluation over a
 * Stream `dataDir` and/or `KnowledgeMiddlewareStore`.
 */
export function evaluateAccuracy(opts: AccuracyEvalOptions): AccuracyEvalReport {
  const windowHours =
    typeof opts.hours === 'number' && Number.isFinite(opts.hours) && opts.hours > 0 ? opts.hours : 24
  const days =
    typeof opts.days === 'number' && Number.isFinite(opts.days) && opts.days > 0 ? Math.floor(opts.days) : 30
  const maxEventAgeDays =
    typeof opts.maxEventAgeDays === 'number' && Number.isFinite(opts.maxEventAgeDays) && opts.maxEventAgeDays > 0
      ? opts.maxEventAgeDays
      : 14
  const targetScore =
    typeof opts.targetScore === 'number' && Number.isFinite(opts.targetScore)
      ? opts.targetScore
      : ACCURACY_TARGET_SCORE
  const channel = nonEmptyString(opts.channel) ?? 'default-timeline'
  const namespace = nonEmptyString(opts.namespace)
  const generatedAt = nonEmptyString(opts.nowIso) ?? new Date().toISOString()
  const nowMs = parseIsoMs(generatedAt) ?? Date.now()
  const cutoffMs = nowMs - windowHours * 3_600_000
  const cutoff7dIso = new Date(nowMs - 7 * 86_400_000).toISOString()

  const cacheDbPath =
    nonEmptyString(opts.cacheDbPath) ?? (opts.dataDir ? join(opts.dataDir, 'cache.db') : undefined)
  const streamDbPath =
    nonEmptyString(opts.streamDbPath) ?? (opts.dataDir ? join(opts.dataDir, 'stream.db') : undefined)
  const sourceHealthPath =
    nonEmptyString(opts.sourceHealthPath) ?? (opts.dataDir ? join(opts.dataDir, 'source-health.json') : undefined)

  let ownedDb: Database.Database | null = null
  let knowledge = opts.knowledge
  if (!knowledge && opts.dataDir) {
    const knowledgeDbPath = join(opts.dataDir, 'knowledge.db')
    if (existsSync(knowledgeDbPath)) {
      ownedDb = new Database(knowledgeDbPath)
      knowledge = new KnowledgeMiddlewareStore(ownedDb)
    }
  }

  try {
    // ── Dimension 1: zeroDuplicates (max 20) ────────────────────────────────────────
    const cacheScan = scanCacheDuplicates(cacheDbPath, cutoffMs, nowMs)
    const intelScan = scanIntelDuplicatesAndFirstSeen(knowledge, cutoffMs, nowMs)
    const effectiveDuplicateRatio = Math.max(cacheScan.duplicateRatio, intelScan.intelDuplicateRatio)

    let dedupSubScore = 16
    if (effectiveDuplicateRatio >= 0.01) {
      dedupSubScore = Math.max(0, round2(16 * (1 - (effectiveDuplicateRatio - 0.01) / 0.49)))
    }
    const firstSeenSubScore =
      intelScan.firstSeenViolations === 0
        ? 4
        : Math.max(0, round2(4 - intelScan.firstSeenViolations * 1.5))
    const zeroDuplicatesScore = round2(dedupSubScore + firstSeenSubScore)
    const zeroDupIssues: string[] = []
    if (effectiveDuplicateRatio >= 0.01) {
      zeroDupIssues.push(
        `Duplicate ratio ${(effectiveDuplicateRatio * 100).toFixed(1)}% (cache=${cacheScan.duplicateItems}/${cacheScan.totalItems}, intel=${intelScan.intelDuplicateEvents}/${intelScan.intelWindowEvents}) exceeds <1% target`,
      )
    }
    if (intelScan.firstSeenViolations > 0) {
      zeroDupIssues.push(
        `${intelScan.firstSeenViolations} record(s) violated firstSeenAt immutability`,
      )
    }
    const zeroDuplicates: AccuracyDimensionScore = {
      score: zeroDuplicatesScore,
      maxScore: 20,
      status: dimensionStatus(zeroDuplicatesScore, 20),
      summary: `Duplicate ratio ${(effectiveDuplicateRatio * 100).toFixed(1)}%, firstSeenAt violations=${intelScan.firstSeenViolations}`,
      issues: zeroDupIssues,
    }

    // ── Build digest & export pack for Dimensions 2, 3, and 5 ───────────────────────
    const digest: DailyDigest = opts.digestOverride
      ? opts.digestOverride
      : knowledge
        ? buildDailyDigest(knowledge, {
            hours: windowHours,
            limit: 8,
            maxEventAgeDays,
            ...(namespace ? { namespace } : {}),
            ...(opts.trackKeywords ? { trackKeywords: opts.trackKeywords } : {}),
            nowIso: generatedAt,
          })
        : {
            stats: {
              rawEventCount: 0,
              consolidatedEventCount: 0,
              selectedCount: 0,
              compressionRatio: 0,
              windowHours,
              generatedAt,
              earliestFirstSeenAt: null,
            },
            cards: [],
            blindspotCard: null,
            contradictions: [],
          }

    const pack: PinnedExportPack = buildPinnedExportPack({
      ...(knowledge ? { knowledge } : {}),
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
      ...(streamDbPath ? { streamDbPath } : {}),
      ...(sourceHealthPath ? { sourceHealthPath } : {}),
      days,
      hours: windowHours,
      limit: 8,
      channel,
      ...(namespace ? { namespace } : {}),
      nowIso: generatedAt,
    })

    // ── Dimension 2: freshnessAndIncrement (max 20) ─────────────────────────────────
    const evaluatedDigestCards = [...digest.cards]
    if (digest.blindspotCard && !evaluatedDigestCards.some((c) => c.id === digest.blindspotCard!.id)) {
      evaluatedDigestCards.push(digest.blindspotCard)
    }
    const digestTotalCards = evaluatedDigestCards.length
    let digestFreshCards = 0
    let digestStaleCards = 0
    let digestNportCards = 0
    let digestEmptySummaryCards = 0
    let digestStubSummaryCards = 0
    let blindspotInvalid = false

    const maxAgeMs = maxEventAgeDays * 86_400_000
    for (const card of evaluatedDigestCards) {
      const isNport =
        card.sourceSchema === 'primary_sec_filings' &&
        (NPORT_RE.test(card.title) || /\bn[-_]?port\b/i.test(card.title))
      if (isNport) digestNportCards += 1

      const trueMs = parseIsoMs(card.publishedAt) ?? parseIsoMs(card.firstSeenAt) ?? parseIsoMs(card.observedAt)
      const isFresh = !isNport && (trueMs === null || nowMs - trueMs <= maxAgeMs)
      if (isFresh) digestFreshCards += 1
      else digestStaleCards += 1

      if (!nonEmptyString(card.summary)) digestEmptySummaryCards += 1
      if (!isSubstantiveSummary(card.summary)) digestStubSummaryCards += 1
    }

    let freshnessSubScore = 12
    let summarySubScore = 8
    const freshIssues: string[] = []
    if (digestTotalCards === 0) {
      freshnessSubScore = 6
      summarySubScore = 4
      freshIssues.push(`Daily digest returned 0 cards in the trailing ${windowHours}h window`)
    } else {
      freshnessSubScore = round2(12 * (digestFreshCards / digestTotalCards))
      if (digestNportCards > 0) {
        freshnessSubScore = Math.max(0, round2(freshnessSubScore - digestNportCards * 3))
        freshIssues.push(`${digestNportCards} quarterly N-PORT holding(s) leaked into daily digest Top 8 / blindspot`)
      }
      if (digestStaleCards > 0) {
        freshIssues.push(`${digestStaleCards}/${digestTotalCards} digest card(s) exceeded ${maxEventAgeDays}d freshness window`)
      }
      const substantiveCount = digestTotalCards - digestStubSummaryCards
      summarySubScore = round2(8 * (substantiveCount / digestTotalCards))
      if (digestStubSummaryCards > 0) {
        freshIssues.push(
          `${digestStubSummaryCards}/${digestTotalCards} digest card(s) failed substantive summary check (<30 chars, photo/credit stub, or raw URL/EDGAR dump)`,
        )
      }
      if (digest.blindspotCard) {
        const bsRoutine = isRoutineSecFiling(digest.blindspotCard)
        const bsBadSummary = !isSubstantiveSummary(digest.blindspotCard.summary)
        if (bsRoutine || bsBadSummary) {
          blindspotInvalid = true
          freshnessSubScore = Math.max(0, round2(freshnessSubScore - 3))
          freshIssues.push(
            bsRoutine
              ? `blindspotCard "${digest.blindspotCard.title}" is a routine SEC Form 3/4/5/6-K filing`
              : `blindspotCard "${digest.blindspotCard.title}" has a stub or raw URL summary`,
          )
        }
      }
    }
    const freshnessScore = round2(freshnessSubScore + summarySubScore)
    const freshnessAndIncrement: AccuracyDimensionScore = {
      score: freshnessScore,
      maxScore: 20,
      status: dimensionStatus(freshnessScore, 20),
      summary: `${digestFreshCards}/${digestTotalCards} fresh cards, ${digestStubSummaryCards} stub/empty summaries, ${digestNportCards} N-PORT leaks${blindspotInvalid ? ', invalid blindspot' : ''}`,
      issues: freshIssues,
    }

    // ── Dimension 3: trackPrecision (max 20, Rubric v1.1 anti-inflation) ────────────
    // Split into:
    //   - Top 8 Digest Card Track Relevance (max 12 pts)
    //   - primaryCapitalTable Cleanliness & Coverage (max 8 pts; capped at 4/8 when empty in 30d window)
    let digestOnTrackCards = 0
    let digestOffTrackCards = 0
    let topDigestNportCards = 0
    for (const card of digest.cards) {
      const isNport =
        card.sourceSchema === 'primary_sec_filings' &&
        (NPORT_RE.test(card.title) || /\bn[-_]?port\b/i.test(card.title))
      if (isNport) topDigestNportCards += 1
      const onTrack =
        typeof card.onTrack === 'boolean' && !opts.trackKeywords
          ? card.onTrack
          : isOnTrackCard(card, opts.trackKeywords)
      if (onTrack && !isNport) digestOnTrackCards += 1
      else digestOffTrackCards += 1
    }

    const capitalRows = pack.primaryCapitalTable
    const companyCounts = new Map<string, number>()
    let capitalTableEmptySummaryRows = 0
    let capitalTableOffTrackRows = 0
    for (const row of capitalRows) {
      const ck = normalizeCompanyKey(row.company)
      companyCounts.set(ck, (companyCounts.get(ck) ?? 0) + 1)
      if (!nonEmptyString(row.plainSummaryZh)) capitalTableEmptySummaryRows += 1
      if (!nonEmptyString(row.company) || !nonEmptyString(row.date)) capitalTableOffTrackRows += 1
    }
    let capitalTableDuplicateCompanies = 0
    for (const cnt of companyCounts.values()) {
      if (cnt > 1) capitalTableDuplicateCompanies += cnt - 1
    }

    const trackIssues: string[] = []
    let digestTrackSubScore = 4
    if (digest.cards.length === 0) {
      trackIssues.push('No daily digest cards available to evaluate Top-K track relevance')
    } else {
      const onTrackRatio = Math.max(0, (digestOnTrackCards - topDigestNportCards) / digest.cards.length)
      digestTrackSubScore = round2(12 * onTrackRatio)
      if (digestOffTrackCards > 0) {
        trackIssues.push(
          `${digestOffTrackCards}/${digest.cards.length} Top-${digest.cards.length} digest card(s) are off-topic generalist articles`,
        )
      }
    }

    let capitalTableSubScore = 4
    if (capitalRows.length === 0) {
      capitalTableSubScore = 4
      trackIssues.push(
        `primaryCapitalTable has 0 rows in trailing ${days}d window (capital-table subscore capped at 4/8)`,
      )
    } else {
      const capitalDefects =
        capitalTableDuplicateCompanies + capitalTableEmptySummaryRows + capitalTableOffTrackRows
      const capitalCleanRatio = Math.max(0, (capitalRows.length - capitalDefects) / capitalRows.length)
      capitalTableSubScore = round2(8 * capitalCleanRatio)
    }

    if (capitalTableDuplicateCompanies > 0) {
      trackIssues.push(`${capitalTableDuplicateCompanies} unconsolidated duplicate company row(s) in primaryCapitalTable`)
    }
    if (capitalTableEmptySummaryRows > 0) {
      trackIssues.push(`${capitalTableEmptySummaryRows} primaryCapitalTable row(s) missing plainSummaryZh`)
    }
    if (capitalTableOffTrackRows > 0) {
      trackIssues.push(`${capitalTableOffTrackRows} malformed or off-track row(s) in primaryCapitalTable`)
    }

    let trackPrecisionScore = round2(digestTrackSubScore + capitalTableSubScore)
    // Severe off-topic dilution (>= 50% off-topic in Top K) caps trackPrecision at 10/20
    if (digest.cards.length > 0 && digestOffTrackCards / digest.cards.length >= 0.5) {
      trackPrecisionScore = Math.min(10, trackPrecisionScore)
    }

    const trackPrecision: AccuracyDimensionScore = {
      score: trackPrecisionScore,
      maxScore: 20,
      status: dimensionStatus(trackPrecisionScore, 20),
      summary: `${digestOnTrackCards}/${digest.cards.length} Top-K on-track cards, ${capitalRows.length} capital rows (${capitalTableDuplicateCompanies} duplicate companies)`,
      issues: trackIssues,
    }

    // ── Dimension 4: intelligenceDistillation (max 25) ──────────────────────────────
    const intelDist = scanIntelligenceDistillation(knowledge, nowMs, namespace)
    const distIssues: string[] = []

    // L2 cross-source folding (max 10)
    let l2Score = 0
    if (intelDist.l2FoldedEvents7d >= 3 || (intelDist.l2FoldedEvents7d >= 2 && intelDist.l2FoldRate7d >= 0.05)) {
      l2Score = 10
    } else if (intelDist.l2FoldedEvents7d > 0) {
      l2Score = round2((intelDist.l2FoldedEvents7d / 3) * 10)
    }
    if (l2Score < 10) {
      distIssues.push(
        `L2 cross-source folding low: ${intelDist.l2FoldedEvents7d}/${intelDist.l2Events7d} folded events (${(intelDist.l2FoldRate7d * 100).toFixed(1)}%) in trailing 7d`,
      )
    }

    // L4 cross-camp bridging + fresh blindspots (max 9, target >= 3 combined)
    const l4ValidTotal = intelDist.l4BridgedEvents7d + intelDist.l4FreshBlindspots7d
    const l4Score = Math.min(9, round2((l4ValidTotal / 3) * 9))
    if (l4Score < 9) {
      distIssues.push(
        `L4 bridging/blindspots below target (>=3): ${intelDist.l4BridgedEvents7d} bridged + ${intelDist.l4FreshBlindspots7d} fresh blindspots in trailing 7d`,
      )
    }

    // L3 real cross-day contradictions (max 6, trailing 14d)
    const l3Score =
      intelDist.l3Contradictions14d >= 2 ? 6 : intelDist.l3Contradictions14d === 1 ? 4.5 : 0
    if (l3Score < 6) {
      distIssues.push(
        `L3 cross-day contradictions low: ${intelDist.l3Contradictions14d} superseded belief(s) in trailing 14d`,
      )
    }

    const distillationScore = round2(l2Score + l4Score + l3Score)
    const intelligenceDistillation: AccuracyDimensionScore = {
      score: distillationScore,
      maxScore: 25,
      status: dimensionStatus(distillationScore, 25),
      summary: `L2 folded=${intelDist.l2FoldedEvents7d} (${(intelDist.l2FoldRate7d * 100).toFixed(1)}%), L4 bridged=${intelDist.l4BridgedEvents7d} blindspots=${intelDist.l4FreshBlindspots7d}, L3 contradictions=${intelDist.l3Contradictions14d}`,
      issues: distIssues,
    }

    // ── Dimension 5: engineeringHygiene (max 15) ────────────────────────────────────
    const healthScan = scanSourceHealthAndWebhooks(sourceHealthPath, knowledge, cutoff7dIso)
    const leakLabels = scanExportPackLeaks(pack)
    const hygieneIssues: string[] = []

    const errorRate = 1 - healthScan.sourceHealthRatio
    const sourceHealthSubScore =
      errorRate <= 0.05 ? 6 : Math.max(0, round2(6 * (1 - (errorRate - 0.05) / 0.45)))
    if (errorRate > 0.05) {
      hygieneIssues.push(
        `${healthScan.sourcesUnhealthy}/${healthScan.sourcesTotal} source(s) unhealthy (${(errorRate * 100).toFixed(1)}% error/degraded rate)`,
      )
    }

    let webhookSubScore = 4
    if (healthScan.webhookSuccessRate !== null) {
      if (healthScan.webhookSuccessRate >= 0.99) {
        webhookSubScore = 4
      } else {
        webhookSubScore = Math.max(0, round2(4 * healthScan.webhookSuccessRate))
        hygieneIssues.push(
          `Webhook delivery success rate ${(healthScan.webhookSuccessRate * 100).toFixed(1)}% (${healthScan.webhookDeliveriesSucceeded}/${healthScan.webhookDeliveriesTotal}) below 99% target`,
        )
      }
    }

    const leakSubScore = leakLabels.length === 0 ? 5 : 0
    if (leakLabels.length > 0) {
      hygieneIssues.push(`Export pack leaked sensitive pattern(s): ${leakLabels.join(', ')}`)
    }

    const hygieneScore = round2(sourceHealthSubScore + webhookSubScore + leakSubScore)
    const engineeringHygiene: AccuracyDimensionScore = {
      score: hygieneScore,
      maxScore: 15,
      status: dimensionStatus(hygieneScore, 15),
      summary: `Source health ${(healthScan.sourceHealthRatio * 100).toFixed(1)}%, webhooks=${
        healthScan.webhookSuccessRate === null
          ? 'n/a'
          : `${(healthScan.webhookSuccessRate * 100).toFixed(1)}%`
      }, leaks=${leakLabels.length}`,
      issues: hygieneIssues,
    }

    const dimensions: AccuracyEvalDimensions = {
      zeroDuplicates,
      freshnessAndIncrement,
      trackPrecision,
      intelligenceDistillation,
      engineeringHygiene,
    }

    const totalScore = round1(
      zeroDuplicates.score +
        freshnessAndIncrement.score +
        trackPrecision.score +
        intelligenceDistillation.score +
        engineeringHygiene.score,
    )

    const recommendations: Record<keyof AccuracyEvalDimensions, string> = {
      zeroDuplicates:
        'Ensure catalog-diff html-next-data monitors use emit_on_modify=false, strip volatile engagement fields, and preserve earliest firstSeenAt on upsert.',
      freshnessAndIncrement:
        'Enforce trueEventAt maxEventAgeDays filtering, exclude quarterly N-PORT filings from daily digest Top 8/blindspot, and guarantee non-empty card summaries.',
      trackPrecision:
        'Consolidate multi-quarter N-PORT filings into one row per normalized company with QoQ price trends and filter off-track records.',
      intelligenceDistillation:
        'Enable cross-cycle 48h L2 folding, news-cluster L4 bridging/blindspot evaluation, and subject-entity extraction for L3 cross-day contradictions.',
      engineeringHygiene:
        'Quarantine or fix failing sources, investigate webhook failures, and ensure all export pack URLs/text pass sanitizePublicText/sanitizeUrl.',
    }

    const topAttributions: AccuracyAttribution[] = (
      Object.entries(dimensions) as Array<[keyof AccuracyEvalDimensions, AccuracyDimensionScore]>
    )
      .map(([dim, val]) => ({
        dimension: dim,
        lostPoints: round2(val.maxScore - val.score),
        reason: val.issues[0] ?? val.summary,
        recommendation: recommendations[dim],
      }))
      .filter((a) => a.lostPoints > 0)
      .sort((a, b) => b.lostPoints - a.lostPoints)
      .slice(0, 3)

    return {
      rubricVersion: ACCURACY_RUBRIC_VERSION,
      generatedAt,
      windowHours,
      totalScore,
      targetScore,
      passed: totalScore >= targetScore,
      dimensions,
      topAttributions,
      metrics: {
        windowHours,
        cacheTotalItems: cacheScan.totalItems,
        cacheDuplicateItems: cacheScan.duplicateItems,
        cacheDuplicateRatio: round2(cacheScan.duplicateRatio),
        intelWindowEvents: intelScan.intelWindowEvents,
        intelDuplicateEvents: intelScan.intelDuplicateEvents,
        intelDuplicateRatio: round2(intelScan.intelDuplicateRatio),
        effectiveDuplicateRatio: round2(effectiveDuplicateRatio),
        firstSeenViolations: intelScan.firstSeenViolations,
        digestTotalCards,
        digestFreshCards,
        digestStaleCards,
        digestNportCards,
        digestEmptySummaryCards,
        digestStubSummaryCards,
        digestOnTrackCards,
        digestOffTrackCards,
        blindspotInvalid,
        capitalTableRows: capitalRows.length,
        capitalTableDuplicateCompanies,
        capitalTableEmptySummaryRows,
        capitalTableOffTrackRows,
        l2Events7d: intelDist.l2Events7d,
        l2FoldedEvents7d: intelDist.l2FoldedEvents7d,
        l2FoldRate7d: round2(intelDist.l2FoldRate7d),
        l4BridgedEvents7d: intelDist.l4BridgedEvents7d,
        l4FreshBlindspots7d: intelDist.l4FreshBlindspots7d,
        l3Contradictions14d: intelDist.l3Contradictions14d,
        sourcesTotal: healthScan.sourcesTotal,
        sourcesUnhealthy: healthScan.sourcesUnhealthy,
        sourceHealthRatio: round2(healthScan.sourceHealthRatio),
        webhookDeliveriesTotal: healthScan.webhookDeliveriesTotal,
        webhookDeliveriesSucceeded: healthScan.webhookDeliveriesSucceeded,
        webhookSuccessRate:
          healthScan.webhookSuccessRate === null ? null : round2(healthScan.webhookSuccessRate),
        exportSensitiveLeaks: leakLabels.length,
      },
    }
  } finally {
    ownedDb?.close()
  }
}

/** Render an `AccuracyEvalReport` as a clean, reproducible Markdown scorecard. */
export function renderAccuracyEvalMarkdown(report: AccuracyEvalReport): string {
  const verdict = report.passed ? 'PASS' : 'FAIL'
  const lines: string[] = [
    `# Stream Accuracy Evaluation (Rubric v${report.rubricVersion})`,
    '',
    `- **Score**: **${report.totalScore.toFixed(1)} / 100** (Target: >= ${report.targetScore}) — **${verdict}**`,
    `- **Window**: trailing ${report.windowHours}h`,
    `- **Generated**: ${report.generatedAt}`,
    '',
    '## Dimension Breakdown',
    '',
    '| Dimension | Score | Max | Status | Summary |',
    '| --- | ---: | ---: | --- | --- |',
  ]

  const rows: Array<[string, AccuracyDimensionScore]> = [
    ['1. Zero Duplicates & Immutability', report.dimensions.zeroDuplicates],
    ['2. Freshness & Increment', report.dimensions.freshnessAndIncrement],
    ['3. Track Precision & Consolidation', report.dimensions.trackPrecision],
    ['4. Intelligence Distillation (L2/L3/L4)', report.dimensions.intelligenceDistillation],
    ['5. Engineering Hygiene & Sanitization', report.dimensions.engineeringHygiene],
  ]

  for (const [label, dim] of rows) {
    lines.push(
      `| ${label} | ${dim.score.toFixed(1)} | ${dim.maxScore} | ${dim.status.toUpperCase()} | ${dim.summary.replace(/\|/g, '\\|')} |`,
    )
  }

  lines.push('', '## Top Error Attributions', '')
  if (report.topAttributions.length === 0) {
    lines.push('_No point deductions — perfect 100/100 score._', '')
  } else {
    report.topAttributions.forEach((attr, idx) => {
      lines.push(
        `${idx + 1}. **${attr.dimension}** (-${attr.lostPoints.toFixed(1)} pts): ${attr.reason}`,
      )
      lines.push(`   - Recommendation: ${attr.recommendation}`)
    })
    lines.push('')
  }

  const m = report.metrics
  lines.push(
    '## Raw Metrics',
    '',
    `- **Cache Duplicates (${m.windowHours}h)**: ${m.cacheDuplicateItems}/${m.cacheTotalItems} (${(m.cacheDuplicateRatio * 100).toFixed(1)}%)`,
    `- **Intel Event Duplicates (${m.windowHours}h)**: ${m.intelDuplicateEvents}/${m.intelWindowEvents} (${(m.intelDuplicateRatio * 100).toFixed(1)}%) | firstSeenAt violations: ${m.firstSeenViolations}`,
    `- **Daily Digest**: ${m.digestFreshCards}/${m.digestTotalCards} fresh | on_track=${m.digestOnTrackCards} off_track=${m.digestOffTrackCards} | stale=${m.digestStaleCards} | n_port_leaks=${m.digestNportCards} | stub_summaries=${m.digestStubSummaryCards} | invalid_blindspot=${m.blindspotInvalid}`,
    `- **Primary Capital Table**: ${m.capitalTableRows} rows | duplicate_companies=${m.capitalTableDuplicateCompanies} | empty_summaries=${m.capitalTableEmptySummaryRows}`,
    `- **Intelligence Distillation**: L2 folded(7d)=${m.l2FoldedEvents7d}/${m.l2Events7d} (${(m.l2FoldRate7d * 100).toFixed(1)}%) | L4 bridged(7d)=${m.l4BridgedEvents7d} | L4 fresh_blindspots(7d)=${m.l4FreshBlindspots7d} | L3 contradictions(14d)=${m.l3Contradictions14d}`,
    `- **Engineering Hygiene**: sources=${m.sourcesTotal - m.sourcesUnhealthy}/${m.sourcesTotal} healthy | webhooks=${
      m.webhookSuccessRate === null
        ? 'n/a (0 deliveries)'
        : `${m.webhookDeliveriesSucceeded}/${m.webhookDeliveriesTotal} (${(m.webhookSuccessRate * 100).toFixed(1)}%)`
    } | export_leaks=${m.exportSensitiveLeaks}`,
  )

  return `${lines.join('\n')}\n`
}

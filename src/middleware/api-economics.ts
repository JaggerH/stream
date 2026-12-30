/**
 * Native API Economics Collector (OpenRouter + Requesty) & 1GW GB300 ROIC Benchmark.
 *
 * Zero-credential dual-platform collector (pure HTTP GET — no browser, no API key):
 *   1) OpenRouter: `/api/v1/models` + `/rankings` (Next.js RSC weekly usage payload)
 *   2) Requesty:   `/v1/models` + `/rankings` (Next.js RSC 40-model x 10-week telemetry)
 *
 * Computes volume-weighted blended API prices aligned with the 1GW GB300 datacenter
 * ROIC methodology (80% input with 85% cache hit + 20% output), classifies price tiers,
 * detects newly launched models (<=30d), and idempotently upserts all 3 native Stream
 * Custom Schemas (`api_weighted_index`, `api_usage_snapshots`, `api_model_prices_monthly`).
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CustomSchemaStore, RegisterSchemaInput } from '../knowledge/record-store.ts'

export const API_ECONOMICS_ENDPOINTS = {
  openrouterModels: 'https://openrouter.ai/api/v1/models',
  openrouterRankings: 'https://openrouter.ai/rankings',
  requestyModels: 'https://router.requesty.ai/v1/models',
  requestyRankings: 'https://www.requesty.ai/rankings',
} as const

export const API_ECONOMICS_USER_AGENT =
  'Stream-ApiEconomics/1.0 (+https://github.com/JaggerH/stream)'

export const API_ECONOMICS_SOURCE_ID = 'api-economics:native'

/** 1GW GB300 datacenter ROIC benchmark & blended pricing constants. */
export const API_ECONOMICS_CONSTANTS = {
  /** Annual capacity in billion Mtok/yr (30.4B USD / $1.75 per Mtok). */
  CAP_B_MTOK_PER_YR: 17.3714285714,
  /** Annual fixed cost in $B (depreciation + power + ops -> $0.44/Mtok breakeven). */
  FIXED_COST_B_USD: 7.6,
  /** Capital invested per 1GW cluster in $B. */
  CAPEX_B_USD: 39.0,
  /** After-tax factor matching $1.75 -> 46.0% ROIC and $1.00 -> 19.7% ROIC. */
  AFTER_TAX_FACTOR: 0.7868421053,
  INPUT_WEIGHT: 0.8,
  OUTPUT_WEIGHT: 0.2,
  CACHE_HIT_RATE: 0.85,
  UNCACHED_RATE: 0.15,
  BENCHMARK_USD: 1.75,
  WATCH_USD: 1.0,
  BREAKEVEN_USD: 0.44,
  TIER_FLAGSHIP_USD: 3.0,
  TIER_MID_USD: 1.0,
  NEW_MODEL_DAYS: 30,
} as const

export const CLOSED_WEIGHT_VENDORS = new Set([
  'openai',
  'anthropic',
  'google',
  'x-ai',
  'xai',
  'amazon',
  'cohere',
])

export const OPEN_WEIGHT_VENDORS = new Set([
  'deepseek',
  'qwen',
  'z-ai',
  'zai',
  'moonshotai',
  'minimax',
  'tencent',
  'meta',
  'mistralai',
  'nvidia',
  'baidu',
  'alibaba',
])

const DIRECT_REQUESTY_VENDORS = [
  'openai/',
  'anthropic/',
  'google/',
  'deepseek/',
  'xai/',
  'alibaba/',
  'zai/',
] as const

export type ApiEconomicsPlatform = 'openrouter' | 'requesty'
export type PriceTier = 'flagship' | 'mid' | 'economy'
export type UsageTier = PriceTier | 'free' | 'unmatched'
export type RoicStatusZone = 'benchmark' | 'watch' | 'redline' | 'breakeven_breach' | 'unknown'

export interface OneGwMetrics {
  implied1gwRevBUsd: number | null
  implied1gwEbitBUsd: number | null
  implied1gwNopatBUsd: number | null
  implied1gwRoicPct: number | null
  statusZone: RoicStatusZone
}

export interface CatalogPriceEntry {
  platform: ApiEconomicsPlatform
  modelId: string
  canonicalSlug: string
  modelName: string
  vendor: string
  openWeights: boolean
  createdDate: string | null
  inputPerM: number
  cacheReadPerM: number | null
  outputPerM: number
  hasCachePrice: boolean
  articleBlendedUsd: number
  tier: PriceTier
}

export interface UsageSnapshotEntry {
  platform: ApiEconomicsPlatform
  periodType: 'week' | 'rolling_10w'
  periodKey: string
  modelKey: string
  matchedModelId: string | null
  modelName: string
  vendor: string
  openWeights: boolean
  variant: string
  promptTokens: number | null
  completionTokens: number | null
  totalTokens: number | null
  requestCount: number | null
  tokenSharePct: number | null
  spendSharePct: number | null
  articleBlendedUsd: number | null
  realizedBlendedUsd: number | null
  cacheHitRatePct: number | null
  tier: UsageTier
  createdDate: string | null
  isNew30d: boolean
}

export interface WeightedIndexEntry {
  asOfDate: string
  platform: ApiEconomicsPlatform
  periodKey: string
  paidModelCount: number
  allPaidArticleWeightedUsd: number | null
  closedOnlyArticleWeightedUsd: number | null
  openOnlyArticleWeightedUsd: number | null
  newModels30dWeightedUsd: number | null
  newModels30dSharePct: number
  closedSharePct: number
  realizedBlendedUsd: number | null
  tierFlagshipSharePct: number
  tierMidSharePct: number
  tierEconomySharePct: number
  all1gwRevBUsd: number | null
  all1gwRoicPct: number | null
  allStatusZone: RoicStatusZone
  closed1gwRevBUsd: number | null
  closed1gwRoicPct: number | null
  closedStatusZone: RoicStatusZone
}

export interface ApiWeightedIndexRecord extends Record<string, unknown> {
  recordKey: string
  platform: ApiEconomicsPlatform
  periodKey: string
  asOfDate: string
  paidModelCount: number
  allPaidArticleWeightedUsd: number | null
  closedOnlyArticleWeightedUsd: number | null
  openOnlyArticleWeightedUsd: number | null
  newModels30dWeightedUsd: number | null
  newModels30dSharePct: number
  closedSharePct: number
  realizedBlendedUsd: number | null
  tierFlagshipSharePct: number
  tierMidSharePct: number
  tierEconomySharePct: number
  all1gwRevBUsd: number | null
  all1gwRoicPct: number | null
  allStatusZone: RoicStatusZone
  closed1gwRevBUsd: number | null
  closed1gwRoicPct: number | null
  closedStatusZone: RoicStatusZone
  plainSummaryZh: string
  observedAt: string
}

export interface ApiUsageSnapshotRecord extends Record<string, unknown> {
  recordKey: string
  platform: ApiEconomicsPlatform
  periodType: 'week' | 'rolling_10w'
  periodKey: string
  modelKey: string
  matchedModelId: string | null
  modelName: string
  vendor: string
  openWeights: boolean
  variant: string
  tier: UsageTier
  articleBlendedUsd: number | null
  realizedBlendedUsd: number | null
  tokenSharePct: number | null
  spendSharePct: number | null
  promptTokens: number | null
  completionTokens: number | null
  totalTokens: number | null
  requestCount: number | null
  cacheHitRatePct: number | null
  createdDate: string | null
  isNew30d: boolean
  observedAt: string
}

export interface ApiModelPriceMonthlyRecord extends Record<string, unknown> {
  recordKey: string
  priceMonth: string
  platform: ApiEconomicsPlatform
  modelId: string
  canonicalSlug: string
  modelName: string
  vendor: string
  openWeights: boolean
  createdDate: string | null
  inputPerM: number
  cacheReadPerM: number | null
  outputPerM: number
  hasCachePrice: boolean
  articleBlendedUsd: number
  tier: PriceTier
  observedAt: string
}

export interface PlatformCollectionStatus {
  platform: ApiEconomicsPlatform
  ok: boolean
  error?: string
  warnings: string[]
  catalogCount: number
  usageCount: number
  indexCount: number
  durationMs: number
}

export interface SchemaWriteStats {
  schemaId: string
  count: number
  inserted: number
  updated: number
  unchanged: number
  status?: number
  error?: string
}

export interface ApiEconomicsSyncResult {
  ok: boolean
  target: 'http' | 'sqlite'
  location: string
  schemas: Record<string, { ok: boolean; status?: number; error?: string }>
  ingested: Record<string, SchemaWriteStats>
  errors: string[]
}

export interface ApiEconomicsSnapshot {
  ok: boolean
  status: 'ok' | 'partial' | 'failed'
  generatedAt: string
  asOfDate: string
  priceMonth: string
  methodology: {
    articleFormula: string
    benchmarksUsdPerMtok: {
      msBaseline: number
      roicRedline: number
      accountingBreakeven: number
    }
    tiersUsdPerMtok: {
      flagship: string
      mid: string
      economy: string
    }
    cluster1gw: {
      capexBUsd: number
      fixedCostBUsd: number
      annualCapacityBMtok: number
      afterTaxFactor: number
    }
  }
  platforms: {
    openrouter: PlatformCollectionStatus
    requesty: PlatformCollectionStatus
  }
  warnings: string[]
  errors: string[]
  catalogCounts: {
    openrouterStandardModels: number
    requestyModels: number
  }
  requestyPlatform10w: Record<string, unknown> | null
  indexOpenrouterLatest: WeightedIndexEntry | null
  indexRequestyWeekly: WeightedIndexEntry[]
  openrouterTop20: UsageSnapshotEntry[]
  requestyLatestWeekTop20: UsageSnapshotEntry[]
  newModels30d: {
    openrouter: UsageSnapshotEntry[]
    requesty: UsageSnapshotEntry[]
  }
  sync: ApiEconomicsSyncResult | null
}

export interface ApiEconomicsCollectionResult extends ApiEconomicsSnapshot {
  records: {
    index: ApiWeightedIndexRecord[]
    usage: ApiUsageSnapshotRecord[]
    pricesMonthly: ApiModelPriceMonthlyRecord[]
  }
}

// ── Native Stream Custom Schema Definitions ──────────────────────────────────────

export const API_WEIGHTED_INDEX_SCHEMA: RegisterSchemaInput = {
  schemaId: 'api_weighted_index',
  name: 'API Weighted Price Index & 1GW ROIC Ruler',
  description:
    'Volume-weighted blended API prices (80/20 + 85% cache ruler) across OpenRouter & Requesty with implied 1GW GB300 revenue and ROIC.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'platform', 'periodKey'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      platform: { type: 'string' },
      periodKey: { type: 'string' },
      asOfDate: { type: 'string' },
      paidModelCount: { type: 'integer' },
      allPaidArticleWeightedUsd: { type: ['number', 'null'] },
      closedOnlyArticleWeightedUsd: { type: ['number', 'null'] },
      openOnlyArticleWeightedUsd: { type: ['number', 'null'] },
      newModels30dWeightedUsd: { type: ['number', 'null'] },
      newModels30dSharePct: { type: ['number', 'null'] },
      closedSharePct: { type: ['number', 'null'] },
      realizedBlendedUsd: { type: ['number', 'null'] },
      tierFlagshipSharePct: { type: ['number', 'null'] },
      tierMidSharePct: { type: ['number', 'null'] },
      tierEconomySharePct: { type: ['number', 'null'] },
      all1gwRevBUsd: { type: ['number', 'null'] },
      all1gwRoicPct: { type: ['number', 'null'] },
      allStatusZone: { type: 'string' },
      closed1gwRevBUsd: { type: ['number', 'null'] },
      closed1gwRoicPct: { type: ['number', 'null'] },
      closedStatusZone: { type: 'string' },
      plainSummaryZh: { type: 'string' },
      observedAt: { type: 'string' },
    },
  },
}

export const API_USAGE_SNAPSHOTS_SCHEMA: RegisterSchemaInput = {
  schemaId: 'api_usage_snapshots',
  name: 'API Model Token Usage & Price Snapshots',
  description:
    'Top routed LLM token volume, share, pricing, and new-model tracking from OpenRouter and Requesty.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'platform', 'periodKey', 'modelKey'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      platform: { type: 'string' },
      periodType: { type: 'string' },
      periodKey: { type: 'string' },
      modelKey: { type: 'string' },
      matchedModelId: { type: ['string', 'null'] },
      modelName: { type: 'string' },
      vendor: { type: 'string' },
      openWeights: { type: 'boolean' },
      variant: { type: 'string' },
      tier: { type: 'string' },
      articleBlendedUsd: { type: ['number', 'null'] },
      realizedBlendedUsd: { type: ['number', 'null'] },
      tokenSharePct: { type: ['number', 'null'] },
      spendSharePct: { type: ['number', 'null'] },
      promptTokens: { type: ['integer', 'null'] },
      completionTokens: { type: ['integer', 'null'] },
      totalTokens: { type: ['integer', 'null'] },
      requestCount: { type: ['integer', 'null'] },
      cacheHitRatePct: { type: ['number', 'null'] },
      createdDate: { type: ['string', 'null'] },
      isNew30d: { type: 'boolean' },
      observedAt: { type: 'string' },
    },
  },
}

export const API_MODEL_PRICES_MONTHLY_SCHEMA: RegisterSchemaInput = {
  schemaId: 'api_model_prices_monthly',
  name: 'API Monthly Model Price Catalog',
  description:
    'Monthly archived LLM API pricing catalog across OpenRouter (standard non-variant IDs) and Requesty with 80/20 + 85% cache blended rates and tiering.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'priceMonth', 'platform', 'modelId'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      priceMonth: { type: 'string' },
      platform: { type: 'string' },
      modelId: { type: 'string' },
      canonicalSlug: { type: 'string' },
      modelName: { type: 'string' },
      vendor: { type: 'string' },
      openWeights: { type: 'boolean' },
      createdDate: { type: ['string', 'null'] },
      inputPerM: { type: 'number' },
      cacheReadPerM: { type: ['number', 'null'] },
      outputPerM: { type: 'number' },
      hasCachePrice: { type: 'boolean' },
      articleBlendedUsd: { type: 'number' },
      tier: { type: 'string' },
      observedAt: { type: 'string' },
    },
  },
}

export const API_ECONOMICS_SCHEMAS: readonly RegisterSchemaInput[] = [
  API_WEIGHTED_INDEX_SCHEMA,
  API_USAGE_SNAPSHOTS_SCHEMA,
  API_MODEL_PRICES_MONTHLY_SCHEMA,
]

// ── Pure Mathematical & Parsing Primitives ───────────────────────────────────────

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/**
 * Exact 1GW article blended price formula (USD per 1M tokens):
 *   0.80 * (0.85 * P_cache + 0.15 * P_in) + 0.20 * P_out
 * Falls back to `P_in` when `P_cache` is missing/null/unavailable and reports `hasCachePrice: false`.
 */
export function computeArticleBlendedUsd(
  inputPerM: number,
  cacheReadPerM: number | null | undefined,
  outputPerM: number,
): { articleBlendedUsd: number; hasCachePrice: boolean } {
  const hasCachePrice =
    typeof cacheReadPerM === 'number' && Number.isFinite(cacheReadPerM) && cacheReadPerM >= 0
  const effCache = hasCachePrice ? cacheReadPerM : inputPerM
  const effIn =
    API_ECONOMICS_CONSTANTS.CACHE_HIT_RATE * effCache +
    API_ECONOMICS_CONSTANTS.UNCACHED_RATE * inputPerM
  const blended =
    API_ECONOMICS_CONSTANTS.INPUT_WEIGHT * effIn +
    API_ECONOMICS_CONSTANTS.OUTPUT_WEIGHT * outputPerM
  return { articleBlendedUsd: blended, hasCachePrice }
}

export function articleBlendedUsd(
  inputPerM: number,
  cacheReadPerM: number | null | undefined,
  outputPerM: number,
): number {
  return computeArticleBlendedUsd(inputPerM, cacheReadPerM, outputPerM).articleBlendedUsd
}

export function classifyPriceTier(blendedUsd: number): PriceTier {
  if (blendedUsd >= API_ECONOMICS_CONSTANTS.TIER_FLAGSHIP_USD) return 'flagship'
  if (blendedUsd >= API_ECONOMICS_CONSTANTS.TIER_MID_USD) return 'mid'
  return 'economy'
}

export function calc1gwMetrics(blendedUsd: number | null | undefined): OneGwMetrics {
  if (blendedUsd === null || blendedUsd === undefined || !Number.isFinite(blendedUsd)) {
    return {
      implied1gwRevBUsd: null,
      implied1gwEbitBUsd: null,
      implied1gwNopatBUsd: null,
      implied1gwRoicPct: null,
      statusZone: 'unknown',
    }
  }
  const rev = API_ECONOMICS_CONSTANTS.CAP_B_MTOK_PER_YR * blendedUsd
  const ebit = rev - API_ECONOMICS_CONSTANTS.FIXED_COST_B_USD
  const nopat = ebit > 0 ? ebit * API_ECONOMICS_CONSTANTS.AFTER_TAX_FACTOR : ebit
  const roic = (nopat / API_ECONOMICS_CONSTANTS.CAPEX_B_USD) * 100.0
  let statusZone: RoicStatusZone
  if (blendedUsd >= API_ECONOMICS_CONSTANTS.BENCHMARK_USD) {
    statusZone = 'benchmark'
  } else if (blendedUsd >= API_ECONOMICS_CONSTANTS.WATCH_USD) {
    statusZone = 'watch'
  } else if (blendedUsd >= API_ECONOMICS_CONSTANTS.BREAKEVEN_USD) {
    statusZone = 'redline'
  } else {
    statusZone = 'breakeven_breach'
  }
  return {
    implied1gwRevBUsd: roundTo(rev, 2),
    implied1gwEbitBUsd: roundTo(ebit, 2),
    implied1gwNopatBUsd: roundTo(nopat, 2),
    implied1gwRoicPct: roundTo(roic, 1),
    statusZone,
  }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseIsoDateUtcMs(dateStr: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (!isValidCalendarDate(y, mo, d)) return null
  return Date.UTC(y, mo - 1, d)
}

/**
 * Parse a model launch date from Unix `created` timestamp OR `-YYYYMMDD` / `-MMDD` suffix.
 * For `-MMDD` suffixes without an explicit year, resolves relative to `asOfDate`
 * (rolling back one year if `asOfYear-MM-DD` would lie in the future).
 */
export function parseCreatedDate(
  createdTs: unknown,
  slugHint = '',
  asOfDate?: string,
): string | null {
  if (typeof createdTs === 'number' && Number.isFinite(createdTs) && createdTs > 1_500_000_000) {
    const ms = createdTs > 1e12 ? createdTs : createdTs * 1000
    const d = new Date(ms)
    if (Number.isFinite(d.getTime())) {
      return formatUtcDate(d)
    }
  }

  const fullMatch = /-(202\d)(\d{2})(\d{2})(?:$|:)/.exec(slugHint)
  if (fullMatch) {
    const y = Number(fullMatch[1])
    const mo = Number(fullMatch[2])
    const d = Number(fullMatch[3])
    if (isValidCalendarDate(y, mo, d)) {
      return `${fullMatch[1]}-${fullMatch[2]}-${fullMatch[3]}`
    }
  }

  const mmddMatch = /-(\d{2})(\d{2})(?:$|:)/.exec(slugHint)
  if (mmddMatch) {
    const mo = Number(mmddMatch[1])
    const d = Number(mmddMatch[2])
    const refMs = asOfDate ? parseIsoDateUtcMs(asOfDate) : null
    const refDate = refMs !== null ? new Date(refMs) : new Date()
    let year = refDate.getUTCFullYear()
    if (isValidCalendarDate(year, mo, d)) {
      const candidateMs = Date.UTC(year, mo - 1, d)
      if (refMs !== null && candidateMs > refMs) {
        year -= 1
      }
      if (isValidCalendarDate(year, mo, d)) {
        return `${year}-${mmddMatch[1]}-${mmddMatch[2]}`
      }
    }
  }

  return null
}

export function isWithinDays(
  dateStr: string | null | undefined,
  asOfDate: string,
  days: number = API_ECONOMICS_CONSTANTS.NEW_MODEL_DAYS,
): boolean {
  if (!dateStr) return false
  const dateMs = parseIsoDateUtcMs(dateStr)
  const asOfMs = parseIsoDateUtcMs(asOfDate)
  if (dateMs === null || asOfMs === null) return false
  const diffDays = Math.round((asOfMs - dateMs) / 86_400_000)
  return diffDays >= 0 && diffDays <= days
}

export function inferOpenWeights(
  vendor: string,
  modelId: string,
  explicit?: boolean | null,
): boolean {
  if (explicit !== null && explicit !== undefined) return Boolean(explicit)
  const v = (vendor || '').toLowerCase()
  const mid = (modelId || '').toLowerCase()
  if (CLOSED_WEIGHT_VENDORS.has(v)) return false
  if (OPEN_WEIGHT_VENDORS.has(v)) return true
  return /(deepseek|qwen|llama|glm|kimi|minimax|nemotron|mistral)/.test(mid)
}

/**
 * Extract and concatenate Next.js App Router RSC payload strings from
 * `self.__next_f.push([1,"..."])` script tags.
 */
export function extractRscJoined(html: string): string {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g
  const parts: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    try {
      const decoded: unknown = JSON.parse(`"${match[1]}"`)
      if (typeof decoded === 'string') parts.push(decoded)
    } catch {
      // Ignore malformed chunk; other chunks may still contain valid payloads.
    }
  }
  return parts.join('')
}

/**
 * Extract a single balanced JSON object starting at `startIndex` (equivalent to
 * Python's `json.JSONDecoder().raw_decode(text, startIndex)`).
 */
export function extractJsonObjectAt(text: string, startIndex: number): unknown {
  if (startIndex < 0 || startIndex >= text.length || text[startIndex] !== '{') {
    throw new Error('Expected JSON object starting with "{"')
  }
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return JSON.parse(text.slice(startIndex, i + 1))
      }
    }
  }
  throw new Error('Unterminated JSON object in RSC payload')
}

function parseOptionalPricePerM(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) return null
  return num * 1e6
}

function parseRequiredPricePerM(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return 0
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) return null
  return num * 1e6
}

// ── OpenRouter Parser ────────────────────────────────────────────────────────────

export interface OpenRouterRawModel {
  id: string
  canonical_slug?: string | null
  name?: string | null
  created?: number | null
  pricing?: {
    prompt?: string | number | null
    completion?: string | number | null
    input_cache_read?: string | number | null
  } | null
}

interface OpenRouterRawUsage {
  model_permaslug?: string
  date?: string
  variant?: string
  total_prompt_tokens?: number | string
  total_completion_tokens?: number | string
  count?: number | string
}

export interface OpenRouterParsedResult {
  catalogPrices: CatalogPriceEntry[]
  usageRows: UsageSnapshotEntry[]
  warnings: string[]
}

export function parseOpenRouterData(
  modelsPayload: unknown,
  rankingsHtml: string,
  asOfDate: string,
): OpenRouterParsedResult {
  const warnings: string[] = []
  const modelsRaw = (modelsPayload as { data?: unknown } | null)?.data
  if (!Array.isArray(modelsRaw)) {
    throw new Error('OpenRouter /api/v1/models payload missing data[] array')
  }

  const stdById = new Map<string, OpenRouterRawModel>()
  const stdBySlug = new Map<string, OpenRouterRawModel>()
  const fallbackBySlug = new Map<string, OpenRouterRawModel>()
  const catalogPrices: CatalogPriceEntry[] = []

  for (const item of modelsRaw) {
    if (!item || typeof item !== 'object') continue
    const m = item as OpenRouterRawModel
    if (typeof m.id !== 'string' || !m.id.trim()) continue
    const mid = m.id.trim()
    const slug = (typeof m.canonical_slug === 'string' && m.canonical_slug.trim()) || mid
    const colonIdx = mid.indexOf(':')
    const hasSuffix = colonIdx !== -1
    const suffixTag = hasSuffix ? mid.slice(colonIdx + 1).toLowerCase() : ''

    if (!hasSuffix) {
      stdById.set(mid, m)
      stdBySlug.set(slug, m)
    } else if (suffixTag !== 'batch' && !fallbackBySlug.has(slug)) {
      // Never allow :batch (half-price!) as even a fallback entry.
      fallbackBySlug.set(slug, m)
    }

    // Critical guard: only archive standard non-variant model IDs in monthly price catalog.
    if (hasSuffix) continue

    const p = m.pricing ?? {}
    const pin = parseRequiredPricePerM(p.prompt)
    const pout = parseRequiredPricePerM(p.completion)
    if (pin === null || pout === null) continue
    const pcache = parseOptionalPricePerM(p.input_cache_read)
    const { articleBlendedUsd: blended, hasCachePrice } = computeArticleBlendedUsd(pin, pcache, pout)
    const vendor = mid.includes('/') ? mid.slice(0, mid.indexOf('/')) : 'unknown'
    const createdDate = parseCreatedDate(m.created, slug, asOfDate)

    catalogPrices.push({
      platform: 'openrouter',
      modelId: mid,
      canonicalSlug: slug,
      modelName: (typeof m.name === 'string' && m.name.trim()) || mid,
      vendor,
      openWeights: inferOpenWeights(vendor, mid),
      createdDate,
      inputPerM: roundTo(pin, 4),
      cacheReadPerM: pcache !== null ? roundTo(pcache, 4) : null,
      outputPerM: roundTo(pout, 4),
      hasCachePrice,
      articleBlendedUsd: roundTo(blended, 4),
      tier: classifyPriceTier(blended),
    })
  }

  const findStandardModel = (permaslug: string): OpenRouterRawModel | null => {
    const base = permaslug.replace(/-\d{8}$/, '')
    if (stdBySlug.has(permaslug)) return stdBySlug.get(permaslug)!
    if (stdById.has(permaslug)) return stdById.get(permaslug)!
    if (stdById.has(base)) return stdById.get(base)!

    const mdate = /-202\d(\d{4})$/.exec(permaslug)
    if (mdate) {
      const mmddId = `${base}-${mdate[1]}`
      if (stdById.has(mmddId)) return stdById.get(mmddId)!
    }

    for (const [k, v] of stdById.entries()) {
      if (k === base || k.startsWith(`${base}-`)) return v
    }
    return fallbackBySlug.get(permaslug) ?? null
  }

  const joined = extractRscJoined(rankingsHtml)
  const rawUsage: OpenRouterRawUsage[] = []
  const usageRe = /\{[^{}]*"total_prompt_tokens"[^{}]*\}/g
  let usageMatch: RegExpExecArray | null
  while ((usageMatch = usageRe.exec(joined)) !== null) {
    try {
      const parsed = JSON.parse(usageMatch[0]) as OpenRouterRawUsage
      if (typeof parsed.model_permaslug === 'string' && parsed.model_permaslug.trim()) {
        rawUsage.push(parsed)
      }
    } catch {
      // Skip malformed snippet
    }
  }

  if (rawUsage.length === 0) {
    throw new Error('OpenRouter /rankings RSC payload contained no usage records')
  }

  const totalAllTokens =
    rawUsage.reduce((acc, o) => {
      const inTok = Math.max(0, Math.trunc(Number(o.total_prompt_tokens) || 0))
      const outTok = Math.max(0, Math.trunc(Number(o.total_completion_tokens) || 0))
      return acc + inTok + outTok
    }, 0) || 1

  const usageRows: UsageSnapshotEntry[] = []
  for (const o of rawUsage) {
    const slug = o.model_permaslug!.trim()
    const m = findStandardModel(slug)
    const p = m?.pricing ?? {}
    const pin = m ? parseRequiredPricePerM(p.prompt) : null
    const pout = m ? parseRequiredPricePerM(p.completion) : null
    const pcache = m ? parseOptionalPricePerM(p.input_cache_read) : null

    const inTok = Math.max(0, Math.trunc(Number(o.total_prompt_tokens) || 0))
    const outTok = Math.max(0, Math.trunc(Number(o.total_completion_tokens) || 0))
    const totTok = inTok + outTok
    const variant = (typeof o.variant === 'string' && o.variant.trim()) || 'standard'
    const isFree = variant === 'free' || (m !== null && pin === 0 && pout === 0)
    const vendor = slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : 'unknown'
    const createdDate = parseCreatedDate(m?.created, slug, asOfDate)

    let artPrice: number | null = null
    if (isFree) {
      artPrice = 0
    } else if (m !== null && pin !== null && pout !== null) {
      artPrice = articleBlendedUsd(pin, pcache, pout)
    } else {
      warnings.push(`openrouter: unmatched model pricing for ${slug}`)
    }

    let realizedEst: number | null = null
    if (m !== null && !isFree && pin !== null && pout !== null && totTok > 0) {
      const effIn =
        API_ECONOMICS_CONSTANTS.CACHE_HIT_RATE * (pcache ?? pin) +
        API_ECONOMICS_CONSTANTS.UNCACHED_RATE * pin
      realizedEst = (inTok * effIn + outTok * pout) / totTok
    }

    const periodKey =
      typeof o.date === 'string' && o.date.trim().length >= 10 ? o.date.trim().slice(0, 10) : asOfDate

    usageRows.push({
      platform: 'openrouter',
      periodType: 'week',
      periodKey,
      modelKey: slug,
      matchedModelId: m?.id ?? null,
      modelName: (m?.name && m.name.trim()) || slug,
      vendor,
      openWeights: inferOpenWeights(vendor, slug),
      variant: isFree ? 'free' : variant,
      promptTokens: inTok,
      completionTokens: outTok,
      totalTokens: totTok,
      requestCount: Math.max(0, Math.trunc(Number(o.count) || 0)),
      tokenSharePct: roundTo((totTok / totalAllTokens) * 100.0, 3),
      spendSharePct: null,
      articleBlendedUsd: artPrice !== null ? roundTo(artPrice, 4) : null,
      realizedBlendedUsd: realizedEst !== null ? roundTo(realizedEst, 4) : null,
      cacheHitRatePct: null,
      tier:
        artPrice !== null && !isFree
          ? classifyPriceTier(artPrice)
          : isFree
            ? 'free'
            : 'unmatched',
      createdDate,
      isNew30d: isWithinDays(createdDate, asOfDate, API_ECONOMICS_CONSTANTS.NEW_MODEL_DAYS),
    })
  }

  return { catalogPrices, usageRows, warnings }
}

// ── Requesty Parser ──────────────────────────────────────────────────────────────

export interface RequestyRawModel {
  id: string
  input_price?: string | number | null
  cached_price?: string | number | null
  output_price?: string | number | null
  created?: number | null
}

interface RequestyRankingsModel {
  key: string
  name?: string | null
  model_lab?: string | null
  vendor?: string | null
  open_weights?: boolean | null
  summary?: {
    token_share_pct?: number | null
    spend_share_pct?: number | null
    blended_cost_per_mtok_usd?: number | null
    cache_hit_rate_pct?: number | null
  } | null
  series?: {
    token_share_pct?: Array<number | null>
    spend_share_pct?: Array<number | null>
    blended_cost_per_mtok_usd?: Array<number | null>
    cache_hit_rate_pct?: Array<number | null>
  } | null
}

export interface RequestyParsedResult {
  catalogPrices: CatalogPriceEntry[]
  latestRows: UsageSnapshotEntry[]
  weeklyRows: UsageSnapshotEntry[]
  weeks: string[]
  platformSummary: Record<string, unknown>
  warnings: string[]
}

export function parseRequestyData(
  modelsPayload: unknown,
  rankingsHtml: string,
  asOfDate: string,
): RequestyParsedResult {
  const warnings: string[] = []
  const modelsRaw = (modelsPayload as { data?: unknown } | null)?.data
  if (!Array.isArray(modelsRaw)) {
    throw new Error('Requesty /v1/models payload missing data[] array')
  }

  const reqById = new Map<string, RequestyRawModel>()
  const reqBySuffix = new Map<string, RequestyRawModel>()
  const catalogPrices: CatalogPriceEntry[] = []

  for (const item of modelsRaw) {
    if (!item || typeof item !== 'object') continue
    const m = item as RequestyRawModel
    if (typeof m.id !== 'string' || !m.id.trim()) continue
    const mid = m.id.trim()
    reqById.set(mid, m)

    const suffix = mid.includes('/') ? mid.slice(mid.indexOf('/') + 1) : mid
    const normKey = suffix.toLowerCase().replace(/\./g, '-')
    const isDirectVendor = DIRECT_REQUESTY_VENDORS.some((prefix) => mid.startsWith(prefix))
    if (!reqBySuffix.has(normKey) || isDirectVendor) {
      reqBySuffix.set(normKey, m)
    }

    const pin = parseRequiredPricePerM(m.input_price)
    const pout = parseRequiredPricePerM(m.output_price)
    if (pin === null || pout === null) continue
    const pcache = parseOptionalPricePerM(m.cached_price)
    const { articleBlendedUsd: blended, hasCachePrice } = computeArticleBlendedUsd(pin, pcache, pout)
    const vendor = mid.includes('/') ? mid.slice(0, mid.indexOf('/')) : 'unknown'
    const createdDate = parseCreatedDate(m.created, mid, asOfDate)

    catalogPrices.push({
      platform: 'requesty',
      modelId: mid,
      canonicalSlug: mid,
      modelName: mid,
      vendor,
      openWeights: inferOpenWeights(vendor, mid),
      createdDate,
      inputPerM: roundTo(pin, 4),
      cacheReadPerM: pcache !== null ? roundTo(pcache, 4) : null,
      outputPerM: roundTo(pout, 4),
      hasCachePrice,
      articleBlendedUsd: roundTo(blended, 4),
      tier: classifyPriceTier(blended),
    })
  }

  const joined = extractRscJoined(rankingsHtml)
  const marker = '{"data":{"version":"1"'
  const idx = joined.indexOf(marker)
  if (idx === -1) {
    throw new Error('Could not locate Requesty rankings JSON payload in RSC stream')
  }
  const obj = extractJsonObjectAt(joined, idx) as {
    data?: {
      weeks?: unknown
      platform?: Record<string, unknown>
      models?: unknown
    }
  }
  const rdata = obj?.data
  if (!rdata || !Array.isArray(rdata.models)) {
    throw new Error('Requesty rankings JSON payload missing data.models[]')
  }

  const weeks = Array.isArray(rdata.weeks)
    ? rdata.weeks.filter((w): w is string => typeof w === 'string' && w.trim().length >= 10)
    : []
  const platformSummary =
    rdata.platform && typeof rdata.platform === 'object' ? rdata.platform : {}

  const matchReqModel = (key: string, lab: string): RequestyRawModel | null => {
    const nk = key.toLowerCase().replace(/\./g, '-')
    if (reqById.has(`${lab}/${key}`)) return reqById.get(`${lab}/${key}`)!
    if (reqBySuffix.has(nk)) return reqBySuffix.get(nk)!
    const base = nk.replace(/-\d{4,8}$/, '')
    if (reqBySuffix.has(base)) return reqBySuffix.get(base)!
    for (const [k, v] of reqBySuffix.entries()) {
      if (k.startsWith(nk) || nk.startsWith(k)) return v
    }
    return null
  }

  const weeklyRows: UsageSnapshotEntry[] = []
  const latestRows: UsageSnapshotEntry[] = []
  const latestWeek = weeks.length > 0 ? weeks[weeks.length - 1]! : asOfDate

  for (const rawModel of rdata.models) {
    if (!rawModel || typeof rawModel !== 'object') continue
    const m = rawModel as RequestyRankingsModel
    if (typeof m.key !== 'string' || !m.key.trim()) continue
    const key = m.key.trim()
    const lab = (m.model_lab || m.vendor || 'unknown').toLowerCase()
    const openWeights = Boolean(m.open_weights)
    const catM = matchReqModel(key, lab)
    const pin = catM ? parseRequiredPricePerM(catM.input_price) : null
    const pout = catM ? parseRequiredPricePerM(catM.output_price) : null
    const pcache = catM ? parseOptionalPricePerM(catM.cached_price) : null
    const summ = m.summary ?? {}
    const isFree =
      (catM !== null && pin === 0 && pout === 0) ||
      (summ.blended_cost_per_mtok_usd === 0 && summ.spend_share_pct === 0)

    let artPrice: number | null = null
    if (isFree) {
      artPrice = 0
    } else if (catM !== null && pin !== null && pout !== null) {
      artPrice = articleBlendedUsd(pin, pcache, pout)
    } else {
      warnings.push(`requesty: unmatched model pricing for ${key}`)
    }

    const createdDate = parseCreatedDate(catM?.created, key, asOfDate)
    const tier: UsageTier =
      artPrice !== null && !isFree
        ? classifyPriceTier(artPrice)
        : isFree
          ? 'free'
          : 'unmatched'

    latestRows.push({
      platform: 'requesty',
      periodType: 'rolling_10w',
      periodKey: latestWeek,
      modelKey: key,
      matchedModelId: catM?.id ?? null,
      modelName: (m.name && m.name.trim()) || key,
      vendor: lab,
      openWeights,
      variant: isFree ? 'free' : 'standard',
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      requestCount: null,
      tokenSharePct: Number(summ.token_share_pct ?? 0),
      spendSharePct: Number(summ.spend_share_pct ?? 0),
      articleBlendedUsd: artPrice !== null ? roundTo(artPrice, 4) : null,
      realizedBlendedUsd: Number(summ.blended_cost_per_mtok_usd ?? 0),
      cacheHitRatePct: Number(summ.cache_hit_rate_pct ?? 0),
      tier,
      createdDate,
      isNew30d: isWithinDays(createdDate, asOfDate, API_ECONOMICS_CONSTANTS.NEW_MODEL_DAYS),
    })

    const ser = m.series ?? {}
    const tokSer = ser.token_share_pct ?? []
    const spdSer = ser.spend_share_pct ?? []
    const bldSer = ser.blended_cost_per_mtok_usd ?? []
    const cacSer = ser.cache_hit_rate_pct ?? []

    for (let idxW = 0; idxW < weeks.length; idxW += 1) {
      const wk = weeks[idxW]!
      const ts = idxW < tokSer.length && tokSer[idxW] !== null && tokSer[idxW] !== undefined ? Number(tokSer[idxW]) : 0
      const ss = idxW < spdSer.length && spdSer[idxW] !== null && spdSer[idxW] !== undefined ? Number(spdSer[idxW]) : 0
      const bc =
        idxW < bldSer.length && bldSer[idxW] !== null && bldSer[idxW] !== undefined
          ? Number(bldSer[idxW])
          : null
      const ch =
        idxW < cacSer.length && cacSer[idxW] !== null && cacSer[idxW] !== undefined
          ? Number(cacSer[idxW])
          : null
      if (ts <= 0 && ss <= 0) continue

      weeklyRows.push({
        platform: 'requesty',
        periodType: 'week',
        periodKey: wk,
        modelKey: key,
        matchedModelId: catM?.id ?? null,
        modelName: (m.name && m.name.trim()) || key,
        vendor: lab,
        openWeights,
        variant: isFree ? 'free' : 'standard',
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        requestCount: null,
        tokenSharePct: ts,
        spendSharePct: ss,
        articleBlendedUsd: artPrice !== null ? roundTo(artPrice, 4) : null,
        realizedBlendedUsd: bc,
        cacheHitRatePct: ch,
        tier,
        createdDate,
        isNew30d: isWithinDays(createdDate, wk, API_ECONOMICS_CONSTANTS.NEW_MODEL_DAYS),
      })
    }
  }

  return { catalogPrices, latestRows, weeklyRows, weeks, platformSummary, warnings }
}

// ── Weighted Summary Computation ─────────────────────────────────────────────────

export function computeWeightedSummary(
  rows: UsageSnapshotEntry[],
  weightField: 'totalTokens' | 'tokenSharePct',
  platform: ApiEconomicsPlatform,
  periodKey: string,
  asOfDate: string,
): WeightedIndexEntry | null {
  const paid = rows.filter(
    (r) =>
      r.variant !== 'free' &&
      r.articleBlendedUsd !== null &&
      typeof r[weightField] === 'number' &&
      (r[weightField] as number) > 0,
  )
  const totalWeight = paid.reduce((acc, r) => acc + (r[weightField] as number), 0)
  if (totalWeight <= 0) return null

  const weightedAvg = (
    subset: UsageSnapshotEntry[],
    valueField: 'articleBlendedUsd' | 'realizedBlendedUsd',
  ): number | null => {
    const valid = subset.filter(
      (r) =>
        typeof r[valueField] === 'number' &&
        Number.isFinite(r[valueField] as number) &&
        typeof r[weightField] === 'number' &&
        (r[weightField] as number) > 0,
    )
    const sumW = valid.reduce((acc, r) => acc + (r[weightField] as number), 0)
    if (sumW <= 0) return null
    const sumWV = valid.reduce(
      (acc, r) => acc + (r[weightField] as number) * (r[valueField] as number),
      0,
    )
    return sumWV / sumW
  }

  const allArt = weightedAvg(paid, 'articleBlendedUsd')
  const allReal = weightedAvg(paid, 'realizedBlendedUsd')
  const closed = paid.filter((r) => !r.openWeights)
  const openW = paid.filter((r) => r.openWeights)
  const new30 = paid.filter((r) => r.isNew30d)

  const closedArt = weightedAvg(closed, 'articleBlendedUsd')
  const openArt = weightedAvg(openW, 'articleBlendedUsd')
  const newArt = weightedAvg(new30, 'articleBlendedUsd')

  const sumWeight = (subset: UsageSnapshotEntry[]) =>
    subset.reduce((acc, r) => acc + (r[weightField] as number), 0)

  const flagshipW = sumWeight(paid.filter((r) => r.tier === 'flagship'))
  const midW = sumWeight(paid.filter((r) => r.tier === 'mid'))
  const economyW = sumWeight(paid.filter((r) => r.tier === 'economy'))
  const closedW = sumWeight(closed)
  const newW = sumWeight(new30)

  const rulerAll = calc1gwMetrics(allArt)
  const rulerClosed = calc1gwMetrics(closedArt)

  return {
    asOfDate,
    platform,
    periodKey,
    paidModelCount: paid.length,
    allPaidArticleWeightedUsd: allArt !== null ? roundTo(allArt, 3) : null,
    closedOnlyArticleWeightedUsd: closedArt !== null ? roundTo(closedArt, 3) : null,
    openOnlyArticleWeightedUsd: openArt !== null ? roundTo(openArt, 3) : null,
    newModels30dWeightedUsd: newArt !== null ? roundTo(newArt, 3) : null,
    newModels30dSharePct: roundTo((newW / totalWeight) * 100.0, 2),
    closedSharePct: roundTo((closedW / totalWeight) * 100.0, 2),
    realizedBlendedUsd: allReal !== null ? roundTo(allReal, 3) : null,
    tierFlagshipSharePct: roundTo((flagshipW / totalWeight) * 100.0, 2),
    tierMidSharePct: roundTo((midW / totalWeight) * 100.0, 2),
    tierEconomySharePct: roundTo((economyW / totalWeight) * 100.0, 2),
    all1gwRevBUsd: rulerAll.implied1gwRevBUsd,
    all1gwRoicPct: rulerAll.implied1gwRoicPct,
    allStatusZone: rulerAll.statusZone,
    closed1gwRevBUsd: rulerClosed.implied1gwRevBUsd,
    closed1gwRoicPct: rulerClosed.implied1gwRoicPct,
    closedStatusZone: rulerClosed.statusZone,
  }
}

// ── Record Builders ──────────────────────────────────────────────────────────────

export function buildApiWeightedIndexRecords(
  rows: WeightedIndexEntry[],
  observedAt: string,
): ApiWeightedIndexRecord[] {
  return rows.map((r) => {
    const recordKey = `${r.platform}:${r.periodKey}`
    const plainSummaryZh =
      `${r.platform} (${r.periodKey}) 全市场加权单价 $${r.allPaidArticleWeightedUsd}/Mtok` +
      `（隐含 1GW ROIC ${r.all1gwRoicPct}%），闭源主力加权 $${r.closedOnlyArticleWeightedUsd}/Mtok` +
      `（隐含 1GW ROIC ${r.closed1gwRoicPct}%），近 30 天新模型占比 ${r.newModels30dSharePct}%。`
    return {
      recordKey,
      platform: r.platform,
      periodKey: r.periodKey,
      asOfDate: r.asOfDate,
      paidModelCount: r.paidModelCount,
      allPaidArticleWeightedUsd: r.allPaidArticleWeightedUsd,
      closedOnlyArticleWeightedUsd: r.closedOnlyArticleWeightedUsd,
      openOnlyArticleWeightedUsd: r.openOnlyArticleWeightedUsd,
      newModels30dWeightedUsd: r.newModels30dWeightedUsd,
      newModels30dSharePct: r.newModels30dSharePct,
      closedSharePct: r.closedSharePct,
      realizedBlendedUsd: r.realizedBlendedUsd,
      tierFlagshipSharePct: r.tierFlagshipSharePct,
      tierMidSharePct: r.tierMidSharePct,
      tierEconomySharePct: r.tierEconomySharePct,
      all1gwRevBUsd: r.all1gwRevBUsd,
      all1gwRoicPct: r.all1gwRoicPct,
      allStatusZone: r.allStatusZone,
      closed1gwRevBUsd: r.closed1gwRevBUsd,
      closed1gwRoicPct: r.closed1gwRoicPct,
      closedStatusZone: r.closedStatusZone,
      plainSummaryZh,
      observedAt,
    }
  })
}

export function buildApiUsageSnapshotRecords(
  rows: UsageSnapshotEntry[],
  observedAt: string,
): ApiUsageSnapshotRecord[] {
  const baseKeyCounts = new Map<string, number>()
  for (const u of rows) {
    const baseKey = `${u.platform}:${u.periodType}:${u.periodKey}:${u.modelKey}`
    baseKeyCounts.set(baseKey, (baseKeyCounts.get(baseKey) ?? 0) + 1)
  }

  return rows.map((u) => {
    const baseKey = `${u.platform}:${u.periodType}:${u.periodKey}:${u.modelKey}`
    const hasCollision = (baseKeyCounts.get(baseKey) ?? 0) > 1
    const recordKey =
      hasCollision && u.variant !== 'standard' ? `${baseKey}:${u.variant}` : baseKey
    return {
      recordKey,
      platform: u.platform,
      periodType: u.periodType,
      periodKey: u.periodKey,
      modelKey: u.modelKey,
      matchedModelId: u.matchedModelId,
      modelName: u.modelName,
      vendor: u.vendor,
      openWeights: u.openWeights,
      variant: u.variant,
      tier: u.tier,
      articleBlendedUsd: u.articleBlendedUsd,
      realizedBlendedUsd: u.realizedBlendedUsd,
      tokenSharePct: u.tokenSharePct,
      spendSharePct: u.spendSharePct,
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      totalTokens: u.totalTokens,
      requestCount: u.requestCount,
      cacheHitRatePct: u.cacheHitRatePct,
      createdDate: u.createdDate,
      isNew30d: u.isNew30d,
      observedAt,
    }
  })
}

export function buildApiModelPriceMonthlyRecords(
  rows: CatalogPriceEntry[],
  priceMonth: string,
  observedAt: string,
): ApiModelPriceMonthlyRecord[] {
  return rows.map((p) => ({
    recordKey: `${priceMonth}:${p.platform}:${p.modelId}`,
    priceMonth,
    platform: p.platform,
    modelId: p.modelId,
    canonicalSlug: p.canonicalSlug,
    modelName: p.modelName,
    vendor: p.vendor,
    openWeights: p.openWeights,
    createdDate: p.createdDate,
    inputPerM: p.inputPerM,
    cacheReadPerM: p.cacheReadPerM,
    outputPerM: p.outputPerM,
    hasCachePrice: p.hasCachePrice,
    articleBlendedUsd: p.articleBlendedUsd,
    tier: p.tier,
    observedAt,
  }))
}

// ── Resilient HTTP Fetcher ───────────────────────────────────────────────────────

export interface FetchRetryOptions {
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  maxRetries?: number
  retryDelayMs?: number
  userAgent?: string
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function fetchTextWithRetry(
  url: string,
  options: FetchRetryOptions = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 25_000
  const maxRetries = options.maxRetries ?? 1
  const retryDelayMs = options.retryDelayMs ?? 1_000
  const userAgent = options.userAgent ?? API_ECONOMICS_USER_AGENT

  let lastError: Error | null = null
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'User-Agent': userAgent, Accept: 'application/json, text/html;q=0.9, */*;q=0.8' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) {
        return await res.text()
      }
      const snippet = (await res.text().catch(() => '')).slice(0, 200)
      const err = new Error(`HTTP ${res.status} from ${url}${snippet ? `: ${snippet}` : ''}`)
      if (!isRetryableStatus(res.status) || attempt >= maxRetries) {
        throw err
      }
      lastError = err
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      if (attempt >= maxRetries) throw error
      // If it was a non-retryable HTTP error thrown above, rethrow immediately.
      if (/^HTTP (?:4(?:[01]\d|2[0-8]|3\d|[4-9]\d)|3\d\d) from /.test(error.message)) {
        throw error
      }
      lastError = error
    }
    await sleep(retryDelayMs * (attempt + 1))
  }
  throw lastError ?? new Error(`Failed to fetch ${url}`)
}

// ── Native Stream Persistence (SQLite CustomSchemaStore & HTTP /api/v1/schemas) ─

export interface ApiEconomicsRecordsBundle {
  index: ApiWeightedIndexRecord[]
  usage: ApiUsageSnapshotRecord[]
  pricesMonthly: ApiModelPriceMonthlyRecord[]
}

export function syncApiEconomicsToStore(
  store: CustomSchemaStore,
  records: ApiEconomicsRecordsBundle,
  options: {
    observedAt: string
    sourceId?: string
    location?: string
  },
): ApiEconomicsSyncResult {
  const sourceId = options.sourceId ?? API_ECONOMICS_SOURCE_ID
  const result: ApiEconomicsSyncResult = {
    ok: true,
    target: 'sqlite',
    location: options.location ?? 'sqlite',
    schemas: {},
    ingested: {},
    errors: [],
  }

  for (const spec of API_ECONOMICS_SCHEMAS) {
    try {
      store.registerSchema(spec)
      result.schemas[spec.schemaId] = { ok: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      result.schemas[spec.schemaId] = { ok: false, error: msg }
      result.errors.push(`register ${spec.schemaId}: ${msg}`)
      result.ok = false
    }
  }

  const batches: Array<{ schemaId: string; rows: Array<Record<string, unknown>> }> = [
    { schemaId: 'api_weighted_index', rows: records.index },
    { schemaId: 'api_usage_snapshots', rows: records.usage },
    { schemaId: 'api_model_prices_monthly', rows: records.pricesMonthly },
  ]

  for (const batch of batches) {
    if (batch.rows.length === 0) {
      result.ingested[batch.schemaId] = {
        schemaId: batch.schemaId,
        count: 0,
        inserted: 0,
        updated: 0,
        unchanged: 0,
      }
      continue
    }
    try {
      const write = store.writeRecords(batch.schemaId, batch.rows, {
        sourceId,
        observedAt: options.observedAt,
      })
      result.ingested[batch.schemaId] = {
        schemaId: batch.schemaId,
        count: batch.rows.length,
        inserted: write.inserted,
        updated: write.updated,
        unchanged: write.unchanged,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      result.ingested[batch.schemaId] = {
        schemaId: batch.schemaId,
        count: batch.rows.length,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        error: msg,
      }
      result.errors.push(`write ${batch.schemaId}: ${msg}`)
      result.ok = false
    }
  }

  return result
}

export interface SyncHttpOptions {
  baseUrl: string
  token?: string
  observedAt: string
  sourceId?: string
  batchSize?: number
  timeoutMs?: number
  fetchImpl?: typeof globalThis.fetch
}

export async function syncApiEconomicsToHttp(
  records: ApiEconomicsRecordsBundle,
  options: SyncHttpOptions,
): Promise<ApiEconomicsSyncResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const sourceId = options.sourceId ?? API_ECONOMICS_SOURCE_ID
  const batchSize = Math.max(1, options.batchSize ?? 250)
  const timeoutMs = options.timeoutMs ?? 25_000

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': API_ECONOMICS_USER_AGENT,
  }
  if (options.token) headers.authorization = `Bearer ${options.token}`

  const result: ApiEconomicsSyncResult = {
    ok: true,
    target: 'http',
    location: baseUrl,
    schemas: {},
    ingested: {},
    errors: [],
  }

  for (const spec of API_ECONOMICS_SCHEMAS) {
    try {
      const res = await fetchImpl(`${baseUrl}/api/v1/schemas`, {
        method: 'POST',
        headers,
        body: JSON.stringify(spec),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
      if (!res.ok || body.ok === false) {
        const msg = body.error || `HTTP ${res.status}`
        result.schemas[spec.schemaId] = { ok: false, status: res.status, error: msg }
        result.errors.push(`register ${spec.schemaId}: ${msg}`)
        result.ok = false
      } else {
        result.schemas[spec.schemaId] = { ok: true, status: res.status }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      result.schemas[spec.schemaId] = { ok: false, status: 0, error: msg }
      result.errors.push(`register ${spec.schemaId}: ${msg}`)
      result.ok = false
    }
  }

  const batches: Array<{ schemaId: string; rows: Array<Record<string, unknown>> }> = [
    { schemaId: 'api_weighted_index', rows: records.index },
    { schemaId: 'api_usage_snapshots', rows: records.usage },
    { schemaId: 'api_model_prices_monthly', rows: records.pricesMonthly },
  ]

  for (const batch of batches) {
    const stats: SchemaWriteStats = {
      schemaId: batch.schemaId,
      count: batch.rows.length,
      inserted: 0,
      updated: 0,
      unchanged: 0,
    }
    if (batch.rows.length === 0) {
      result.ingested[batch.schemaId] = stats
      continue
    }

    for (let offset = 0; offset < batch.rows.length; offset += batchSize) {
      const chunk = batch.rows.slice(offset, offset + batchSize)
      try {
        const res = await fetchImpl(
          `${baseUrl}/api/v1/schemas/${encodeURIComponent(batch.schemaId)}/records`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              records: chunk,
              sourceId,
              observedAt: options.observedAt,
            }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        )
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          error?: string
          data?: { inserted?: number; updated?: number; unchanged?: number }
        }
        stats.status = res.status
        if (!res.ok || body.ok === false) {
          const msg = body.error || `HTTP ${res.status}`
          stats.error = msg
          result.errors.push(`write ${batch.schemaId} [${offset}..${offset + chunk.length}]: ${msg}`)
          result.ok = false
          break
        }
        stats.inserted += Number(body.data?.inserted ?? 0)
        stats.updated += Number(body.data?.updated ?? 0)
        stats.unchanged += Number(body.data?.unchanged ?? 0)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        stats.status = 0
        stats.error = msg
        result.errors.push(`write ${batch.schemaId}: ${msg}`)
        result.ok = false
        break
      }
    }
    result.ingested[batch.schemaId] = stats
  }

  return result
}

// ── Top-Level Orchestrator ───────────────────────────────────────────────────────

export interface CollectApiEconomicsOptions {
  /** Override current timestamp (ISO 8601) for deterministic testing or backfill. */
  now?: Date | string
  /** Override `asOfDate` (`YYYY-MM-DD`); defaults to UTC date of `now`. */
  asOfDate?: string
  /** Injectable HTTP fetch implementation (used for both upstream platforms and Stream HTTP sync). */
  fetchImpl?: typeof globalThis.fetch
  /** Optional separate fetch implementation for Stream HTTP sync. */
  streamFetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  maxRetries?: number
  retryDelayMs?: number
  userAgent?: string
  /** Sync destination: Stream HTTP server base URL (e.g. `http://127.0.0.1:8900`). */
  baseUrl?: string
  /** Optional Bearer token for Stream HTTP server. */
  token?: string
  /** Sync destination: direct `CustomSchemaStore` (SQLite mode). */
  store?: CustomSchemaStore
  /** Location label reported in `sync.location` when using `store`. */
  storeLocation?: string
  /** Skip all writes (Stream HTTP/SQLite and snapshot file). */
  dryRun?: boolean
  /** Optional path to write a compact JSON summary snapshot. */
  outSnapshotPath?: string
  /** Override sourceId attached to upserted Stream records. */
  sourceId?: string
}

export function buildApiEconomicsSnapshot(
  result: ApiEconomicsCollectionResult,
): ApiEconomicsSnapshot {
  const { records: _omit, ...snapshot } = result
  return snapshot
}

export function writeApiEconomicsSnapshot(outPath: string, snapshot: ApiEconomicsSnapshot): void {
  const dir = dirname(outPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.api-economics-snapshot-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, outPath)
}

export async function collectApiEconomics(
  options: CollectApiEconomicsOptions = {},
): Promise<ApiEconomicsCollectionResult> {
  const nowDate =
    options.now instanceof Date
      ? options.now
      : typeof options.now === 'string'
        ? new Date(options.now)
        : new Date()
  const generatedAt = nowDate.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const asOfDate = options.asOfDate ?? formatUtcDate(nowDate)
  const priceMonth = asOfDate.slice(0, 7)

  const retryOpts: FetchRetryOptions = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.userAgent ? { userAgent: options.userAgent } : {}),
  }

  const warnings: string[] = []
  const errors: string[] = []

  // Fetch OpenRouter and Requesty in parallel with independent fault isolation.
  let orCatalog: CatalogPriceEntry[] = []
  let orUsage: UsageSnapshotEntry[] = []
  let orStatus: PlatformCollectionStatus

  let reqCatalog: CatalogPriceEntry[] = []
  let reqWeekly: UsageSnapshotEntry[] = []
  let reqWeeks: string[] = []
  let reqPlatformSummary: Record<string, unknown> | null = null
  let reqStatus: PlatformCollectionStatus

  const runOpenRouter = async (): Promise<void> => {
    const t0 = Date.now()
    try {
      const [modelsText, rankingsHtml] = await Promise.all([
        fetchTextWithRetry(API_ECONOMICS_ENDPOINTS.openrouterModels, retryOpts),
        fetchTextWithRetry(API_ECONOMICS_ENDPOINTS.openrouterRankings, retryOpts),
      ])
      let modelsJson: unknown
      try {
        modelsJson = JSON.parse(modelsText)
      } catch (err) {
        throw new Error(
          `Invalid JSON from ${API_ECONOMICS_ENDPOINTS.openrouterModels}: ${(err as Error).message}`,
        )
      }
      const parsed = parseOpenRouterData(modelsJson, rankingsHtml, asOfDate)
      orCatalog = parsed.catalogPrices
      orUsage = parsed.usageRows
      warnings.push(...parsed.warnings)
      orStatus = {
        platform: 'openrouter',
        ok: true,
        warnings: parsed.warnings,
        catalogCount: orCatalog.length,
        usageCount: orUsage.length,
        indexCount: 0,
        durationMs: Date.now() - t0,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(`openrouter: ${msg}`)
      warnings.push(`openrouter failed: ${msg}`)
      orStatus = {
        platform: 'openrouter',
        ok: false,
        error: msg,
        warnings: [],
        catalogCount: 0,
        usageCount: 0,
        indexCount: 0,
        durationMs: Date.now() - t0,
      }
    }
  }

  const runRequesty = async (): Promise<void> => {
    const t0 = Date.now()
    try {
      const [modelsText, rankingsHtml] = await Promise.all([
        fetchTextWithRetry(API_ECONOMICS_ENDPOINTS.requestyModels, retryOpts),
        fetchTextWithRetry(API_ECONOMICS_ENDPOINTS.requestyRankings, retryOpts),
      ])
      let modelsJson: unknown
      try {
        modelsJson = JSON.parse(modelsText)
      } catch (err) {
        throw new Error(
          `Invalid JSON from ${API_ECONOMICS_ENDPOINTS.requestyModels}: ${(err as Error).message}`,
        )
      }
      const parsed = parseRequestyData(modelsJson, rankingsHtml, asOfDate)
      reqCatalog = parsed.catalogPrices
      reqWeekly = parsed.weeklyRows
      reqWeeks = parsed.weeks
      reqPlatformSummary = parsed.platformSummary
      warnings.push(...parsed.warnings)
      reqStatus = {
        platform: 'requesty',
        ok: true,
        warnings: parsed.warnings,
        catalogCount: reqCatalog.length,
        usageCount: reqWeekly.length,
        indexCount: 0,
        durationMs: Date.now() - t0,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(`requesty: ${msg}`)
      warnings.push(`requesty failed: ${msg}`)
      reqStatus = {
        platform: 'requesty',
        ok: false,
        error: msg,
        warnings: [],
        catalogCount: 0,
        usageCount: 0,
        indexCount: 0,
        durationMs: Date.now() - t0,
      }
    }
  }

  await Promise.all([runOpenRouter(), runRequesty()])

  // Compute weighted indices
  const indexRows: WeightedIndexEntry[] = []
  let indexOpenrouterLatest: WeightedIndexEntry | null = null
  if (orUsage.length > 0) {
    const orPeriod = orUsage[0]!.periodKey
    const idxOr = computeWeightedSummary(orUsage, 'totalTokens', 'openrouter', orPeriod, asOfDate)
    if (idxOr) {
      indexOpenrouterLatest = idxOr
      indexRows.push(idxOr)
      orStatus!.indexCount = 1
    }
  }

  const indexRequestyWeekly: WeightedIndexEntry[] = []
  for (const wk of reqWeeks) {
    const wkRows = reqWeekly.filter((r) => r.periodKey === wk)
    const idxWk = computeWeightedSummary(wkRows, 'tokenSharePct', 'requesty', wk, asOfDate)
    if (idxWk) {
      indexRequestyWeekly.push(idxWk)
      indexRows.push(idxWk)
    }
  }
  reqStatus!.indexCount = indexRequestyWeekly.length

  const reqLatestWeek = reqWeeks.length > 0 ? reqWeeks[reqWeeks.length - 1]! : ''
  const reqLatestWeekRows = reqLatestWeek
    ? reqWeekly.filter((r) => r.periodKey === reqLatestWeek)
    : []

  const latestUsageForStream = [...orUsage, ...reqLatestWeekRows]
  const allCatalogPrices = [...orCatalog, ...reqCatalog]

  const records: ApiEconomicsRecordsBundle = {
    index: buildApiWeightedIndexRecords(indexRows, generatedAt),
    usage: buildApiUsageSnapshotRecords(latestUsageForStream, generatedAt),
    pricesMonthly: buildApiModelPriceMonthlyRecords(allCatalogPrices, priceMonth, generatedAt),
  }

  const anyPlatformOk = orStatus!.ok || reqStatus!.ok
  const allPlatformsOk = orStatus!.ok && reqStatus!.ok

  // Persist to Stream (only if at least one platform succeeded and not dry-run)
  let syncResult: ApiEconomicsSyncResult | null = null
  if (anyPlatformOk && !options.dryRun) {
    if (options.store) {
      syncResult = syncApiEconomicsToStore(options.store, records, {
        observedAt: generatedAt,
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.storeLocation ? { location: options.storeLocation } : {}),
      })
    } else if (options.baseUrl) {
      syncResult = await syncApiEconomicsToHttp(records, {
        baseUrl: options.baseUrl,
        ...(options.token ? { token: options.token } : {}),
        observedAt: generatedAt,
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        fetchImpl: options.streamFetchImpl ?? options.fetchImpl ?? globalThis.fetch,
      })
    }
    if (syncResult && !syncResult.ok) {
      errors.push(...syncResult.errors.map((e) => `sync: ${e}`))
    }
  }

  const syncFailed = syncResult !== null && !syncResult.ok
  let status: 'ok' | 'partial' | 'failed'
  if (!anyPlatformOk || syncFailed) {
    status = 'failed'
  } else if (allPlatformsOk) {
    status = 'ok'
  } else {
    status = 'partial'
  }

  const openrouterTop20 = [...orUsage]
    .sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0))
    .slice(0, 20)
  const requestyLatestWeekTop20 = [...reqLatestWeekRows]
    .sort((a, b) => (b.tokenSharePct ?? 0) - (a.tokenSharePct ?? 0))
    .slice(0, 20)

  const newModelsOpenrouter = orUsage
    .filter((u) => u.isNew30d && u.variant !== 'free' && u.articleBlendedUsd !== null)
    .sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0))
  const newModelsRequesty = reqLatestWeekRows
    .filter((u) => u.isNew30d && u.variant !== 'free')
    .sort((a, b) => (b.tokenSharePct ?? 0) - (a.tokenSharePct ?? 0))

  const result: ApiEconomicsCollectionResult = {
    ok: status !== 'failed',
    status,
    generatedAt,
    asOfDate,
    priceMonth,
    methodology: {
      articleFormula: '0.80 * (0.85 * P_cache + 0.15 * P_in) + 0.20 * P_out',
      benchmarksUsdPerMtok: {
        msBaseline: API_ECONOMICS_CONSTANTS.BENCHMARK_USD,
        roicRedline: API_ECONOMICS_CONSTANTS.WATCH_USD,
        accountingBreakeven: API_ECONOMICS_CONSTANTS.BREAKEVEN_USD,
      },
      tiersUsdPerMtok: {
        flagship: '>= 3.00',
        mid: '1.00 - 3.00',
        economy: '< 1.00',
      },
      cluster1gw: {
        capexBUsd: API_ECONOMICS_CONSTANTS.CAPEX_B_USD,
        fixedCostBUsd: API_ECONOMICS_CONSTANTS.FIXED_COST_B_USD,
        annualCapacityBMtok: roundTo(API_ECONOMICS_CONSTANTS.CAP_B_MTOK_PER_YR, 2),
        afterTaxFactor: roundTo(API_ECONOMICS_CONSTANTS.AFTER_TAX_FACTOR, 4),
      },
    },
    platforms: {
      openrouter: orStatus!,
      requesty: reqStatus!,
    },
    warnings,
    errors,
    catalogCounts: {
      openrouterStandardModels: orCatalog.length,
      requestyModels: reqCatalog.length,
    },
    requestyPlatform10w: reqPlatformSummary,
    indexOpenrouterLatest,
    indexRequestyWeekly,
    openrouterTop20,
    requestyLatestWeekTop20,
    newModels30d: {
      openrouter: newModelsOpenrouter,
      requesty: newModelsRequesty,
    },
    sync: syncResult,
    records,
  }

  if (options.outSnapshotPath && anyPlatformOk && !options.dryRun) {
    writeApiEconomicsSnapshot(options.outSnapshotPath, buildApiEconomicsSnapshot(result))
  }

  return result
}

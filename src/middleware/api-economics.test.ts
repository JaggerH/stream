import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { mountMiddlewareRoutes } from '../http/middleware-routes.ts'
import {
  API_ECONOMICS_ENDPOINTS,
  API_ECONOMICS_SCHEMAS,
  articleBlendedUsd,
  calc1gwMetrics,
  classifyPriceTier,
  collectApiEconomics,
  computeArticleBlendedUsd,
  computeWeightedSummary,
  extractJsonObjectAt,
  extractRscJoined,
  fetchTextWithRetry,
  isWithinDays,
  parseCreatedDate,
  parseOpenRouterData,
  parseRequestyData,
  roundTo,
} from './api-economics.ts'

// ── Deterministic Offline Fixtures ───────────────────────────────────────────────

function makeRscHtml(chunks: string[]): string {
  const scripts = chunks
    .map((chunk) => `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`)
    .join('\n')
  return `<!doctype html><html><body>${scripts}</body></html>`
}

const OPENROUTER_MODELS_FIXTURE = {
  data: [
    // Intentionally place :batch (half-price!) BEFORE the standard model to prove it never wins.
    {
      id: 'anthropic/claude-opus-5.6:batch',
      canonical_slug: 'anthropic/claude-opus-5.6-20261110',
      name: 'Anthropic: Claude Opus 5.6 (batch)',
      created: 1762732800,
      pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001' },
    },
    {
      id: 'anthropic/claude-opus-5.6',
      canonical_slug: 'anthropic/claude-opus-5.6-20261110',
      name: 'Anthropic: Claude Opus 5.6',
      created: 1762732800, // 2025-11-10 UTC
      pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' },
    },
    // Place :tee / :free / :nitro / :exacto / :floor / :online / :extended AFTER standard model.
    {
      id: 'anthropic/claude-opus-5.6:nitro',
      canonical_slug: 'anthropic/claude-opus-5.6-20261110',
      name: 'Anthropic: Claude Opus 5.6 (nitro)',
      created: 1762732800,
      pricing: { prompt: '0.000008', completion: '0.00004', input_cache_read: '0.0000004' },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214:batch',
      canonical_slug: 'deepseek/deepseek-v4.1-flash-20261214',
      name: 'DeepSeek V4.1 Flash 1214 (batch)',
      created: 1797206400, // 2026-12-14 UTC
      pricing: { prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000003' },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214',
      canonical_slug: 'deepseek/deepseek-v4.1-flash-20261214',
      name: 'DeepSeek: DeepSeek V4.1 Flash 1214',
      created: 1797206400, // 2026-12-14 UTC
      pricing: { prompt: '0.0000003', completion: '0.0000012', input_cache_read: '0.000000006' },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214:free',
      canonical_slug: 'deepseek/deepseek-v4.1-flash-20261214',
      name: 'DeepSeek V4.1 Flash 1214 (free)',
      created: 1797206400,
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214:tee',
      canonical_slug: 'deepseek/deepseek-v4.1-flash-20261214',
      name: 'DeepSeek V4.1 Flash 1214 (tee)',
      created: 1797206400,
      pricing: { prompt: '0.0000005', completion: '0.000002' },
    },
    {
      id: 'google/gemini-4-neon',
      canonical_slug: 'google/gemini-4-neon-20261220',
      name: 'Google: Gemini 4 Neon',
      created: 1797724800, // 2026-12-20 UTC
      pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.00000015' },
    },
    {
      id: 'google/gemini-4-hydrogen',
      canonical_slug: 'google/gemini-4-hydrogen-20260901',
      name: 'Google: Gemini 4 Hydrogen',
      created: 1788220800, // 2026-09-01 UTC
      pricing: { prompt: '0.0000015', completion: '0.0000075', input_cache_read: '0.000000075' },
    },
    // Model with no input_cache_read to test hasCachePrice=false fallback.
    {
      id: 'openai/gpt-no-cache',
      canonical_slug: 'openai/gpt-no-cache-20260815',
      name: 'OpenAI: GPT No Cache',
      created: 1786752000,
      pricing: { prompt: '0.000002', completion: '0.000008' },
    },
    // Batch-only slug (no standard model) — must never fall back to half-price :batch!
    {
      id: 'vendor/batch-only-model:batch',
      canonical_slug: 'vendor/batch-only-model',
      name: 'Batch Only Model',
      created: 1797206400,
      pricing: { prompt: '0.0000005', completion: '0.000001' },
    },
  ],
}

const OPENROUTER_RANKINGS_HTML = makeRscHtml([
  '12:["$","div",null,{"rankingData":',
  JSON.stringify([
    {
      date: '2026-12-29',
      model_permaslug: 'deepseek/deepseek-v4.1-flash-20261214',
      variant: 'standard',
      total_prompt_tokens: 600_000_000,
      total_completion_tokens: 100_000_000,
      count: 100_000,
    },
    {
      date: '2026-12-29',
      model_permaslug: 'anthropic/claude-opus-5.6-20261110',
      variant: 'standard',
      total_prompt_tokens: 160_000_000,
      total_completion_tokens: 40_000_000,
      count: 25_000,
    },
    {
      date: '2026-12-29',
      model_permaslug: 'google/gemini-4-neon-20261220',
      variant: 'standard',
      total_prompt_tokens: 80_000_000,
      total_completion_tokens: 20_000_000,
      count: 12_000,
    },
    {
      date: '2026-12-29',
      model_permaslug: 'deepseek/deepseek-v4.1-flash-20261214',
      variant: 'free',
      total_prompt_tokens: 900_000_000,
      total_completion_tokens: 100_000_000,
      count: 500_000,
    },
  ]),
  '}]',
])

const REQUESTY_MODELS_FIXTURE = {
  data: [
    {
      id: 'anthropic/claude-opus-5.6',
      input_price: 0.000004,
      cached_price: 0.0000002,
      output_price: 0.00002,
      created: 1762732800,
    },
    {
      id: 'google/gemini-4-neon',
      input_price: 0.000003,
      cached_price: 0.00000015,
      output_price: 0.000015,
      created: 1797724800,
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214',
      input_price: 0.0000003,
      cached_price: 0.000000006,
      output_price: 0.0000012,
      created: null, // Intentionally null to exercise -MMDD suffix detection
    },
    {
      id: 'google/gemini-4-hydrogen',
      input_price: 0.0000015,
      cached_price: 0.000000075,
      output_price: 0.0000075,
      created: 1788220800,
    },
  ],
}

const REQUESTY_RANKINGS_PAYLOAD = {
  data: {
    version: '1',
    weeks: ['2026-12-21', '2026-12-28'],
    platform: {
      blended_cost_per_mtok_usd: 0.42,
      cache_hit_rate_pct: 82.1,
      model_count: 4,
    },
    models: [
      {
        key: 'claude-opus-5.6',
        name: 'Claude Opus 5.6',
        model_lab: 'anthropic',
        open_weights: false,
        summary: {
          token_share_pct: 25.0,
          spend_share_pct: 60.0,
          blended_cost_per_mtok_usd: 4.1,
          cache_hit_rate_pct: 84.0,
        },
        series: {
          token_share_pct: [20.0, 30.0],
          spend_share_pct: [55.0, 65.0],
          blended_cost_per_mtok_usd: [4.0, 4.2],
          cache_hit_rate_pct: [83.0, 85.0],
        },
      },
      {
        key: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        model_lab: 'google',
        open_weights: false,
        summary: {
          token_share_pct: 20.0,
          spend_share_pct: 25.0,
          blended_cost_per_mtok_usd: 3.1,
          cache_hit_rate_pct: 86.0,
        },
        series: {
          token_share_pct: [15.0, 25.0],
          spend_share_pct: [22.0, 28.0],
          blended_cost_per_mtok_usd: [3.0, 3.2],
          cache_hit_rate_pct: [85.0, 87.0],
        },
      },
      {
        key: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        model_lab: 'google',
        open_weights: false,
        summary: {
          token_share_pct: 15.0,
          spend_share_pct: 10.0,
          blended_cost_per_mtok_usd: 1.5,
          cache_hit_rate_pct: 80.0,
        },
        series: {
          token_share_pct: [25.0, 15.0],
          spend_share_pct: [15.0, 5.0],
          blended_cost_per_mtok_usd: [1.5, 1.5],
          cache_hit_rate_pct: [80.0, 80.0],
        },
      },
      {
        key: 'deepseek-v4.1-flash-1214',
        name: 'DeepSeek V4.1 Flash 1214',
        model_lab: 'deepseek',
        open_weights: true,
        summary: {
          token_share_pct: 40.0,
          spend_share_pct: 5.0,
          blended_cost_per_mtok_usd: 0.2,
          cache_hit_rate_pct: 90.0,
        },
        series: {
          token_share_pct: [40.0, 30.0],
          spend_share_pct: [8.0, 2.0],
          blended_cost_per_mtok_usd: [0.2, 0.22],
          cache_hit_rate_pct: [90.0, 91.0],
        },
      },
    ],
  },
}

const REQUESTY_RANKINGS_HTML = makeRscHtml([
  '9:["$","$L11",null,',
  JSON.stringify(REQUESTY_RANKINGS_PAYLOAD),
  ']\n',
])

function makeHealthyMockFetch(): typeof globalThis.fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === API_ECONOMICS_ENDPOINTS.openrouterModels) {
      return new Response(JSON.stringify(OPENROUTER_MODELS_FIXTURE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === API_ECONOMICS_ENDPOINTS.openrouterRankings) {
      return new Response(OPENROUTER_RANKINGS_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    if (url === API_ECONOMICS_ENDPOINTS.requestyModels) {
      return new Response(JSON.stringify(REQUESTY_MODELS_FIXTURE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === API_ECONOMICS_ENDPOINTS.requestyRankings) {
      return new Response(REQUESTY_RANKINGS_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof globalThis.fetch
}

// ── Unit Tests ───────────────────────────────────────────────────────────────────

describe('API Economics formulas (1GW article parity)', () => {
  it('computes exact 80/20 + 85% cache-hit blended prices for DeepSeek, Opus, and Gemini 4 Neon', () => {
    // DeepSeek V4.1 Flash 1214: input $0.30, cache $0.006, output $1.20 -> $0.2801 ($0.28)
    const deepseek = computeArticleBlendedUsd(0.3, 0.006, 1.2)
    expect(deepseek.hasCachePrice).toBe(true)
    expect(roundTo(deepseek.articleBlendedUsd, 4)).toBe(0.2801)
    expect(roundTo(deepseek.articleBlendedUsd, 2)).toBe(0.28)

    // Claude Opus 5.6: input $4.00, cache $0.20, output $20.00 -> $4.616 ($4.62)
    const opus = computeArticleBlendedUsd(4.0, 0.2, 20.0)
    expect(opus.hasCachePrice).toBe(true)
    expect(roundTo(opus.articleBlendedUsd, 4)).toBe(4.616)
    expect(roundTo(opus.articleBlendedUsd, 2)).toBe(4.62)

    // Gemini 4 Neon: input $3.00, cache $0.15, output $15.00 -> $3.462 ($3.46)
    const neon = computeArticleBlendedUsd(3.0, 0.15, 15.0)
    expect(neon.hasCachePrice).toBe(true)
    expect(roundTo(neon.articleBlendedUsd, 4)).toBe(3.462)
    expect(roundTo(neon.articleBlendedUsd, 2)).toBe(3.46)

    // Fallback when cache price is missing/null -> uses inputPerM and marks hasCachePrice=false
    const noCache = computeArticleBlendedUsd(2.0, null, 8.0)
    expect(noCache.hasCachePrice).toBe(false)
    // 0.80 * 2.0 + 0.20 * 8.0 = 1.6 + 1.6 = 3.2
    expect(roundTo(noCache.articleBlendedUsd, 4)).toBe(3.2)
    expect(articleBlendedUsd(2.0, undefined, 8.0)).toBeCloseTo(3.2, 8)
  })

  it('classifies automatic price tiers at exact boundaries', () => {
    expect(classifyPriceTier(4.616)).toBe('flagship')
    expect(classifyPriceTier(3.0)).toBe('flagship')
    expect(classifyPriceTier(2.9999)).toBe('mid')
    expect(classifyPriceTier(1.731)).toBe('mid')
    expect(classifyPriceTier(1.0)).toBe('mid')
    expect(classifyPriceTier(0.9999)).toBe('economy')
    expect(classifyPriceTier(0.2801)).toBe('economy')
  })

  it('computes exact 1GW GB300 ROIC reference points and all 4 zone lights', () => {
    // $1.75 -> 46.0% ROIC, $30.40B rev, benchmark
    const benchmark = calc1gwMetrics(1.75)
    expect(benchmark.implied1gwRevBUsd).toBe(30.4)
    expect(benchmark.implied1gwRoicPct).toBe(46.0)
    expect(benchmark.statusZone).toBe('benchmark')

    // $1.00 -> 19.7% ROIC, $17.37B rev, watch
    const watch = calc1gwMetrics(1.0)
    expect(watch.implied1gwRevBUsd).toBe(17.37)
    expect(watch.implied1gwRoicPct).toBe(19.7)
    expect(watch.statusZone).toBe('watch')

    // $0.44 -> accounting breakeven floor, redline
    const redline = calc1gwMetrics(0.44)
    expect(redline.implied1gwRevBUsd).toBe(7.64)
    expect(redline.statusZone).toBe('redline')

    // Below $0.44 -> breakeven_breach, negative EBIT has no tax credit
    const breach = calc1gwMetrics(0.362)
    expect(breach.implied1gwRevBUsd).toBe(6.29)
    expect(breach.implied1gwEbitBUsd).toBe(-1.31)
    expect(breach.implied1gwNopatBUsd).toBe(-1.31)
    expect(breach.implied1gwRoicPct).toBe(-3.4)
    expect(breach.statusZone).toBe('breakeven_breach')

    // null -> unknown
    expect(calc1gwMetrics(null).statusZone).toBe('unknown')
  })

  it('detects <=30d new models from created timestamp, -YYYYMMDD, and -MMDD suffixes (with year rollover)', () => {
    // Unix timestamp (seconds)
    expect(parseCreatedDate(1797206400, '', '2026-12-30')).toBe('2026-12-14')
    // Unix timestamp (ms)
    expect(parseCreatedDate(1797206400_000, '', '2026-12-30')).toBe('2026-12-14')
    // -YYYYMMDD suffix
    expect(parseCreatedDate(null, 'deepseek/deepseek-v4.1-flash-20261214', '2026-12-30')).toBe(
      '2026-12-14',
    )
    // -MMDD suffix in same year
    expect(parseCreatedDate(null, 'deepseek-v4.1-flash-1214', '2026-12-30')).toBe('2026-12-14')
    // -MMDD suffix across Jan 1 year rollover
    expect(parseCreatedDate(null, 'deepseek-v4.1-flash-1214', '2027-01-05')).toBe('2026-12-14')

    expect(isWithinDays('2026-12-14', '2026-12-30', 30)).toBe(true)
    expect(isWithinDays('2026-11-30', '2026-12-30', 30)).toBe(true)
    expect(isWithinDays('2026-11-29', '2026-12-30', 30)).toBe(false)
    expect(isWithinDays('2026-12-14', '2027-01-05', 30)).toBe(true)
    expect(isWithinDays('2027-01-10', '2026-12-30', 30)).toBe(false)
  })
})

describe('OpenRouter & Requesty RSC parsing and variant filtering', () => {
  it('extracts Next.js RSC payloads and balanced JSON objects', () => {
    const html = makeRscHtml(['prefix ', '{"data":{"version":"1","nested":{"a":"b}c"}}}', ' suffix'])
    const joined = extractRscJoined(html)
    expect(joined).toContain('{"data":{"version":"1"')
    const obj = extractJsonObjectAt(joined, joined.indexOf('{"data":')) as {
      data: { version: string; nested: { a: string } }
    }
    expect(obj.data.version).toBe('1')
    expect(obj.data.nested.a).toBe('b}c')
  })

  it('strictly filters OpenRouter :batch / :tee / :free / :nitro variants so :batch NEVER overwrites standard price', () => {
    const parsed = parseOpenRouterData(
      OPENROUTER_MODELS_FIXTURE,
      OPENROUTER_RANKINGS_HTML,
      '2026-12-30',
    )

    // Catalog only includes non-colon standard model IDs
    const catalogIds = parsed.catalogPrices.map((c) => c.modelId)
    expect(catalogIds).toEqual([
      'anthropic/claude-opus-5.6',
      'deepseek/deepseek-v4.1-flash-1214',
      'google/gemini-4-neon',
      'google/gemini-4-hydrogen',
      'openai/gpt-no-cache',
    ])
    expect(catalogIds.some((id) => id.includes(':'))).toBe(false)

    // Standard prices verified (NOT half-price :batch and NOT double-price :nitro)
    const opusCatalog = parsed.catalogPrices.find((c) => c.modelId === 'anthropic/claude-opus-5.6')!
    expect(opusCatalog.articleBlendedUsd).toBe(4.616)
    expect(opusCatalog.tier).toBe('flagship')

    const dsCatalog = parsed.catalogPrices.find(
      (c) => c.modelId === 'deepseek/deepseek-v4.1-flash-1214',
    )!
    expect(dsCatalog.articleBlendedUsd).toBe(0.2801)
    expect(dsCatalog.tier).toBe('economy')

    const noCacheCatalog = parsed.catalogPrices.find((c) => c.modelId === 'openai/gpt-no-cache')!
    expect(noCacheCatalog.hasCachePrice).toBe(false)
    expect(noCacheCatalog.cacheReadPerM).toBeNull()
    expect(noCacheCatalog.articleBlendedUsd).toBe(3.2)

    // Rankings usage matched standard IDs, NOT :batch or :free
    const opusUsage = parsed.usageRows.find(
      (u) => u.modelKey === 'anthropic/claude-opus-5.6-20261110',
    )!
    expect(opusUsage.matchedModelId).toBe('anthropic/claude-opus-5.6')
    expect(opusUsage.articleBlendedUsd).toBe(4.616)

    const dsPaidUsage = parsed.usageRows.find(
      (u) => u.modelKey === 'deepseek/deepseek-v4.1-flash-20261214' && u.variant === 'standard',
    )!
    expect(dsPaidUsage.matchedModelId).toBe('deepseek/deepseek-v4.1-flash-1214')
    expect(dsPaidUsage.articleBlendedUsd).toBe(0.2801)
    expect(dsPaidUsage.isNew30d).toBe(true)

    // Free variant excluded from paid weighting; new-model share/weighted computed accurately
    const summary = computeWeightedSummary(
      parsed.usageRows,
      'totalTokens',
      'openrouter',
      '2026-12-29',
      '2026-12-30',
    )!
    // Paid tokens: DeepSeek 700M (new), Opus 200M (old), Neon 100M (new) -> total 1000M
    expect(summary.paidModelCount).toBe(3)
    // Weighted avg = (700 * 0.2801 + 200 * 4.616 + 100 * 3.462) / 1000 = 1.46547 -> 1.465
    expect(summary.allPaidArticleWeightedUsd).toBe(1.465)
    // Closed only = (200 * 4.616 + 100 * 3.462) / 300 = 4.2313 -> 4.231
    expect(summary.closedOnlyArticleWeightedUsd).toBe(4.231)
    // New <=30d share = (700 + 100) / 1000 = 80%
    expect(summary.newModels30dSharePct).toBe(80)
    // New <=30d weighted = (700 * 0.2801 + 100 * 3.462) / 800 = 0.6778375 -> 0.678
    expect(summary.newModels30dWeightedUsd).toBe(0.678)
    // Tier shares: flagship 30% (Opus+Neon), mid 0%, economy 70% (DeepSeek)
    expect(summary.tierFlagshipSharePct).toBe(30)
    expect(summary.tierMidSharePct).toBe(0)
    expect(summary.tierEconomySharePct).toBe(70)
  })

  it('never falls back to :batch when a slug has only a :batch entry', () => {
    const html = makeRscHtml([
      JSON.stringify([
        {
          date: '2026-12-29',
          model_permaslug: 'vendor/batch-only-model',
          variant: 'standard',
          total_prompt_tokens: 1000,
          total_completion_tokens: 200,
          count: 5,
        },
      ]),
    ])
    const parsed = parseOpenRouterData(OPENROUTER_MODELS_FIXTURE, html, '2026-12-30')
    expect(parsed.usageRows[0]!.matchedModelId).toBeNull()
    expect(parsed.usageRows[0]!.articleBlendedUsd).toBeNull()
    expect(parsed.usageRows[0]!.tier).toBe('unmatched')
  })

  it('parses Requesty models & RSC 10-week payload with -MMDD new-model detection', () => {
    const parsed = parseRequestyData(
      REQUESTY_MODELS_FIXTURE,
      REQUESTY_RANKINGS_HTML,
      '2026-12-30',
    )
    expect(parsed.catalogPrices).toHaveLength(4)
    expect(parsed.weeks).toEqual(['2026-12-21', '2026-12-28'])
    expect(parsed.weeklyRows).toHaveLength(8)

    const dsWeek = parsed.weeklyRows.find(
      (r) => r.modelKey === 'deepseek-v4.1-flash-1214' && r.periodKey === '2026-12-28',
    )!
    expect(dsWeek.createdDate).toBe('2026-12-14')
    expect(dsWeek.isNew30d).toBe(true)
    expect(dsWeek.articleBlendedUsd).toBe(0.2801)
    expect(dsWeek.cacheHitRatePct).toBe(91.0)
  })
})

describe('fetchTextWithRetry & graceful degradation', () => {
  it('retries once on transient 503/429 and fails fast on 404', async () => {
    let calls = 0
    const mock503 = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response('busy', { status: 503 })
      return new Response('ok-body', { status: 200 })
    }) as unknown as typeof globalThis.fetch

    const text = await fetchTextWithRetry('https://example.com/a', {
      fetchImpl: mock503,
      maxRetries: 1,
      retryDelayMs: 0,
    })
    expect(text).toBe('ok-body')
    expect(calls).toBe(2)

    let calls404 = 0
    const mock404 = vi.fn(async () => {
      calls404 += 1
      return new Response('missing', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    await expect(
      fetchTextWithRetry('https://example.com/missing', {
        fetchImpl: mock404,
        maxRetries: 2,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow('HTTP 404')
    expect(calls404).toBe(1)
  })

  it('degrades gracefully when one platform fails or returns malformed RSC', async () => {
    const db = new Database(':memory:')
    const store = new KnowledgeMiddlewareStore(db)
    const fetchPartial = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === API_ECONOMICS_ENDPOINTS.openrouterModels) {
        return new Response('upstream outage', { status: 502 })
      }
      if (url === API_ECONOMICS_ENDPOINTS.openrouterRankings) {
        return new Response('<html>no rsc here</html>', { status: 200 })
      }
      if (url === API_ECONOMICS_ENDPOINTS.requestyModels) {
        return new Response(JSON.stringify(REQUESTY_MODELS_FIXTURE), { status: 200 })
      }
      if (url === API_ECONOMICS_ENDPOINTS.requestyRankings) {
        return new Response(REQUESTY_RANKINGS_HTML, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const res = await collectApiEconomics({
      now: '2026-12-30T10:00:00Z',
      fetchImpl: fetchPartial,
      maxRetries: 1,
      retryDelayMs: 0,
      store: store.schemas,
      storeLocation: ':memory:',
    })

    expect(res.ok).toBe(true)
    expect(res.status).toBe('partial')
    expect(res.platforms.openrouter.ok).toBe(false)
    expect(res.platforms.openrouter.error).toBeTruthy()
    expect(res.platforms.requesty.ok).toBe(true)
    expect(res.sync?.ok).toBe(true)
    expect(store.schemas.queryRecords('api_weighted_index')).toHaveLength(2)
    expect(store.schemas.queryRecords('api_model_prices_monthly')).toHaveLength(4)
    expect(store.schemas.queryRecords('api_usage_snapshots')).toHaveLength(4)
    db.close()
  })

  it('returns status=failed and ok=false when BOTH platforms fail', async () => {
    const fetchAllBroken = vi.fn(async () => new Response('<html>malformed</html>', { status: 200 })) as unknown as typeof globalThis.fetch
    const res = await collectApiEconomics({
      now: '2026-12-30T10:00:00Z',
      fetchImpl: fetchAllBroken,
      maxRetries: 0,
      retryDelayMs: 0,
    })
    expect(res.ok).toBe(false)
    expect(res.status).toBe('failed')
    expect(res.platforms.openrouter.ok).toBe(false)
    expect(res.platforms.requesty.ok).toBe(false)
    expect(res.errors.length).toBe(2)
  })
})

describe('Idempotent upsert across all 3 Stream Custom Schemas (SQLite & HTTP)', () => {
  let tmpDir: string
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'stream-api-econ-'))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('upserts all 3 schemas idempotently in CustomSchemaStore (0 duplicates across repeated runs)', async () => {
    const db = new Database(join(tmpDir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db)
    const mockFetch = makeHealthyMockFetch()
    const snapshotPath = join(tmpDir, 'nested', 'api-economics-latest.json')

    // Run 1
    const run1 = await collectApiEconomics({
      now: '2026-12-30T10:00:00Z',
      fetchImpl: mockFetch,
      maxRetries: 0,
      retryDelayMs: 0,
      store: knowledge.schemas,
      storeLocation: join(tmpDir, 'knowledge.db'),
      outSnapshotPath: snapshotPath,
    })

    expect(run1.ok).toBe(true)
    expect(run1.status).toBe('ok')
    expect(run1.sync?.ok).toBe(true)
    expect(existsSync(snapshotPath)).toBe(true)
    const snapJson = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    expect(snapJson.status).toBe('ok')
    expect(snapJson.records).toBeUndefined() // Snapshot stays compact (no full raw records dump)

    const registeredIds = knowledge.schemas.listSchemas().map((s) => s.schemaId).sort()
    expect(registeredIds).toEqual(API_ECONOMICS_SCHEMAS.map((s) => s.schemaId).sort())

    const idxCount1 = knowledge.schemas.queryRecords('api_weighted_index').length
    const usageCount1 = knowledge.schemas.queryRecords('api_usage_snapshots').length
    const priceCount1 = knowledge.schemas.queryRecords('api_model_prices_monthly').length
    expect(idxCount1).toBe(3) // 1 OpenRouter + 2 Requesty weeks
    expect(usageCount1).toBe(8) // 4 OpenRouter + 4 Requesty latest week
    expect(priceCount1).toBe(9) // 5 OpenRouter standard + 4 Requesty

    // Run 2 (identical timestamp -> all unchanged, 0 inserts, 0 duplicates)
    const run2 = await collectApiEconomics({
      now: '2026-12-30T10:00:00Z',
      fetchImpl: mockFetch,
      maxRetries: 0,
      retryDelayMs: 0,
      store: knowledge.schemas,
    })
    expect(run2.sync?.ingested.api_weighted_index.inserted).toBe(0)
    expect(run2.sync?.ingested.api_weighted_index.unchanged).toBe(3)
    expect(run2.sync?.ingested.api_model_prices_monthly.inserted).toBe(0)
    expect(run2.sync?.ingested.api_model_prices_monthly.unchanged).toBe(9)

    // Run 3 (later timestamp -> updated in place, still 0 duplicates & identical row count!)
    const run3 = await collectApiEconomics({
      now: '2026-12-30T13:00:00Z',
      fetchImpl: mockFetch,
      maxRetries: 0,
      retryDelayMs: 0,
      store: knowledge.schemas,
    })
    expect(run3.sync?.ingested.api_weighted_index.inserted).toBe(0)
    expect(run3.sync?.ingested.api_weighted_index.updated).toBe(3)
    expect(run3.sync?.ingested.api_usage_snapshots.inserted).toBe(0)
    expect(run3.sync?.ingested.api_usage_snapshots.updated).toBe(8)
    expect(run3.sync?.ingested.api_model_prices_monthly.inserted).toBe(0)
    expect(run3.sync?.ingested.api_model_prices_monthly.updated).toBe(9)

    // Raw SQLite row counts (including history) must have ZERO duplicates!
    const rawTotal = (
      db.prepare('SELECT COUNT(*) AS c FROM knowledge_records').get() as { c: number }
    ).c
    expect(rawTotal).toBe(idxCount1 + usageCount1 + priceCount1)

    db.close()
  })

  it('syncs idempotently over real Stream HTTP /api/v1/schemas routes and serves clean GET records', async () => {
    const db = new Database(':memory:')
    const knowledge = new KnowledgeMiddlewareStore(db)
    const app = new Hono()
    mountMiddlewareRoutes(app, { knowledge })

    const streamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      return app.request(`${url.pathname}${url.search}`, init)
    }) as unknown as typeof globalThis.fetch

    const upstreamFetch = makeHealthyMockFetch()

    const r1 = await collectApiEconomics({
      now: '2026-12-30T10:00:00Z',
      fetchImpl: upstreamFetch,
      streamFetchImpl: streamFetch,
      maxRetries: 0,
      retryDelayMs: 0,
      baseUrl: 'http://127.0.0.1:8900',
    })
    expect(r1.ok).toBe(true)
    expect(r1.sync?.ok).toBe(true)
    expect(r1.sync?.target).toBe('http')

    // Run twice to verify HTTP idempotency
    const r2 = await collectApiEconomics({
      now: '2026-12-30T11:00:00Z',
      fetchImpl: upstreamFetch,
      streamFetchImpl: streamFetch,
      maxRetries: 0,
      retryDelayMs: 0,
      baseUrl: 'http://127.0.0.1:8900',
    })
    expect(r2.ok).toBe(true)
    expect(r2.sync?.ingested.api_weighted_index.inserted).toBe(0)
    expect(r2.sync?.ingested.api_model_prices_monthly.inserted).toBe(0)
    expect(r2.sync?.ingested.api_usage_snapshots.inserted).toBe(0)

    // Verify all 3 GET /api/v1/schemas/:schemaId/records endpoints return clean JSON
    for (const [schemaId, expectedCount] of [
      ['api_weighted_index', 3],
      ['api_usage_snapshots', 8],
      ['api_model_prices_monthly', 9],
    ] as const) {
      const resp = await app.request(`/api/v1/schemas/${schemaId}/records`)
      expect(resp.status).toBe(200)
      const body = (await resp.json()) as { ok: boolean; data: Array<{ recordKey: string }> }
      expect(body.ok).toBe(true)
      expect(body.data).toHaveLength(expectedCount)
    }

    db.close()
  })
})

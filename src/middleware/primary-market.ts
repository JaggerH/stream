/**
 * Native Primary Market Long-Term Intelligence Collector, 4 Custom Schemas & Backflow Exporter.
 *
 * Zero-credential TypeScript pipeline covering Phase 1 (Overseas 14 tech giants & top VCs +
 * full SEC L1 Form D / N-PORT / 13F-HR / XBRL) and Phase 2 (China 10 tech CVCs & top VCs via
 * HKEXnews L1 + isolated Chinese tech/VC RSS feeds + curated China deals).
 *
 * Idempotently registers and upserts 4 native Stream Custom Schemas:
 *   1) `pm_portfolio_holdings` (`<investor>:<companyNorm>`)
 *   2) `pm_sec_filings`        (`<filingType>:<recordId>`)
 *   3) `pm_funding_rounds`     (`<companyNorm>:<roundDate>:<roundStageNorm>`)
 *   4) `pm_company_metrics`    (`<companyNorm>:<metricType>:<asOfPeriod>`)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CustomSchemaStore, RegisterSchemaInput } from '../knowledge/record-store.ts'
import {
  buildCheckSizeDisclosure,
  DEFAULT_RMB_PER_USD,
  extractChineseFundingEvents,
  formatUsdMillions,
  inferSectorTags,
  loadCatalogSnapshotsDir,
  loadCuratedDeals,
  parseHkexTitleSearchJson,
  parseLightspeedSanityPayload,
  parseRssOrAtomXml,
  parseSec13fXml,
  parseSecFormDXml,
  parseSecXbrlCompanyFacts,
  roundNum,
  UNDISCLOSED_ZH,
  type CompanyMetricSeed,
  type CuratedDealRaw,
  type EvidenceSource,
  type ExtractedCnEvent,
  type FundingParticipant,
  type FundingRoundSeed,
  type HkexAnnouncement,
  type HoldingStatus,
  type MetricType,
  type PortfolioHoldingSeed,
  type RssFeedItem,
  type Sec13fFilingSummary,
  type SecFormDRecord,
  type SecNportRecord,
  type SecXbrlSummary,
  type SourceTier,
  type ValuationTier,
} from './primary-market-parsers.ts'
import {
  canonicalCompanyDisplay,
  CHINA_INVESTOR_SLUGS,
  INVESTOR_BY_SLUG,
  normalizeCompanyName,
  PRIMARY_MARKET_INVESTORS,
  type InvestorRegion,
} from './primary-market-registry.ts'

export * from './primary-market-registry.ts'
export * from './primary-market-parsers.ts'

export const PRIMARY_MARKET_USER_AGENT =
  'StreamPrimaryMarket/1.0 (research@capitalgradient.local)'

export const PRIMARY_MARKET_SOURCE_ID = 'primary-market:native'

export const PRIMARY_MARKET_ENDPOINTS = {
  secEftsSearch: 'https://efts.sec.gov/LATEST/search-index',
  secSubmissions: (cik10: string) => `https://data.sec.gov/submissions/CIK${cik10}.json`,
  secCompanyFacts: (cik10: string) => `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik10}.json`,
  secArchiveIndex: (cikNum: string, accNoDash: string) =>
    `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accNoDash}/index.json`,
  secArchiveFile: (cikNum: string, accNoDash: string, fileName: string) =>
    `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accNoDash}/${fileName}`,
  lightspeedSanity:
    'https://o3nypcvy.apicdn.sanity.io/v2021-10-21/data/query/production?query=*%5B_type%3D%3D%22company%22%5D%7B_id%2Cname%2C%22slug%22%3Aslug.current%2Cwebsite%2Cstatus%2Cdescription%2C_updatedAt%7D',
  overseasRss: [
    { id: 'nvidia_newsroom', investor: 'nvidia', url: 'https://nvidianews.nvidia.com/releases.xml' },
    { id: 'a16z_news', investor: 'a16z', url: 'https://www.a16z.news/feed' },
    { id: 'sequoia_stories', investor: 'sequoia', url: 'https://www.sequoiacap.com/feed' },
    { id: 'microsoft_blog', investor: 'microsoft', url: 'https://blogs.microsoft.com/feed/' },
    { id: 'meta_newsroom', investor: 'meta', url: 'https://about.fb.com/news/feed/' },
  ] as const,
  hkexTitleSearch: (stockId: string, fromDate: string, toDate: string) =>
    `https://www1.hkexnews.hk/search/titleSearchServlet.do?sortDir=0&sortByOptions=DateTime&category=0&market=SEHK&stockId=${encodeURIComponent(stockId)}&documentType=-1&fromDate=${fromDate}&toDate=${toDate}&title=&searchType=0&t1code=-2&t2Gcode=-2&t2code=-2&rowRange=30&lang=E`,
  chinaRss: [
    { id: 'qbitai', name: '量子位 QbitAI', url: 'https://www.qbitai.com/feed' },
    { id: 'tmtpost', name: '钛媒体 TMTPost', url: 'https://www.tmtpost.com/rss.xml' },
    { id: 'cyzone', name: '创业邦 Cyzone', url: 'https://www.cyzone.cn/rss/' },
    { id: 'ifanr', name: '爱范儿 Ifanr', url: 'https://www.ifanr.com/feed' },
  ] as const,
} as const

// ── 4 Native Stream Custom Schema Definitions ──────────────────────────────────

export const PM_PORTFOLIO_HOLDINGS_SCHEMA: RegisterSchemaInput = {
  schemaId: 'pm_portfolio_holdings',
  name: 'Primary Market Portfolio Holdings',
  description:
    'Normalized live portfolio inventory across overseas tech giants, top VCs, and China tech CVCs/VCs with automatic co-investor computation.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'investor', 'company', 'companyNorm'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      investor: { type: 'string' },
      investorName: { type: 'string' },
      region: { type: 'string' },
      vehicle: { type: 'string' },
      company: { type: 'string' },
      companyNorm: { type: 'string' },
      website: { type: ['string', 'null'] },
      businessSummary: { type: 'string' },
      sectorTags: { type: 'array', items: { type: 'string' } },
      status: { type: 'string' },
      sourceTier: { type: 'string' },
      sources: { type: 'array' },
      firstSeenAt: { type: 'string' },
      lastSeenAt: { type: 'string' },
      coInvestors: { type: 'array', items: { type: 'string' } },
    },
  },
}

export const PM_SEC_FILINGS_SCHEMA: RegisterSchemaInput = {
  schemaId: 'pm_sec_filings',
  name: 'Primary Market SEC L1 Filings (Form D / N-PORT / 13F-HR / XBRL)',
  description:
    'Unified SEC L1 primary-market disclosures: trailing Form D private placements, N-PORT mutual-fund unicorn fair-value marks, 13F-HR institutional holdings, and XBRL non-marketable equity balances.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'filingType', 'recordId'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      filingType: { type: 'string' },
      recordId: { type: 'string' },
      investor: { type: ['string', 'null'] },
      investorName: { type: ['string', 'null'] },
      company: { type: 'string' },
      companyNorm: { type: 'string' },
      filingDate: { type: 'string' },
      reportDate: { type: ['string', 'null'] },
      valueUsdM: { type: ['number', 'null'] },
      shares: { type: ['integer', 'null'] },
      filingUrl: { type: 'string' },
      plainSummaryZh: { type: 'string' },
    },
  },
}

export const PM_FUNDING_ROUNDS_SCHEMA: RegisterSchemaInput = {
  schemaId: 'pm_funding_rounds',
  name: 'Primary Market Structured Funding Rounds',
  description:
    'Multi-participant funding rounds with explicit valuation tier, RMB/USD normalization, and strict single-investor checkSizeDisclosure separation.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'company', 'companyNorm', 'roundDate', 'roundStage', 'participants'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      company: { type: 'string' },
      companyNorm: { type: 'string' },
      region: { type: 'string' },
      roundDate: { type: 'string' },
      roundStage: { type: 'string' },
      roundTotalUsdM: { type: ['number', 'null'] },
      roundTotalOriginal: { type: ['string', 'null'] },
      postMoneyValUsdM: { type: ['number', 'null'] },
      preMoneyValUsdM: { type: ['number', 'null'] },
      valuationTier: { type: 'string' },
      valuationNote: { type: 'string' },
      businessSummary: { type: 'string' },
      sectorTags: { type: 'array', items: { type: 'string' } },
      participants: { type: 'array' },
    },
  },
}

export const PM_COMPANY_METRICS_SCHEMA: RegisterSchemaInput = {
  schemaId: 'pm_company_metrics',
  name: 'Primary Market Verified Company Metrics & Fair-Value Series',
  description:
    'Sourced valuation, revenue, ARR, shipments, active users, compute scale, and N-PORT fair-value time series with verbatim quote basis.',
  primaryKey: 'recordKey',
  updatePolicy: 'upsert',
  jsonSchema: {
    type: 'object',
    required: ['recordKey', 'company', 'companyNorm', 'metricType', 'asOfPeriod', 'sourceUrl'],
    additionalProperties: true,
    properties: {
      recordKey: { type: 'string' },
      company: { type: 'string' },
      companyNorm: { type: 'string' },
      metricType: { type: 'string' },
      value: { type: ['number', 'null'] },
      unit: { type: 'string' },
      displayValue: { type: 'string' },
      asOfPeriod: { type: 'string' },
      sourceUrl: { type: 'string' },
      sourceTier: { type: 'string' },
      quoteSummary: { type: 'string' },
    },
  },
}

export const PRIMARY_MARKET_SCHEMAS: readonly RegisterSchemaInput[] = [
  PM_PORTFOLIO_HOLDINGS_SCHEMA,
  PM_SEC_FILINGS_SCHEMA,
  PM_FUNDING_ROUNDS_SCHEMA,
  PM_COMPANY_METRICS_SCHEMA,
]

// ── Record Interfaces ──────────────────────────────────────────────────────────

export interface PmPortfolioHoldingRecord extends Record<string, unknown> {
  recordKey: string
  investor: string
  investorName: string
  region: InvestorRegion
  vehicle: string
  company: string
  companyNorm: string
  website: string | null
  businessSummary: string
  sectorTags: string[]
  status: HoldingStatus
  sourceTier: SourceTier
  sources: EvidenceSource[]
  firstSeenAt: string
  lastSeenAt: string
  coInvestors: string[]
}

export interface PmSecFilingRecord extends Record<string, unknown> {
  recordKey: string
  filingType: 'form_d' | 'n_port' | 'form_13f' | 'xbrl_equity'
  recordId: string
  investor: string | null
  investorName: string | null
  company: string
  companyNorm: string
  filingDate: string
  reportDate: string | null
  valueUsdM: number | null
  shares: number | null
  filingUrl: string
  plainSummaryZh: string
}

export interface PmFundingRoundRecord extends Record<string, unknown> {
  recordKey: string
  company: string
  companyNorm: string
  region: InvestorRegion
  roundDate: string
  roundStage: string
  roundTotalUsdM: number | null
  roundTotalOriginal: string | null
  postMoneyValUsdM: number | null
  preMoneyValUsdM: number | null
  valuationTier: ValuationTier
  valuationNote: string
  businessSummary: string
  sectorTags: string[]
  participants: FundingParticipant[]
}

export interface PmCompanyMetricRecord extends Record<string, unknown> {
  recordKey: string
  company: string
  companyNorm: string
  metricType: MetricType
  value: number | null
  unit: string
  displayValue: string
  asOfPeriod: string
  sourceUrl: string
  sourceTier: SourceTier
  quoteSummary: string
}

export interface PrimaryMarketRecordsBundle {
  portfolioHoldings: PmPortfolioHoldingRecord[]
  secFilings: PmSecFilingRecord[]
  fundingRounds: PmFundingRoundRecord[]
  companyMetrics: PmCompanyMetricRecord[]
}

export interface PrimaryMarketSchemaWriteStats {
  schemaId: string
  count: number
  inserted: number
  updated: number
  unchanged: number
  status?: number
  error?: string
}

export interface PrimaryMarketSyncResult {
  ok: boolean
  target: 'http' | 'sqlite'
  location: string
  schemas: Record<string, { ok: boolean; status?: number; error?: string }>
  ingested: Record<string, PrimaryMarketSchemaWriteStats>
  errors: string[]
}

export interface SourceStatusEntry {
  source: string
  ok: boolean
  count: number
  error?: string
  durationMs: number
}

export interface CoInvestmentGraph {
  nodes: Array<{
    id: string
    label: string
    type: 'investor' | 'company'
    region?: InvestorRegion
    category?: string
    degree: number
  }>
  edges: Array<{
    source: string
    target: string
    sharedCount: number
    companies: string[]
  }>
  top_shared_companies: Array<{
    company: string
    companyNorm: string
    investorCount: number
    overseasCount: number
    chinaCount: number
    investors: Array<{ slug: string; name: string; region: InvestorRegion }>
    sectorTags: string[]
  }>
}

export interface PrimaryMarketBackflowSummary {
  // Backwards-compatible keys required by build_desk.py
  generated_at: string
  investor_count: number
  total_curated_deals: number
  total_official_portfolios: number
  global_sector_counts: Array<[string, number]>
  sec_books: Array<Record<string, unknown>>
  investors: Record<string, Record<string, unknown>>
  cross_investor_consensus: Array<Record<string, unknown>>
  official_overlap_nvidia_a16z: Array<Record<string, unknown>>
  diff_latest: Record<string, unknown>

  // New 4D primary-market intelligence sections
  co_investment_graph: CoInvestmentGraph
  funding_rounds_summary: {
    total_rounds: number
    disclosed_valuation_rounds: number
    latest_rounds: Array<Record<string, unknown>>
    top_rounds_by_size: Array<Record<string, unknown>>
  }
  company_metrics_summary: Record<
    string,
    {
      company: string
      companyNorm: string
      valuation: string
      revenue: string
      arr: string
      shipments: string
      compute_scale: string
      nport_median_price_per_share: string
      metrics: PmCompanyMetricRecord[]
    }
  >
  sec_13f_xbrl_summary: {
    filers_13f: Sec13fFilingSummary[]
    xbrl_equity: SecXbrlSummary[]
    form_d_recent_count: number
    form_d_latest_date: string | null
    n_port_count: number
  }
  domestic_cvc_summary: {
    tracked_investors: number
    active_investors_with_holdings: number
    holdings_count: number
    funding_rounds_count: number
    hkex_announcements_count: number
    recent_deals: Array<Record<string, unknown>>
    hkex_announcements: HkexAnnouncement[]
    co_investments: Array<Record<string, unknown>>
  }
}

export interface PrimaryMarketSnapshot {
  ok: boolean
  status: 'ok' | 'partial' | 'failed'
  generatedAt: string
  asOfDate: string
  counts: {
    portfolioHoldings: number
    secFilings: number
    secFormD: number
    secNport: number
    sec13f: number
    secXbrl: number
    fundingRounds: number
    companyMetrics: number
    hkexAnnouncements: number
    cnExtractedEvents: number
    coInvestmentCompanies: number
  }
  sources: SourceStatusEntry[]
  warnings: string[]
  errors: string[]
  sync: PrimaryMarketSyncResult | null
  exportedSummaryPath: string | null
}

export interface PrimaryMarketCollectionResult extends PrimaryMarketSnapshot {
  records: PrimaryMarketRecordsBundle
  backflowSummary: PrimaryMarketBackflowSummary
}

// ── HTTP Fetch Helpers with Polite Rate Pacing & Retry ─────────────────────────

interface FetchOpts {
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  maxRetries?: number
  retryDelayMs?: number
  headers?: Record<string, string>
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchTextRetry(url: string, opts: FetchOpts = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 20_000
  const maxRetries = opts.maxRetries ?? 1
  const retryDelayMs = opts.retryDelayMs ?? 300
  const headers: Record<string, string> = {
    'user-agent': PRIMARY_MARKET_USER_AGENT,
    accept: 'application/json, application/xml, text/xml, text/html, */*',
    ...(opts.headers ?? {}),
  }

  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${res.statusText} (${url})`)
        if (res.status >= 500 || res.status === 429) {
          lastErr = err
          if (attempt < maxRetries) {
            await sleepMs(retryDelayMs * (attempt + 1))
            continue
          }
        }
        throw err
      }
      return await res.text()
    } catch (err) {
      lastErr = err
      if (attempt < maxRetries) {
        await sleepMs(retryDelayMs * (attempt + 1))
        continue
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

async function fetchJsonRetry<T = unknown>(url: string, opts: FetchOpts = {}): Promise<T> {
  const text = await fetchTextRetry(url, opts)
  try {
    return JSON.parse(text) as T
  } catch (err) {
    throw new Error(`Invalid JSON from ${url}: ${(err as Error).message}`)
  }
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function shiftDateDays(isoDate: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`)
  if (!Number.isFinite(ms)) return isoDate
  return formatUtcDate(new Date(ms + deltaDays * 86_400_000))
}

// ── Live SEC L1 Collectors ─────────────────────────────────────────────────────

async function collectSecFormD(
  asOfDate: string,
  days: number,
  secDelayMs: number,
  fetchOpts: FetchOpts,
): Promise<{ records: SecFormDRecord[]; warnings: string[] }> {
  const warnings: string[] = []
  const startDt = shiftDateDays(asOfDate, -days)
  const queries = [
    '"AI" OR "artificial intelligence" OR "robotics" OR "semiconductor" OR "photonics" OR "quantum" OR "compute" OR "autonomous"',
    '"Other Technology"',
    '"sequoia" OR "andreessen" OR "a16z" OR "founders fund" OR "thrive" OR "benchmark" OR "coatue" OR "lightspeed" OR "tiger global" OR "khosla"',
  ]

  interface EftsHitSrc {
    adsh?: string
    ciks?: string[]
    file_date?: string
    display_names?: string[]
  }

  const hitsByAdsh = new Map<string, EftsHitSrc>()

  for (const q of queries) {
    const qs = new URLSearchParams({
      forms: 'D,D/A',
      dateRange: 'custom',
      startdt: startDt,
      enddt: asOfDate,
      q,
    })
    const url = `${PRIMARY_MARKET_ENDPOINTS.secEftsSearch}?${qs.toString()}`
    try {
      const data = await fetchJsonRetry<{
        hits?: { hits?: Array<{ _source?: EftsHitSrc }> }
      }>(url, fetchOpts)
      const hits = data?.hits?.hits ?? []
      for (const h of hits.slice(0, 30)) {
        const src = h?._source
        if (src?.adsh && !hitsByAdsh.has(src.adsh)) {
          hitsByAdsh.set(src.adsh, src)
        }
      }
    } catch (err) {
      warnings.push(`sec form_d query failed: ${(err as Error).message}`)
    }
    await sleepMs(secDelayMs)
  }

  // Sort newest filings first so latest dates up to asOfDate are always prioritized
  const sortedHits = [...hitsByAdsh.values()]
    .filter((h) => h.adsh && h.ciks?.length && h.file_date)
    .sort((a, b) => (b.file_date ?? '').localeCompare(a.file_date ?? ''))
    .slice(0, 35)

  const records: SecFormDRecord[] = []
  for (const src of sortedHits) {
    const adsh = src.adsh!
    const cikInt = String(Number(String(src.ciks![0]).replace(/^0+/, '') || '0'))
    const accNoDash = adsh.replace(/-/g, '')
    const xmlUrl = PRIMARY_MARKET_ENDPOINTS.secArchiveFile(cikInt, accNoDash, 'primary_doc.xml')
    try {
      const xmlText = await fetchTextRetry(xmlUrl, fetchOpts)
      const fallbackName = (src.display_names?.[0] ?? '').split('(CIK')[0]?.trim()
      const parsed = parseSecFormDXml(xmlText, {
        accession: adsh,
        cik: cikInt,
        filingDate: src.file_date!,
        fallbackName,
        filingUrl: xmlUrl,
      })
      if (parsed) records.push(parsed)
    } catch {
      // Skip individual XML timeouts/404s gracefully
    }
    await sleepMs(secDelayMs)
  }

  return { records, warnings }
}

async function collectSec13fAll(
  secDelayMs: number,
  fetchOpts: FetchOpts,
): Promise<{ filings: Sec13fFilingSummary[]; warnings: string[] }> {
  const filings: Sec13fFilingSummary[] = []
  const warnings: string[] = []
  const targets = PRIMARY_MARKET_INVESTORS.filter((inv) => inv.has13f && inv.secCik)

  for (const inv of targets) {
    const cik10 = inv.secCik!
    const cikNum = String(Number(cik10))
    try {
      const sub = await fetchJsonRetry<{
        filings?: {
          recent?: {
            form?: string[]
            filingDate?: string[]
            reportDate?: string[]
            accessionNumber?: string[]
          }
        }
      }>(PRIMARY_MARKET_ENDPOINTS.secSubmissions(cik10), fetchOpts)
      await sleepMs(secDelayMs)

      const recent = sub?.filings?.recent
      const forms = recent?.form ?? []
      const dates = recent?.filingDate ?? []
      const periods = recent?.reportDate ?? []
      const accs = recent?.accessionNumber ?? []

      let pickedIdx = -1
      for (let i = 0; i < forms.length; i += 1) {
        if (forms[i] === '13F-HR' || forms[i] === '13F-HR/A') {
          pickedIdx = i
          break
        }
      }
      if (pickedIdx === -1) {
        warnings.push(`sec 13f ${inv.slug} (CIK ${cik10}): no 13F-HR found`)
        continue
      }

      const form = forms[pickedIdx]!
      const filingDate = dates[pickedIdx] ?? ''
      const reportDate = periods[pickedIdx] ?? ''
      const accession = accs[pickedIdx]!
      const accNoDash = accession.replace(/-/g, '')

      const idxJson = await fetchJsonRetry<{
        directory?: { item?: Array<{ name?: string }> }
      }>(PRIMARY_MARKET_ENDPOINTS.secArchiveIndex(cikNum, accNoDash), fetchOpts)
      await sleepMs(secDelayMs)

      const xmlFiles = (idxJson?.directory?.item ?? [])
        .map((it) => it.name ?? '')
        .filter((name) => name.toLowerCase().endsWith('.xml') && !name.toLowerCase().includes('primary_doc'))

      if (xmlFiles.length === 0) {
        warnings.push(`sec 13f ${inv.slug}: no infoTable XML in ${accession}`)
        continue
      }

      // Prefer file explicitly named infotable / information_table if multiple XMLs exist
      const chosenXml =
        xmlFiles.find((n) => /info.?table/i.test(n)) ?? xmlFiles[0]!
      const xmlUrl = PRIMARY_MARKET_ENDPOINTS.secArchiveFile(cikNum, accNoDash, chosenXml)
      const xmlText = await fetchTextRetry(xmlUrl, fetchOpts)
      await sleepMs(secDelayMs)

      const summary = parseSec13fXml(xmlText, {
        investor: inv.slug,
        investorName: inv.name,
        cik: cik10,
        form,
        accession,
        filingDate,
        reportDate,
        filingUrl: xmlUrl,
      })
      if (summary.holdings.length > 0) {
        filings.push(summary)
      }
    } catch (err) {
      warnings.push(`sec 13f ${inv.slug} (CIK ${cik10}): ${(err as Error).message}`)
    }
  }

  return { filings, warnings }
}

async function collectSecXbrlAll(
  secDelayMs: number,
  fetchOpts: FetchOpts,
): Promise<{ summaries: SecXbrlSummary[]; warnings: string[] }> {
  const summaries: SecXbrlSummary[] = []
  const warnings: string[] = []
  const targets = PRIMARY_MARKET_INVESTORS.filter((inv) => inv.hasXbrl && inv.secCik)

  for (const inv of targets) {
    const cik10 = inv.secCik!
    try {
      const facts = await fetchJsonRetry(PRIMARY_MARKET_ENDPOINTS.secCompanyFacts(cik10), fetchOpts)
      const parsed = parseSecXbrlCompanyFacts(facts, {
        investor: inv.slug,
        investorName: inv.name,
        cik: cik10,
      })
      if (Object.keys(parsed.metrics).length > 0) {
        summaries.push(parsed)
      }
    } catch (err) {
      warnings.push(`sec xbrl ${inv.slug} (CIK ${cik10}): ${(err as Error).message}`)
    }
    await sleepMs(secDelayMs)
  }

  return { summaries, warnings }
}

/**
 * Load existing N-PORT mutual-fund private unicorn fair-value marks from:
 *   1) Optional `--cockpit-json` (or `<dealsDir>/../snapshots/cockpit-sec-latest.json`)
 *   2) Existing `primary_sec_filings` in SQLite `store` or Stream HTTP `baseUrl`
 */
async function collectSecNport(options: {
  cockpitJsonPath?: string
  dealsDir?: string
  store?: CustomSchemaStore
  baseUrl?: string
  token?: string
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}): Promise<{ records: SecNportRecord[]; warnings: string[] }> {
  const byKey = new Map<string, SecNportRecord>()
  const warnings: string[] = []

  const addRecord = (rec: SecNportRecord): void => {
    if (!rec.companyNorm || !rec.reportDate) return
    const key = `${rec.companyNorm}:${rec.reportDate}`
    if (!byKey.has(key)) byKey.set(key, rec)
  }

  // 1) Read from cockpit-sec-latest.json if provided or discoverable next to dealsDir
  const candidateCockpitPaths: string[] = []
  if (options.cockpitJsonPath) candidateCockpitPaths.push(options.cockpitJsonPath)
  if (options.dealsDir) {
    candidateCockpitPaths.push(join(options.dealsDir, '..', 'snapshots', 'cockpit-sec-latest.json'))
  }
  for (const p of candidateCockpitPaths) {
    if (!existsSync(p)) continue
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
        nport_unicorns?: Array<Record<string, unknown>>
      }
      for (const row of parsed.nport_unicorns ?? []) {
        const rawName = String(row.issuer_norm ?? row.issuer_name ?? '').trim()
        const reportDate = String(row.report_date ?? '').trim()
        if (!rawName || !reportDate) continue
        const companyNorm = normalizeCompanyName(rawName)
        const totalUsdM = Number(row.total_value_usd_m)
        addRecord({
          recordId: `${companyNorm}:${reportDate}`,
          company: canonicalCompanyDisplay(rawName),
          companyNorm,
          reportDate,
          nFunds: Number(row.fund_count ?? 1) || 1,
          medianPricePerShare:
            row.median_price_usd !== null && row.median_price_usd !== undefined
              ? Number(row.median_price_usd)
              : null,
          minPricePerShare:
            row.min_price_usd !== null && row.min_price_usd !== undefined
              ? Number(row.min_price_usd)
              : null,
          maxPricePerShare:
            row.max_price_usd !== null && row.max_price_usd !== undefined
              ? Number(row.max_price_usd)
              : null,
          totalReportedUsd: Number.isFinite(totalUsdM) ? Math.round(totalUsdM * 1e6) : null,
          registrants: Array.isArray(row.sample_titles)
            ? row.sample_titles.map(String).join('; ').slice(0, 300)
            : '',
          sourceUrl: 'https://www.sec.gov/edgar/searchedgar/companysearch',
        })
      }
    } catch (err) {
      warnings.push(`n_port cockpit json (${p}): ${(err as Error).message}`)
    }
  }

  // 2) Read from existing `primary_sec_filings` in SQLite store
  const ingestLegacyRow = (raw: Record<string, unknown>): void => {
    const d = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>
    if (d.filingType !== 'n_port') return
    const rawName = String(d.company ?? d.issuerNorm ?? '').trim()
    const reportDate = String(d.reportDate ?? d.filingDate ?? '').trim()
    if (!rawName || !reportDate) return
    const companyNorm = normalizeCompanyName(rawName)
    const medPx = d.medianPricePerShare ?? d.pricePerShare
    const totalUsd = d.totalReportedUsd ?? d.valueUsd
    addRecord({
      recordId: `${companyNorm}:${reportDate}`,
      company: canonicalCompanyDisplay(rawName),
      companyNorm,
      reportDate,
      nFunds: Number(d.nFunds ?? 1) || 1,
      medianPricePerShare: medPx !== null && medPx !== undefined ? Number(medPx) : null,
      minPricePerShare: null,
      maxPricePerShare: null,
      totalReportedUsd: totalUsd !== null && totalUsd !== undefined ? Number(totalUsd) : null,
      registrants: String(d.registrants ?? '').slice(0, 300),
      sourceUrl:
        typeof d.sourceUrl === 'string' && d.sourceUrl.startsWith('http')
          ? d.sourceUrl
          : 'https://www.sec.gov/edgar/searchedgar/companysearch',
    })
  }

  if (options.store) {
    try {
      const existing = options.store.queryRecords('primary_sec_filings', { limit: 500 })
      for (const r of existing) {
        ingestLegacyRow(r as unknown as Record<string, unknown>)
      }
    } catch {
      // Schema may not exist in a fresh DB; ignore
    }
  } else if (options.baseUrl) {
    try {
      const fetchImpl = options.fetchImpl ?? globalThis.fetch
      const headers: Record<string, string> = { 'user-agent': PRIMARY_MARKET_USER_AGENT }
      if (options.token) headers.authorization = `Bearer ${options.token}`
      const res = await fetchImpl(
        `${options.baseUrl.replace(/\/+$/, '')}/api/v1/schemas/primary_sec_filings/records?limit=500`,
        { headers, signal: AbortSignal.timeout(options.timeoutMs ?? 12_000) },
      )
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          data?: Array<Record<string, unknown>>
        }
        for (const r of body.data ?? []) {
          ingestLegacyRow(r)
        }
      }
    } catch (err) {
      warnings.push(`n_port read from ${options.baseUrl}: ${(err as Error).message}`)
    }
  }

  return { records: [...byKey.values()], warnings }
}

// ── Live China Track 2 Collectors (HKEXnews L1 + Isolated CN RSS) ──────────────

async function collectChinaHkex(
  asOfDate: string,
  fetchOpts: FetchOpts,
): Promise<{ announcements: HkexAnnouncement[]; warnings: string[] }> {
  const announcements: HkexAnnouncement[] = []
  const warnings: string[] = []
  const fromDate = shiftDateDays(asOfDate, -90).replace(/-/g, '')
  const toDate = asOfDate.replace(/-/g, '')
  const targets = PRIMARY_MARKET_INVESTORS.filter((inv) => inv.region === 'china' && inv.hkexStockId)

  for (const inv of targets) {
    const url = PRIMARY_MARKET_ENDPOINTS.hkexTitleSearch(inv.hkexStockId!, fromDate, toDate)
    try {
      const json = await fetchJsonRetry(url, {
        ...fetchOpts,
        headers: {
          referer: 'https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=en',
        },
      })
      announcements.push(...parseHkexTitleSearchJson(json, inv))
    } catch (err) {
      warnings.push(`hkex ${inv.slug} (${inv.hkexStockCode}): ${(err as Error).message}`)
    }
  }

  return { announcements, warnings }
}

async function collectChinaRss(
  asOfDate: string,
  fetchOpts: FetchOpts,
  rmbPerUsd: number,
): Promise<{ events: ExtractedCnEvent[]; itemsScanned: number; warnings: string[] }> {
  const allItems: RssFeedItem[] = []
  const warnings: string[] = []

  await Promise.all(
    PRIMARY_MARKET_ENDPOINTS.chinaRss.map(async (feed) => {
      try {
        const xml = await fetchTextRetry(feed.url, fetchOpts)
        const parsed = parseRssOrAtomXml(xml, feed.name)
        allItems.push(...parsed)
      } catch (err) {
        warnings.push(`cn rss ${feed.id}: ${(err as Error).message}`)
      }
    }),
  )

  const events = extractChineseFundingEvents(allItems, asOfDate, rmbPerUsd)
  return { events, itemsScanned: allItems.length, warnings }
}

// ── Merging, Co-Investor Graph & Record Assembly ───────────────────────────────

const TIER_RANK: Record<SourceTier, number> = { L1: 1, L2: 2, L3: 3 }

function mergeSources(a: EvidenceSource[], b: EvidenceSource[]): EvidenceSource[] {
  const byUrl = new Map<string, EvidenceSource>()
  for (const s of [...a, ...b]) {
    if (!s.url) continue
    const prev = byUrl.get(s.url)
    if (!prev || TIER_RANK[s.tier] < TIER_RANK[prev.tier]) {
      byUrl.set(s.url, s)
    }
  }
  return [...byUrl.values()].sort((x, y) => x.url.localeCompare(y.url))
}

function mergeHoldingsAndComputeCoInvestors(
  seeds: PortfolioHoldingSeed[],
): PmPortfolioHoldingRecord[] {
  const byKey = new Map<string, PortfolioHoldingSeed>()

  for (const seed of seeds) {
    if (!seed.investor || !seed.companyNorm) continue
    const key = `${seed.investor}:${seed.companyNorm}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, {
        ...seed,
        sectorTags: [...new Set(seed.sectorTags)].sort(),
        sources: mergeSources([], seed.sources),
      })
    } else {
      // Prefer richer fields & higher confidence tier
      const bestTier =
        TIER_RANK[seed.sourceTier] < TIER_RANK[existing.sourceTier]
          ? seed.sourceTier
          : existing.sourceTier
      existing.sourceTier = bestTier
      if (!existing.website && seed.website) existing.website = seed.website
      if (seed.businessSummary.length > existing.businessSummary.length) {
        existing.businessSummary = seed.businessSummary
      }
      if (existing.status === 'active' && seed.status !== 'active') {
        existing.status = seed.status
      }
      existing.sectorTags = [...new Set([...existing.sectorTags, ...seed.sectorTags])].sort()
      existing.sources = mergeSources(existing.sources, seed.sources)
      if (seed.firstSeenAt && (!existing.firstSeenAt || seed.firstSeenAt < existing.firstSeenAt)) {
        existing.firstSeenAt = seed.firstSeenAt
      }
      if (seed.lastSeenAt && (!existing.lastSeenAt || seed.lastSeenAt > existing.lastSeenAt)) {
        existing.lastSeenAt = seed.lastSeenAt
      }
    }
  }

  // Group investors by companyNorm to compute coInvestors[] deterministically
  const investorsByCompany = new Map<string, Set<string>>()
  for (const h of byKey.values()) {
    const set = investorsByCompany.get(h.companyNorm) ?? new Set<string>()
    set.add(h.investor)
    investorsByCompany.set(h.companyNorm, set)
  }

  const records: PmPortfolioHoldingRecord[] = []
  for (const [recordKey, h] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const allHolders = investorsByCompany.get(h.companyNorm) ?? new Set<string>()
    const coInvestors = [...allHolders].filter((inv) => inv !== h.investor).sort()
    records.push({
      recordKey,
      investor: h.investor,
      investorName: h.investorName,
      region: h.region,
      vehicle: h.vehicle,
      company: h.company,
      companyNorm: h.companyNorm,
      website: h.website,
      businessSummary: h.businessSummary,
      sectorTags: h.sectorTags,
      status: h.status,
      sourceTier: h.sourceTier,
      sources: h.sources,
      firstSeenAt: h.firstSeenAt,
      lastSeenAt: h.lastSeenAt,
      coInvestors,
    })
  }

  return records
}

function mergeCnEventsIntoRoundsAndHoldings(
  events: ExtractedCnEvent[],
  holdings: PortfolioHoldingSeed[],
  roundsMap: Map<string, FundingRoundSeed>,
  metricsMap: Map<string, CompanyMetricSeed>,
): void {
  for (const ev of events) {
    const src: EvidenceSource = {
      url: ev.sourceUrl,
      title: ev.sourceTitle,
      tier: ev.sourceTier,
      publishedAt: ev.publishedAt,
    }

    for (const inv of ev.investors) {
      holdings.push({
        investor: inv.spec.slug,
        investorName: inv.spec.name,
        region: inv.spec.region,
        vehicle: inv.spec.vehicles[0]!,
        company: ev.company,
        companyNorm: ev.companyNorm,
        website: null,
        businessSummary: ev.quoteSummary,
        sectorTags: ev.sectorTags,
        status: 'active',
        sourceTier: ev.sourceTier,
        sources: [src],
        firstSeenAt: ev.publishedAt,
        lastSeenAt: ev.publishedAt,
      })
    }

    const roundKey = `${ev.companyNorm}:${ev.roundDate}:${ev.roundStageNorm}`
    const participants: FundingParticipant[] = ev.investors.map(({ spec, role }) => {
      const checkInfo = buildCheckSizeDisclosure({
        role,
        roundTotalUsdM: ev.roundTotalUsdM,
      })
      return {
        investor: spec.slug,
        investorName: spec.name,
        vehicle: spec.vehicles[0]!,
        role,
        checkSizeUsdM: checkInfo.checkSizeUsdM,
        checkSizeDisclosure: checkInfo.checkSizeDisclosure,
        checkSizeLabel: checkInfo.checkSizeLabel,
        entryValuationUsdM: ev.postMoneyValUsdM,
        confidence: ev.sourceTier,
        sources: [src],
      }
    })

    const existing = roundsMap.get(roundKey)
    if (!existing) {
      const hasVal = ev.postMoneyValUsdM !== null && ev.postMoneyValUsdM > 0
      roundsMap.set(roundKey, {
        recordKey: roundKey,
        company: ev.company,
        companyNorm: ev.companyNorm,
        region: 'china',
        roundDate: ev.roundDate,
        roundStage: ev.roundStage,
        roundStageNorm: ev.roundStageNorm,
        roundTotalUsdM: ev.roundTotalUsdM,
        roundTotalOriginal: ev.roundTotalOriginal,
        postMoneyValUsdM: ev.postMoneyValUsdM,
        preMoneyValUsdM: null,
        valuationTier: hasVal ? ev.sourceTier : 'undisclosed',
        valuationNote: hasVal
          ? `投后估值 ${formatUsdMillions(ev.postMoneyValUsdM!)}`
          : UNDISCLOSED_ZH,
        businessSummary: ev.quoteSummary,
        sectorTags: [...new Set(ev.sectorTags)],
        status: 'active',
        participants,
      })
    } else {
      for (const p of participants) {
        if (!existing.participants.some((ep) => ep.investor === p.investor)) {
          existing.participants.push(p)
        }
      }
      if (existing.roundTotalUsdM === null && ev.roundTotalUsdM !== null) {
        existing.roundTotalUsdM = ev.roundTotalUsdM
        existing.roundTotalOriginal = ev.roundTotalOriginal
      }
      if (existing.postMoneyValUsdM === null && ev.postMoneyValUsdM !== null) {
        existing.postMoneyValUsdM = ev.postMoneyValUsdM
        existing.valuationTier = ev.sourceTier
        existing.valuationNote = `投后估值 ${formatUsdMillions(ev.postMoneyValUsdM)}`
      }
    }

    if (ev.postMoneyValUsdM !== null && ev.postMoneyValUsdM > 0) {
      const mKey = `${ev.companyNorm}:valuation:${ev.roundDate}`
      if (!metricsMap.has(mKey)) {
        const useB = ev.postMoneyValUsdM >= 1000
        metricsMap.set(mKey, {
          recordKey: mKey,
          company: ev.company,
          companyNorm: ev.companyNorm,
          metricType: 'valuation',
          value: useB ? roundNum(ev.postMoneyValUsdM / 1000, 3) : roundNum(ev.postMoneyValUsdM, 2),
          unit: useB ? 'USD_B' : 'USD_M',
          displayValue: formatUsdMillions(ev.postMoneyValUsdM),
          asOfPeriod: ev.roundDate,
          sourceUrl: ev.sourceUrl,
          sourceTier: ev.sourceTier,
          quoteSummary: ev.quoteSummary,
        })
      }
    }
  }
}

function buildSecFilingRecords(params: {
  formD: SecFormDRecord[]
  nPort: SecNportRecord[]
  f13: Sec13fFilingSummary[]
  xbrl: SecXbrlSummary[]
}): { secRecords: PmSecFilingRecord[]; nportMetrics: CompanyMetricSeed[] } {
  const secRecords: PmSecFilingRecord[] = []
  const nportMetrics: CompanyMetricSeed[] = []

  // 1) Form D
  for (const d of params.formD) {
    const primaryAmtUsd = d.amountSoldUsd ?? d.offeringAmountUsd
    const valueUsdM = primaryAmtUsd !== null ? roundNum(primaryAmtUsd / 1e6, 2) : null
    const amtLabel =
      valueUsdM !== null
        ? formatUsdMillions(valueUsdM)
        : d.offeringIndefinite
          ? '不设上限 (Indefinite)'
          : UNDISCLOSED_ZH
    secRecords.push({
      recordKey: `form_d:${d.accession}`,
      filingType: 'form_d',
      recordId: d.accession,
      investor: d.isPooledFund ? 'sec_form_d_fund' : null,
      investorName: d.isPooledFund ? 'SEC Form D Fund' : 'SEC Form D Private Placement',
      company: d.issuerName,
      companyNorm: d.companyNorm,
      filingDate: d.filingDate,
      reportDate: d.filingDate,
      valueUsdM,
      shares: null,
      industryGroup: d.industryGroup,
      offeringAmountUsd: d.offeringAmountUsd,
      amountSoldUsd: d.amountSoldUsd,
      offeringIndefinite: d.offeringIndefinite,
      nInvestors: d.nInvestors,
      isEquity: d.isEquity,
      isDebt: d.isDebt,
      isPooledFund: d.isPooledFund,
      filingUrl: d.filingUrl,
      plainSummaryZh: `SEC Form D（${d.filingDate}）披露 ${d.issuerName}（${d.industryGroup}）私募融资 ${amtLabel}。`,
    })
  }

  // 2) N-PORT
  for (const n of params.nPort) {
    const valueUsdM = n.totalReportedUsd !== null ? roundNum(n.totalReportedUsd / 1e6, 2) : null
    secRecords.push({
      recordKey: `n_port:${n.recordId}`,
      filingType: 'n_port',
      recordId: n.recordId,
      investor: `sec_nport_${n.nFunds}_funds`,
      investorName: `SEC N-PORT (${n.nFunds} funds)`,
      company: n.company,
      companyNorm: n.companyNorm,
      filingDate: n.reportDate,
      reportDate: n.reportDate,
      valueUsdM,
      shares: null,
      nFunds: n.nFunds,
      medianPricePerShare: n.medianPricePerShare,
      minPricePerShare: n.minPricePerShare,
      maxPricePerShare: n.maxPricePerShare,
      registrants: n.registrants,
      filingUrl: n.sourceUrl,
      plainSummaryZh: `SEC N-PORT（${n.reportDate}）${n.nFunds} 家公募基金持有 ${n.company} 私有股权 ${valueUsdM !== null ? formatUsdMillions(valueUsdM) : UNDISCLOSED_ZH}${n.medianPricePerShare !== null ? `，中位每股公允价 $${n.medianPricePerShare}` : ''}。`,
    })

    if (n.medianPricePerShare !== null && n.medianPricePerShare > 0) {
      nportMetrics.push({
        recordKey: `${n.companyNorm}:valuation:nport-${n.reportDate}`,
        company: n.company,
        companyNorm: n.companyNorm,
        metricType: 'valuation',
        value: roundNum(n.medianPricePerShare, 4),
        unit: 'USD_per_share',
        displayValue: `$${roundNum(n.medianPricePerShare, 2)}/sh (N-PORT ${n.nFunds} funds)`,
        asOfPeriod: `nport-${n.reportDate}`,
        sourceUrl: n.sourceUrl,
        sourceTier: 'L1',
        quoteSummary: `SEC N-PORT (${n.reportDate}): ${n.nFunds} mutual funds median fair value $${roundNum(n.medianPricePerShare, 2)}/share, aggregate ${valueUsdM !== null ? formatUsdMillions(valueUsdM) : UNDISCLOSED_ZH}`,
      })
    }
  }

  // 3) 13F-HR holdings
  for (const f of params.f13) {
    for (const h of f.holdings) {
      const idSlug = `${f.investor}:${f.reportDate}:${h.cusip || h.companyNorm}${h.putCall ? `:${h.putCall.toLowerCase()}` : ''}`
      secRecords.push({
        recordKey: `form_13f:${idSlug}`,
        filingType: 'form_13f',
        recordId: idSlug,
        investor: f.investor,
        investorName: f.investorName,
        cik: f.cik,
        accession: f.accession,
        form: f.form,
        company: h.issuer,
        companyNorm: h.companyNorm,
        cusip: h.cusip,
        titleOfClass: h.titleOfClass,
        putCall: h.putCall,
        filingDate: f.filingDate,
        reportDate: f.reportDate,
        valueUsdM: h.valueUsdM,
        shares: h.shares,
        filingUrl: f.filingUrl,
        plainSummaryZh: `${f.investorName} ${f.form}（期末 ${f.reportDate}）持有 ${h.issuer} ${h.shares.toLocaleString()} 股，市值 ${formatUsdMillions(h.valueUsdM)}。`,
      })
    }
  }

  // 4) XBRL non-marketable / strategic equity carrying values
  for (const x of params.xbrl) {
    for (const [metricKey, series] of Object.entries(x.metrics)) {
      for (const pt of series) {
        const recordId = `${x.investor}:${metricKey}:${pt.end}`
        const qoqStr =
          pt.qoqDeltaUsdM !== null
            ? `（QoQ ${pt.qoqDeltaUsdM >= 0 ? '+' : ''}${formatUsdMillions(Math.abs(pt.qoqDeltaUsdM))}${pt.qoqDeltaPct !== null ? ` / ${pt.qoqDeltaPct >= 0 ? '+' : ''}${pt.qoqDeltaPct}%` : ''}）`
            : ''
        secRecords.push({
          recordKey: `xbrl_equity:${recordId}`,
          filingType: 'xbrl_equity',
          recordId,
          investor: x.investor,
          investorName: x.investorName,
          cik: x.cik,
          metricKey,
          form: pt.form,
          company: x.investorName,
          companyNorm: x.investor,
          filingDate: pt.filed,
          reportDate: pt.end,
          valueUsdM: pt.valUsdM,
          valUsdB: pt.valUsdB,
          qoqDeltaUsdM: pt.qoqDeltaUsdM,
          qoqDeltaPct: pt.qoqDeltaPct,
          yoyDeltaUsdM: pt.yoyDeltaUsdM,
          yoyDeltaPct: pt.yoyDeltaPct,
          shares: null,
          filingUrl: PRIMARY_MARKET_ENDPOINTS.secCompanyFacts(x.cik),
          plainSummaryZh: `${x.investorName} SEC XBRL（${pt.form} 期末 ${pt.end}）${metricKey} 账面价值 $${pt.valUsdB}B${qoqStr}。`,
        })
      }
    }
  }

  secRecords.sort((a, b) => a.recordKey.localeCompare(b.recordKey))
  return { secRecords, nportMetrics }
}

function buildCoInvestmentGraph(holdings: PmPortfolioHoldingRecord[]): CoInvestmentGraph {
  const byCompany = new Map<
    string,
    {
      company: string
      companyNorm: string
      investors: Map<string, { slug: string; name: string; region: InvestorRegion }>
      sectorTags: Set<string>
    }
  >()

  for (const h of holdings) {
    let bucket = byCompany.get(h.companyNorm)
    if (!bucket) {
      bucket = {
        company: h.company,
        companyNorm: h.companyNorm,
        investors: new Map(),
        sectorTags: new Set(),
      }
      byCompany.set(h.companyNorm, bucket)
    }
    if (!bucket.investors.has(h.investor)) {
      bucket.investors.set(h.investor, {
        slug: h.investor,
        name: h.investorName,
        region: h.region,
      })
    }
    for (const t of h.sectorTags) bucket.sectorTags.add(t)
  }

  const topShared = [...byCompany.values()]
    .filter((b) => b.investors.size >= 2)
    .map((b) => {
      const invList = [...b.investors.values()].sort((x, y) => x.slug.localeCompare(y.slug))
      const overseasCount = invList.filter((i) => i.region === 'overseas').length
      const chinaCount = invList.filter((i) => i.region === 'china').length
      return {
        company: b.company,
        companyNorm: b.companyNorm,
        investorCount: invList.length,
        overseasCount,
        chinaCount,
        investors: invList,
        sectorTags: [...b.sectorTags].sort().slice(0, 4),
      }
    })
    .sort(
      (a, b) =>
        b.investorCount - a.investorCount ||
        b.chinaCount - a.chinaCount ||
        a.company.localeCompare(b.company),
    )

  // Build investor-to-investor co-investment edges
  const edgeMap = new Map<string, { source: string; target: string; companies: string[] }>()
  const investorDegree = new Map<string, number>()

  for (const item of topShared) {
    const slugs = item.investors.map((i) => i.slug)
    for (let i = 0; i < slugs.length; i += 1) {
      for (let j = i + 1; j < slugs.length; j += 1) {
        const a = slugs[i]!
        const b = slugs[j]!
        const key = `${a}__${b}`
        const e = edgeMap.get(key) ?? { source: a, target: b, companies: [] }
        e.companies.push(item.company)
        edgeMap.set(key, e)
        investorDegree.set(a, (investorDegree.get(a) ?? 0) + 1)
        investorDegree.set(b, (investorDegree.get(b) ?? 0) + 1)
      }
    }
  }

  const edges = [...edgeMap.values()]
    .map((e) => ({
      source: e.source,
      target: e.target,
      sharedCount: e.companies.length,
      companies: e.companies.slice(0, 20),
    }))
    .sort((a, b) => b.sharedCount - a.sharedCount || a.source.localeCompare(b.source))

  const nodes: CoInvestmentGraph['nodes'] = []
  for (const inv of PRIMARY_MARKET_INVESTORS) {
    nodes.push({
      id: inv.slug,
      label: inv.shortName,
      type: 'investor',
      region: inv.region,
      category: inv.category,
      degree: investorDegree.get(inv.slug) ?? 0,
    })
  }
  for (const comp of topShared.slice(0, 40)) {
    nodes.push({
      id: `co:${comp.companyNorm}`,
      label: comp.company,
      type: 'company',
      degree: comp.investorCount,
    })
  }

  return {
    nodes,
    edges,
    top_shared_companies: topShared.slice(0, 80),
  }
}

// ── Backflow Summary Builder (100% Backwards-Compatible + 4D Extensions) ───────

function buildBackflowSummary(params: {
  generatedAt: string
  rawDealsByInvestor: Record<string, CuratedDealRaw[]>
  holdings: PmPortfolioHoldingRecord[]
  rounds: PmFundingRoundRecord[]
  metrics: PmCompanyMetricRecord[]
  f13: Sec13fFilingSummary[]
  xbrl: SecXbrlSummary[]
  formD: SecFormDRecord[]
  nPort: SecNportRecord[]
  hkex: HkexAnnouncement[]
  a16zRawRecords: Array<Record<string, unknown>>
  nventuresRawRecords: Array<Record<string, unknown>>
  existingDiffLatest?: Record<string, unknown>
}): PrimaryMarketBackflowSummary {
  const {
    generatedAt,
    rawDealsByInvestor,
    holdings,
    rounds,
    metrics,
    f13,
    xbrl,
    formD,
    nPort,
    hkex,
    a16zRawRecords,
    nventuresRawRecords,
    existingDiffLatest,
  } = params

  const f13ByInv = new Map(f13.map((f) => [f.investor, f]))
  const xbrlByInv = new Map(xbrl.map((x) => [x.investor, x]))
  const holdingsByInv = new Map<string, PmPortfolioHoldingRecord[]>()
  for (const h of holdings) {
    const arr = holdingsByInv.get(h.investor) ?? []
    arr.push(h)
    holdingsByInv.set(h.investor, arr)
  }

  const globalSectorCounts = new Map<string, number>()
  const secBooks: Array<Record<string, unknown>> = []
  const investorsSummary: Record<string, Record<string, unknown>> = {}

  for (const spec of PRIMARY_MARKET_INVESTORS) {
    const slug = spec.slug
    const deals = (rawDealsByInvestor[slug] ?? []).sort((a, b) =>
      String(b.round_date ?? '').localeCompare(String(a.round_date ?? '')),
    )
    const invHoldings = holdingsByInv.get(slug) ?? []
    // Include all 14 overseas investors plus any China investors that have deals/holdings/HKEX
    if (
      spec.region === 'china' &&
      deals.length === 0 &&
      invHoldings.length === 0 &&
      !hkex.some((a) => a.investor === slug)
    ) {
      // Still include in domestic_cvc_summary, and also register lightweight entry in investors
    }

    const byYear: Record<string, number> = {}
    const bySector = new Map<string, number>()
    const byConf: Record<string, number> = {}
    for (const d of deals) {
      const y = String(d.round_date ?? '').slice(0, 4)
      if (y) byYear[y] = (byYear[y] ?? 0) + 1
      const c = String(d.confidence ?? 'L2')
      byConf[c] = (byConf[c] ?? 0) + 1
      for (const t of d.sector_tags ?? []) {
        bySector.set(t, (bySector.get(t) ?? 0) + 1)
        globalSectorCounts.set(t, (globalSectorCounts.get(t) ?? 0) + 1)
      }
    }

    const f13Summary = f13ByInv.get(slug)
    const xbrlSummary = xbrlByInv.get(slug)

    const sec13fLatestCompat = f13Summary
      ? {
          form: f13Summary.form,
          filed: f13Summary.filingDate,
          period: f13Summary.reportDate,
          accession: f13Summary.accession,
          total_value_usd: f13Summary.totalValueUsd,
          holdings: f13Summary.holdings.map((h) => ({
            issuer: h.issuer,
            cusip: h.cusip,
            value_usd: h.valueUsd,
            shares: h.shares,
          })),
        }
      : null

    let secXbrlSummaryCompat: Record<string, unknown> | null = null
    if (xbrlSummary) {
      secXbrlSummaryCompat = {}
      for (const [k, pts] of Object.entries(xbrlSummary.metrics)) {
        const last = pts[pts.length - 1]
        if (!last) continue
        secXbrlSummaryCompat[k] = {
          end: last.end,
          filed: last.filed,
          form: last.form,
          val_usd: last.valUsd,
          val_usd_b: last.valUsdB,
          qoq_delta_usd_m: last.qoqDeltaUsdM,
          qoq_delta_pct: last.qoqDeltaPct,
          yoy_delta_usd_m: last.yoyDeltaUsdM,
          yoy_delta_pct: last.yoyDeltaPct,
          history: pts.slice(-6).map((p) => ({
            end: p.end,
            filed: p.filed,
            form: p.form,
            val_usd: p.valUsd,
          })),
        }
      }
    }

    if (
      (secXbrlSummaryCompat || sec13fLatestCompat) &&
      (spec.category === 'big_tech_cvc' ||
        slug === 'coatue' ||
        slug === 'tiger_global' ||
        slug === 'thrive')
    ) {
      const nm = secXbrlSummaryCompat?.non_marketable as
        | { val_usd_b?: number; end?: string }
        | undefined
      const eqm = secXbrlSummaryCompat?.equity_method as { val_usd_b?: number } | undefined
      secBooks.push({
        slug,
        name: spec.shortName,
        group: spec.category,
        non_marketable_b: nm?.val_usd_b ?? null,
        non_marketable_end: nm?.end ?? null,
        equity_method_b: eqm?.val_usd_b ?? null,
        f13_total_b: f13Summary ? roundNum(f13Summary.totalValueUsd / 1e9, 2) : null,
        f13_positions: f13Summary ? f13Summary.totalPositions : 0,
        f13_period: f13Summary?.reportDate ?? null,
      })
    }

    const officialPortCnt = invHoldings.filter((h) => h.sourceTier === 'L1').length
    const bySectorSorted = [...bySector.entries()].sort((a, b) => b[1] - a[1])

    // Compute a16z yearly official breakdown if raw a16z records were loaded
    const a16zYearly: Record<string, { count: number; verticals: Array<[string, number]> }> = {}
    if (slug === 'a16z' && a16zRawRecords.length > 0) {
      for (const yr of ['2024', '2025', '2026']) {
        const sub = a16zRawRecords.filter((c) => {
          const dt = String(c.initial_a16z_date_funded ?? c.investment_date ?? '')
          return dt.startsWith(yr)
        })
        const vc = new Map<string, number>()
        for (const c of sub) {
          const vRaw = c.verticals
          const parts = Array.isArray(vRaw)
            ? vRaw.map(String)
            : typeof vRaw === 'string'
              ? vRaw.split(/[;,]/)
              : []
          for (const p of parts) {
            const clean = p.trim()
            if (clean) vc.set(clean, (vc.get(clean) ?? 0) + 1)
          }
        }
        a16zYearly[yr] = {
          count: sub.length,
          verticals: [...vc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
        }
      }
    }

    investorsSummary[slug] = {
      name: spec.name,
      short: spec.shortName,
      group: spec.category,
      region: spec.region,
      curated_deals_count: deals.length,
      official_portfolio_count: officialPortCnt,
      total_holdings_count: invHoldings.length,
      snapshot_fetched_at: generatedAt,
      curated_by_year: Object.fromEntries(Object.entries(byYear).sort()),
      curated_by_sector: bySectorSorted,
      curated_by_confidence: byConf,
      official_breakdown: bySectorSorted,
      a16z_yearly_official: a16zYearly,
      sec_13f_latest: sec13fLatestCompat,
      sec_xbrl_summary: secXbrlSummaryCompat,
      deals,
    }
  }

  // Cross-investor consensus (backwards-compatible shape)
  const consensusBuckets = new Map<
    string,
    {
      company: string
      investors: Map<
        string,
        {
          slug: string
          short: string
          group: string
          region: InvestorRegion
          round_date: string
          role: string
          round_stage: string
        }
      >
      sectors: Map<string, number>
      latestDate: string
      status: string
    }
  >()

  for (const [slug, deals] of Object.entries(rawDealsByInvestor)) {
    const spec = INVESTOR_BY_SLUG.get(slug)
    for (const d of deals) {
      const cNorm = normalizeCompanyName(d.company)
      if (!cNorm) continue
      const cName = canonicalCompanyDisplay(d.company)
      let b = consensusBuckets.get(cNorm)
      if (!b) {
        b = {
          company: cName,
          investors: new Map(),
          sectors: new Map(),
          latestDate: '',
          status: d.status ?? 'active',
        }
        consensusBuckets.set(cNorm, b)
      }
      if (!b.investors.has(slug)) {
        b.investors.set(slug, {
          slug,
          short: spec?.shortName ?? slug,
          group: spec?.category ?? 'other',
          region: spec?.region ?? 'overseas',
          round_date: d.round_date ?? '',
          role: d.role ?? '',
          round_stage: d.round_stage ?? '',
        })
      }
      for (const t of d.sector_tags ?? []) {
        b.sectors.set(t, (b.sectors.get(t) ?? 0) + 1)
      }
      if ((d.round_date ?? '') > b.latestDate) {
        b.latestDate = d.round_date ?? ''
        b.status = d.status ?? b.status
      }
    }
  }

  const crossInvestorConsensus = [...consensusBuckets.values()]
    .filter((b) => b.investors.size >= 2)
    .map((b) => {
      const invs = [...b.investors.values()]
      return {
        company: b.company,
        investor_count: invs.length,
        big_tech_count: invs.filter((x) => x.group === 'big_tech_cvc').length,
        vc_count: invs.filter((x) => x.group === 'top_vc').length,
        investors: invs,
        sector_tags: [...b.sectors.entries()]
          .sort((x, y) => y[1] - x[1])
          .slice(0, 3)
          .map(([k]) => k),
        latest_date: b.latestDate,
        status: b.status,
      }
    })
    .sort(
      (a, b) =>
        b.investor_count - a.investor_count ||
        b.big_tech_count - a.big_tech_count ||
        b.latest_date.localeCompare(a.latest_date),
    )

  // Official overlap NVIDIA x a16z (backwards-compatible)
  const officialOverlapNvA16z: Array<Record<string, unknown>> = []
  if (nventuresRawRecords.length > 0 && a16zRawRecords.length > 0) {
    const a16zByNorm = new Map<string, Record<string, unknown>>()
    for (const c of a16zRawRecords) {
      const norm = normalizeCompanyName(String(c.name ?? c.post_title ?? ''))
      if (norm) a16zByNorm.set(norm, c)
    }
    for (const nv of nventuresRawRecords) {
      const nm = String(nv.companyName ?? nv.name ?? '')
      const hit = a16zByNorm.get(normalizeCompanyName(nm))
      if (hit) {
        officialOverlapNvA16z.push({
          company: nm,
          nv_industry: String(nv.industry ?? ''),
          a16z_name: String(hit.name ?? ''),
          a16z_funded: String(hit.initial_a16z_date_funded ?? '').slice(0, 10),
          a16z_verticals: String(hit.verticals ?? ''),
          url: String(nv.websiteUrl ?? ''),
        })
      }
    }
    officialOverlapNvA16z.sort((a, b) =>
      String(b.a16z_funded ?? '').localeCompare(String(a.a16z_funded ?? '')),
    )
  }

  // Co-investment graph across ALL 24 investors (overseas + China)
  const coInvestmentGraph = buildCoInvestmentGraph(holdings)

  // Company metrics summary grouped by companyNorm with explicit "未公开披露" for missing fields
  const companyMetricsSummary: PrimaryMarketBackflowSummary['company_metrics_summary'] = {}
  const metricsByCompany = new Map<string, PmCompanyMetricRecord[]>()
  for (const m of metrics) {
    const arr = metricsByCompany.get(m.companyNorm) ?? []
    arr.push(m)
    metricsByCompany.set(m.companyNorm, arr)
  }
  for (const [cNorm, list] of [...metricsByCompany.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const sorted = [...list].sort((a, b) => b.asOfPeriod.localeCompare(a.asOfPeriod))
    const latestOf = (type: MetricType, excludeNport = false): string => {
      const hit = sorted.find(
        (m) =>
          m.metricType === type &&
          (!excludeNport || !m.asOfPeriod.startsWith('nport-')),
      )
      return hit ? hit.displayValue : UNDISCLOSED_ZH
    }
    const latestNport = sorted.find((m) => m.asOfPeriod.startsWith('nport-'))
    companyMetricsSummary[cNorm] = {
      company: sorted[0]!.company,
      companyNorm: cNorm,
      valuation: latestOf('valuation', true),
      revenue: latestOf('revenue'),
      arr: latestOf('arr'),
      shipments: latestOf('shipments'),
      compute_scale: latestOf('compute_scale'),
      nport_median_price_per_share: latestNport ? latestNport.displayValue : UNDISCLOSED_ZH,
      metrics: sorted,
    }
  }

  // Funding rounds summary
  const roundsSortedByDate = [...rounds].sort(
    (a, b) =>
      b.roundDate.localeCompare(a.roundDate) ||
      (b.roundTotalUsdM ?? 0) - (a.roundTotalUsdM ?? 0),
  )
  const roundsSortedBySize = [...rounds]
    .filter((r) => (r.roundTotalUsdM ?? 0) > 0)
    .sort((a, b) => (b.roundTotalUsdM ?? 0) - (a.roundTotalUsdM ?? 0))

  // China CVC summary
  const chinaHoldings = holdings.filter((h) => h.region === 'china')
  const chinaRounds = roundsSortedByDate.filter((r) => r.region === 'china')
  const chinaActiveInvestors = new Set(chinaHoldings.map((h) => h.investor))
  const chinaCoInvestments = coInvestmentGraph.top_shared_companies.filter((c) => c.chinaCount > 0)

  const formDDates = formD.map((d) => d.filingDate).filter(Boolean).sort()

  return {
    generated_at: generatedAt,
    investor_count: Object.keys(investorsSummary).length,
    total_curated_deals: Object.values(rawDealsByInvestor).reduce((s, arr) => s + arr.length, 0),
    total_official_portfolios: Object.values(investorsSummary).reduce(
      (s, v) => s + Number(v.official_portfolio_count ?? 0),
      0,
    ),
    global_sector_counts: [...globalSectorCounts.entries()].sort((a, b) => b[1] - a[1]),
    sec_books: secBooks,
    investors: investorsSummary,
    cross_investor_consensus: crossInvestorConsensus,
    official_overlap_nvidia_a16z: officialOverlapNvA16z,
    diff_latest: existingDiffLatest ?? { generated_at: generatedAt, investors: {} },

    co_investment_graph: coInvestmentGraph,
    funding_rounds_summary: {
      total_rounds: rounds.length,
      disclosed_valuation_rounds: rounds.filter((r) => r.valuationTier !== 'undisclosed').length,
      latest_rounds: roundsSortedByDate.slice(0, 50),
      top_rounds_by_size: roundsSortedBySize.slice(0, 30),
    },
    company_metrics_summary: companyMetricsSummary,
    sec_13f_xbrl_summary: {
      filers_13f: f13,
      xbrl_equity: xbrl,
      form_d_recent_count: formD.length,
      form_d_latest_date: formDDates.length > 0 ? formDDates[formDDates.length - 1]! : null,
      n_port_count: nPort.length,
    },
    domestic_cvc_summary: {
      tracked_investors: CHINA_INVESTOR_SLUGS.length,
      active_investors_with_holdings: chinaActiveInvestors.size,
      holdings_count: chinaHoldings.length,
      funding_rounds_count: chinaRounds.length,
      hkex_announcements_count: hkex.length,
      recent_deals: chinaRounds.slice(0, 30),
      hkex_announcements: hkex.slice(0, 40),
      co_investments: chinaCoInvestments.slice(0, 30),
    },
  }
}

// ── Idempotent SQLite & HTTP Sync ──────────────────────────────────────────────

export function syncPrimaryMarketToStore(
  store: CustomSchemaStore,
  records: PrimaryMarketRecordsBundle,
  options: { observedAt: string; sourceId?: string; location?: string },
): PrimaryMarketSyncResult {
  const sourceId = options.sourceId ?? PRIMARY_MARKET_SOURCE_ID
  const result: PrimaryMarketSyncResult = {
    ok: true,
    target: 'sqlite',
    location: options.location ?? 'sqlite',
    schemas: {},
    ingested: {},
    errors: [],
  }

  for (const spec of PRIMARY_MARKET_SCHEMAS) {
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
    { schemaId: 'pm_portfolio_holdings', rows: records.portfolioHoldings },
    { schemaId: 'pm_sec_filings', rows: records.secFilings },
    { schemaId: 'pm_funding_rounds', rows: records.fundingRounds },
    { schemaId: 'pm_company_metrics', rows: records.companyMetrics },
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

export async function syncPrimaryMarketToHttp(
  records: PrimaryMarketRecordsBundle,
  options: {
    baseUrl: string
    token?: string
    observedAt: string
    sourceId?: string
    batchSize?: number
    timeoutMs?: number
    fetchImpl?: typeof globalThis.fetch
  },
): Promise<PrimaryMarketSyncResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const sourceId = options.sourceId ?? PRIMARY_MARKET_SOURCE_ID
  const batchSize = Math.max(1, options.batchSize ?? 200)
  const timeoutMs = options.timeoutMs ?? 25_000

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': PRIMARY_MARKET_USER_AGENT,
  }
  if (options.token) headers.authorization = `Bearer ${options.token}`

  const result: PrimaryMarketSyncResult = {
    ok: true,
    target: 'http',
    location: baseUrl,
    schemas: {},
    ingested: {},
    errors: [],
  }

  for (const spec of PRIMARY_MARKET_SCHEMAS) {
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
    { schemaId: 'pm_portfolio_holdings', rows: records.portfolioHoldings },
    { schemaId: 'pm_sec_filings', rows: records.secFilings },
    { schemaId: 'pm_funding_rounds', rows: records.fundingRounds },
    { schemaId: 'pm_company_metrics', rows: records.companyMetrics },
  ]

  for (const batch of batches) {
    const stats: PrimaryMarketSchemaWriteStats = {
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
          result.errors.push(
            `write ${batch.schemaId} [${offset}..${offset + chunk.length}]: ${msg}`,
          )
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

function writeJsonAtomic(outPath: string, data: unknown): void {
  const dir = dirname(outPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.pm-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, outPath)
}

export function buildPrimaryMarketSnapshot(
  result: PrimaryMarketCollectionResult,
): PrimaryMarketSnapshot {
  const { records: _r, backflowSummary: _b, ...snapshot } = result
  return snapshot
}

// ── Top-Level Orchestrator ─────────────────────────────────────────────────────

export interface CollectPrimaryMarketOptions {
  now?: Date | string
  asOfDate?: string
  snapshotsDir?: string
  dealsDir?: string
  cnDealsFile?: string
  cockpitJsonPath?: string
  outPrimaryMarketDir?: string
  outSnapshotPath?: string
  baseUrl?: string
  token?: string
  store?: CustomSchemaStore
  storeLocation?: string
  fetchImpl?: typeof globalThis.fetch
  streamFetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  maxRetries?: number
  retryDelayMs?: number
  secDelayMs?: number
  formDDays?: number
  rmbPerUsd?: number
  skipSec?: boolean
  skipCn?: boolean
  skipOverseasLive?: boolean
  dryRun?: boolean
  sourceId?: string
}

export async function collectPrimaryMarket(
  options: CollectPrimaryMarketOptions = {},
): Promise<PrimaryMarketCollectionResult> {
  const nowDate =
    options.now instanceof Date
      ? options.now
      : typeof options.now === 'string'
        ? new Date(options.now)
        : new Date()
  const generatedAt = nowDate.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const asOfDate = options.asOfDate ?? formatUtcDate(nowDate)
  const deterministicObservedAt = `${asOfDate}T00:00:00Z`
  const rmbPerUsd = options.rmbPerUsd ?? DEFAULT_RMB_PER_USD
  const secDelayMs = options.secDelayMs ?? 260
  const formDDays = options.formDDays ?? 30

  const fetchOpts: FetchOpts = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
  }

  const warnings: string[] = []
  const errors: string[] = []
  const sources: SourceStatusEntry[] = []

  const holdingSeeds: PortfolioHoldingSeed[] = []
  const roundsMap = new Map<string, FundingRoundSeed>()
  const metricsMap = new Map<string, CompanyMetricSeed>()

  // 1) Local catalog-diff baseline snapshots (full inventory, not just diffs)
  const tSnap = Date.now()
  const snapRes = options.snapshotsDir
    ? loadCatalogSnapshotsDir(options.snapshotsDir, asOfDate)
    : {
        holdings: [],
        filesRead: [],
        rawCountsByInvestor: {},
        a16zRawRecords: [],
        nventuresRawRecords: [],
        warnings: [],
      }
  holdingSeeds.push(...snapRes.holdings)
  warnings.push(...snapRes.warnings)
  if (options.snapshotsDir) {
    sources.push({
      source: 'catalog_snapshots',
      ok: true,
      count: snapRes.holdings.length,
      durationMs: Date.now() - tSnap,
    })
  }

  // 2) Curated deals/*.jsonl + optional --cn-deals-file
  const tDeals = Date.now()
  const dealsRes = loadCuratedDeals(
    options.dealsDir,
    options.cnDealsFile ? [options.cnDealsFile] : [],
    asOfDate,
  )
  holdingSeeds.push(...dealsRes.holdings)
  for (const r of dealsRes.rounds) roundsMap.set(r.recordKey, r)
  for (const m of dealsRes.metrics) metricsMap.set(m.recordKey, m)
  warnings.push(...dealsRes.warnings)
  if (options.dealsDir || options.cnDealsFile) {
    sources.push({
      source: 'curated_deals',
      ok: true,
      count: dealsRes.rounds.length,
      durationMs: Date.now() - tDeals,
    })
  }

  // 3) Live Overseas supplements (Lightspeed Sanity CDN 693 cos + official RSS feeds)
  if (!options.skipOverseasLive) {
    const tLsvp = Date.now()
    try {
      const lsvpJson = await fetchJsonRetry(PRIMARY_MARKET_ENDPOINTS.lightspeedSanity, fetchOpts)
      const lsvpHoldings = parseLightspeedSanityPayload(
        lsvpJson,
        asOfDate,
        PRIMARY_MARKET_ENDPOINTS.lightspeedSanity,
      )
      holdingSeeds.push(...lsvpHoldings)
      sources.push({
        source: 'lightspeed_sanity',
        ok: true,
        count: lsvpHoldings.length,
        durationMs: Date.now() - tLsvp,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      warnings.push(`lightspeed_sanity failed: ${msg}`)
      sources.push({
        source: 'lightspeed_sanity',
        ok: false,
        count: 0,
        error: msg,
        durationMs: Date.now() - tLsvp,
      })
    }

    const tRss = Date.now()
    let rssMatched = 0
    const rssWarnings: string[] = []
    await Promise.all(
      PRIMARY_MARKET_ENDPOINTS.overseasRss.map(async (feed) => {
        try {
          const xml = await fetchTextRetry(feed.url, fetchOpts)
          const items = parseRssOrAtomXml(xml, feed.id)
          const invSpec = INVESTOR_BY_SLUG.get(feed.investor)
          if (!invSpec) return
          for (const it of items) {
            if (/(invest|partner|series [a-f]|seed|funding|raises|\$\d+[mb])/i.test(it.title)) {
              rssMatched += 1
              // Only attach to holdings if a known tracked company or "Investing in X" pattern matches
              const invIn = /(?:investing in|partnering with|backing)\s+([A-Z][A-Za-z0-9.\s&-]{1,40})/i.exec(
                it.title,
              )
              if (invIn && invIn[1]) {
                const rawCo = invIn[1].replace(/[:\-–—|].*$/, '').trim()
                const cNorm = normalizeCompanyName(rawCo)
                if (cNorm && rawCo.length >= 2) {
                  holdingSeeds.push({
                    investor: invSpec.slug,
                    investorName: invSpec.name,
                    region: 'overseas',
                    vehicle: invSpec.vehicles[0]!,
                    company: canonicalCompanyDisplay(rawCo),
                    companyNorm: cNorm,
                    website: null,
                    businessSummary: it.title,
                    sectorTags: inferSectorTags(`${it.title} ${it.description}`),
                    status: 'active',
                    sourceTier: 'L1',
                    sources: [
                      {
                        url: it.link,
                        title: it.title,
                        tier: 'L1',
                        publishedAt: it.publishedAt || asOfDate,
                      },
                    ],
                    firstSeenAt: it.publishedAt || asOfDate,
                    lastSeenAt: it.publishedAt || asOfDate,
                  })
                }
              }
            }
          }
        } catch (err) {
          rssWarnings.push(`overseas rss ${feed.id}: ${(err as Error).message}`)
        }
      }),
    )
    warnings.push(...rssWarnings)
    sources.push({
      source: 'overseas_rss',
      ok: rssWarnings.length < PRIMARY_MARKET_ENDPOINTS.overseasRss.length,
      count: rssMatched,
      ...(rssWarnings.length ? { error: rssWarnings[0] } : {}),
      durationMs: Date.now() - tRss,
    })
  }

  // 4) SEC L1 unified collectors (Form D + N-PORT + 13F-HR + XBRL)
  let formDRecords: SecFormDRecord[] = []
  let nportRecords: SecNportRecord[] = []
  let f13Filings: Sec13fFilingSummary[] = []
  let xbrlSummaries: SecXbrlSummary[] = []

  if (!options.skipSec) {
    const tFormD = Date.now()
    const fdRes = await collectSecFormD(asOfDate, formDDays, secDelayMs, fetchOpts)
    formDRecords = fdRes.records
    warnings.push(...fdRes.warnings)
    sources.push({
      source: 'sec_form_d',
      ok: formDRecords.length > 0 || fdRes.warnings.length === 0,
      count: formDRecords.length,
      ...(fdRes.warnings[0] ? { error: fdRes.warnings[0] } : {}),
      durationMs: Date.now() - tFormD,
    })

    const tNport = Date.now()
    const npRes = await collectSecNport({
      cockpitJsonPath: options.cockpitJsonPath,
      dealsDir: options.dealsDir,
      store: options.store,
      baseUrl: options.baseUrl,
      token: options.token,
      fetchImpl: options.streamFetchImpl ?? options.fetchImpl,
      timeoutMs: options.timeoutMs,
    })
    nportRecords = npRes.records
    warnings.push(...npRes.warnings)
    sources.push({
      source: 'sec_n_port',
      ok: true,
      count: nportRecords.length,
      ...(npRes.warnings[0] ? { error: npRes.warnings[0] } : {}),
      durationMs: Date.now() - tNport,
    })

    const t13f = Date.now()
    const f13Res = await collectSec13fAll(secDelayMs, fetchOpts)
    f13Filings = f13Res.filings
    warnings.push(...f13Res.warnings)
    sources.push({
      source: 'sec_13f',
      ok: f13Filings.length > 0 || f13Res.warnings.length === 0,
      count: f13Filings.reduce((s, f) => s + f.holdings.length, 0),
      ...(f13Res.warnings[0] ? { error: f13Res.warnings[0] } : {}),
      durationMs: Date.now() - t13f,
    })

    const tXbrl = Date.now()
    const xbrlRes = await collectSecXbrlAll(secDelayMs, fetchOpts)
    xbrlSummaries = xbrlRes.summaries
    warnings.push(...xbrlRes.warnings)
    sources.push({
      source: 'sec_xbrl',
      ok: xbrlSummaries.length > 0 || xbrlRes.warnings.length === 0,
      count: xbrlSummaries.reduce(
        (s, x) => s + Object.values(x.metrics).reduce((ss, arr) => ss + arr.length, 0),
        0,
      ),
      ...(xbrlRes.warnings[0] ? { error: xbrlRes.warnings[0] } : {}),
      durationMs: Date.now() - tXbrl,
    })
  }

  // 5) Phase 2 China Tech CVC & Top VC dedicated sources (HKEXnews L1 + isolated Chinese RSS)
  let hkexAnnouncements: HkexAnnouncement[] = []
  let cnExtractedEvents: ExtractedCnEvent[] = []

  if (!options.skipCn) {
    const tHkex = Date.now()
    const hkexRes = await collectChinaHkex(asOfDate, fetchOpts)
    hkexAnnouncements = hkexRes.announcements
    warnings.push(...hkexRes.warnings)
    sources.push({
      source: 'china_hkex',
      ok: hkexRes.warnings.length < 4,
      count: hkexAnnouncements.length,
      ...(hkexRes.warnings[0] ? { error: hkexRes.warnings[0] } : {}),
      durationMs: Date.now() - tHkex,
    })

    const tCnRss = Date.now()
    const cnRssRes = await collectChinaRss(asOfDate, fetchOpts, rmbPerUsd)
    cnExtractedEvents = cnRssRes.events
    warnings.push(...cnRssRes.warnings)
    sources.push({
      source: 'china_rss',
      ok: cnRssRes.warnings.length < PRIMARY_MARKET_ENDPOINTS.chinaRss.length,
      count: cnExtractedEvents.length,
      ...(cnRssRes.warnings[0] ? { error: cnRssRes.warnings[0] } : {}),
      durationMs: Date.now() - tCnRss,
    })

    mergeCnEventsIntoRoundsAndHoldings(cnExtractedEvents, holdingSeeds, roundsMap, metricsMap)
  }

  // 6) Assemble all 4 deterministic Custom Schema record sets
  const { secRecords, nportMetrics } = buildSecFilingRecords({
    formD: formDRecords,
    nPort: nportRecords,
    f13: f13Filings,
    xbrl: xbrlSummaries,
  })
  for (const m of nportMetrics) {
    if (!metricsMap.has(m.recordKey)) metricsMap.set(m.recordKey, m)
  }

  const portfolioHoldings = mergeHoldingsAndComputeCoInvestors(holdingSeeds)
  const fundingRounds: PmFundingRoundRecord[] = [...roundsMap.values()]
    .sort((a, b) => a.recordKey.localeCompare(b.recordKey))
    .map((r) => ({
      recordKey: r.recordKey,
      company: r.company,
      companyNorm: r.companyNorm,
      region: r.region,
      roundDate: r.roundDate,
      roundStage: r.roundStage,
      roundTotalUsdM: r.roundTotalUsdM,
      roundTotalOriginal: r.roundTotalOriginal,
      postMoneyValUsdM: r.postMoneyValUsdM,
      preMoneyValUsdM: r.preMoneyValUsdM,
      valuationTier: r.valuationTier,
      valuationNote: r.valuationNote,
      businessSummary: r.businessSummary,
      sectorTags: [...r.sectorTags].sort(),
      participants: [...r.participants].sort((a, b) => a.investor.localeCompare(b.investor)),
    }))

  const companyMetrics: PmCompanyMetricRecord[] = [...metricsMap.values()]
    .sort((a, b) => a.recordKey.localeCompare(b.recordKey))
    .map((m) => ({
      recordKey: m.recordKey,
      company: m.company,
      companyNorm: m.companyNorm,
      metricType: m.metricType,
      value: m.value,
      unit: m.unit,
      displayValue: m.displayValue,
      asOfPeriod: m.asOfPeriod,
      sourceUrl: m.sourceUrl,
      sourceTier: m.sourceTier,
      quoteSummary: m.quoteSummary,
    }))

  const records: PrimaryMarketRecordsBundle = {
    portfolioHoldings,
    secFilings: secRecords,
    fundingRounds,
    companyMetrics,
  }

  // Load existing diff-latest.json if backflowing into an existing primary-market dir
  let existingDiffLatest: Record<string, unknown> | undefined
  if (options.outPrimaryMarketDir) {
    const diffPath = join(options.outPrimaryMarketDir, 'snapshots', 'diff-latest.json')
    if (existsSync(diffPath)) {
      try {
        existingDiffLatest = JSON.parse(readFileSync(diffPath, 'utf8')) as Record<string, unknown>
      } catch {
        // ignore corrupt diff file
      }
    }
  }

  const backflowSummary = buildBackflowSummary({
    generatedAt,
    rawDealsByInvestor: dealsRes.rawDealsByInvestor,
    holdings: portfolioHoldings,
    rounds: fundingRounds,
    metrics: companyMetrics,
    f13: f13Filings,
    xbrl: xbrlSummaries,
    formD: formDRecords,
    nPort: nportRecords,
    hkex: hkexAnnouncements,
    a16zRawRecords: snapRes.a16zRawRecords,
    nventuresRawRecords: snapRes.nventuresRawRecords,
    existingDiffLatest,
  })

  // 7) Persist idempotently to SQLite or HTTP (unless dryRun)
  let syncResult: PrimaryMarketSyncResult | null = null
  if (!options.dryRun) {
    if (options.store) {
      syncResult = syncPrimaryMarketToStore(options.store, records, {
        observedAt: deterministicObservedAt,
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.storeLocation ? { location: options.storeLocation } : {}),
      })
    } else if (options.baseUrl) {
      syncResult = await syncPrimaryMarketToHttp(records, {
        baseUrl: options.baseUrl,
        ...(options.token ? { token: options.token } : {}),
        observedAt: deterministicObservedAt,
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        fetchImpl: options.streamFetchImpl ?? options.fetchImpl ?? globalThis.fetch,
      })
    }
    if (syncResult && !syncResult.ok) {
      errors.push(...syncResult.errors.map((e) => `sync: ${e}`))
    }
  }

  // 8) Backflow export (--out-primary-market-dir) & compact run snapshot (--out-snapshot)
  let exportedSummaryPath: string | null = null
  if (options.outPrimaryMarketDir && !options.dryRun) {
    exportedSummaryPath = join(options.outPrimaryMarketDir, 'snapshots', 'summary.json')
    writeJsonAtomic(exportedSummaryPath, backflowSummary)
  }

  const anySourceOk = sources.length === 0 || sources.some((s) => s.ok)
  const allSourcesOk = sources.every((s) => s.ok)
  const syncFailed = syncResult !== null && !syncResult.ok
  const status: 'ok' | 'partial' | 'failed' =
    !anySourceOk || syncFailed ? 'failed' : allSourcesOk ? 'ok' : 'partial'

  const result: PrimaryMarketCollectionResult = {
    ok: status !== 'failed',
    status,
    generatedAt,
    asOfDate,
    counts: {
      portfolioHoldings: portfolioHoldings.length,
      secFilings: secRecords.length,
      secFormD: formDRecords.length,
      secNport: nportRecords.length,
      sec13f: f13Filings.reduce((s, f) => s + f.holdings.length, 0),
      secXbrl: xbrlSummaries.reduce(
        (s, x) => s + Object.values(x.metrics).reduce((ss, arr) => ss + arr.length, 0),
        0,
      ),
      fundingRounds: fundingRounds.length,
      companyMetrics: companyMetrics.length,
      hkexAnnouncements: hkexAnnouncements.length,
      cnExtractedEvents: cnExtractedEvents.length,
      coInvestmentCompanies: backflowSummary.co_investment_graph.top_shared_companies.length,
    },
    sources,
    warnings,
    errors,
    sync: syncResult,
    exportedSummaryPath,
    records,
    backflowSummary,
  }

  if (options.outSnapshotPath && !options.dryRun) {
    writeJsonAtomic(options.outSnapshotPath, buildPrimaryMarketSnapshot(result))
  }

  return result
}

/**
 * Pure, deterministic parsers for Primary Market intelligence collection:
 *   1) Stream `catalog-diff` baseline snapshots & investor snapshot JSONs
 *   2) Curated `deals/*.jsonl` & China deals JSONL with valuation/metric extraction & multi-investor round merging
 *   3) SEC EDGAR L1 datasets: Form D EFTS + XML, N-PORT marks, Form 13F-HR XML, XBRL companyfacts
 *   4) Overseas newsroom RSS & Lightspeed Sanity CDN JSON
 *   5) China L1 (HKEXnews JSON) & L2/L3 Chinese Tech/VC RSS funding-event extractor
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  canonicalCompanyDisplay,
  INVESTOR_BY_SLUG,
  matchTrackedInvestorsInText,
  normalizeCompanyName,
  resolveInvestorSpec,
  type InvestorRegion,
  type InvestorSpec,
} from './primary-market-registry.ts'

export type SourceTier = 'L1' | 'L2' | 'L3'
export type ValuationTier = 'L1' | 'L2' | 'L3' | 'undisclosed'
export type CheckSizeDisclosure =
  | 'disclosed_exact'
  | 'disclosed_range'
  | 'round_total_only'
  | 'undisclosed'
export type ParticipantRole = 'Lead' | 'Co-Lead' | 'Participant' | 'Strategic' | 'Unknown'
export type HoldingStatus = 'active' | 'ipo' | 'exited'
export type MetricType =
  | 'valuation'
  | 'revenue'
  | 'arr'
  | 'shipments'
  | 'active_users'
  | 'compute_scale'

export const DEFAULT_RMB_PER_USD = 7.25
export const UNDISCLOSED_ZH = '未公开披露'

export interface EvidenceSource {
  url: string
  title: string
  tier: SourceTier
  publishedAt?: string
}

export interface PortfolioHoldingSeed {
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
}

export interface CuratedDealRaw {
  deal_id?: string
  investor: string
  vehicle?: string
  company: string
  round_date?: string
  round_stage?: string
  amount_total_usd_m?: number | null
  amount_total_original?: string | null
  investor_amount_usd_m?: number | null
  investor_amount_range?: string | null
  post_money_val_usd_m?: number | null
  pre_money_val_usd_m?: number | null
  role?: string
  business_at_invest_time?: string
  sector_tags?: string[]
  strategic_angle?: string
  status?: string
  sources?: Array<{ url?: string; type?: string; title?: string; verified_at?: string }>
  confidence?: string
  first_seen_at?: string
  last_updated_at?: string
  notes?: string
}

export interface FundingParticipant {
  investor: string
  investorName: string
  vehicle: string
  role: ParticipantRole
  checkSizeUsdM: number | null
  checkSizeDisclosure: CheckSizeDisclosure
  checkSizeLabel: string
  entryValuationUsdM: number | null
  confidence: SourceTier
  sources: EvidenceSource[]
}

export interface FundingRoundSeed {
  recordKey: string
  company: string
  companyNorm: string
  region: InvestorRegion
  roundDate: string
  roundStage: string
  roundStageNorm: string
  roundTotalUsdM: number | null
  roundTotalOriginal: string | null
  postMoneyValUsdM: number | null
  preMoneyValUsdM: number | null
  valuationTier: ValuationTier
  valuationNote: string
  businessSummary: string
  sectorTags: string[]
  status: HoldingStatus
  participants: FundingParticipant[]
}

export interface CompanyMetricSeed {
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

export interface Sec13fHolding {
  issuer: string
  companyNorm: string
  titleOfClass: string
  cusip: string
  putCall: string | null
  valueUsd: number
  valueUsdM: number
  shares: number
}

export interface Sec13fFilingSummary {
  investor: string
  investorName: string
  cik: string
  form: string
  accession: string
  filingDate: string
  reportDate: string
  filingUrl: string
  totalValueUsd: number
  totalValueUsdM: number
  totalPositions: number
  holdings: Sec13fHolding[]
}

export interface SecXbrlQuarterPoint {
  end: string
  filed: string
  form: string
  valUsd: number
  valUsdM: number
  valUsdB: number
  qoqDeltaUsdM: number | null
  qoqDeltaPct: number | null
  yoyDeltaUsdM: number | null
  yoyDeltaPct: number | null
}

export interface SecXbrlSummary {
  investor: string
  investorName: string
  cik: string
  metrics: Record<string, SecXbrlQuarterPoint[]>
}

export interface SecFormDRecord {
  accession: string
  cik: string
  filingDate: string
  issuerName: string
  companyNorm: string
  industryGroup: string
  isEquity: boolean
  isDebt: boolean
  isPooledFund: boolean
  offeringAmountUsd: number | null
  offeringIndefinite: boolean
  amountSoldUsd: number | null
  nInvestors: number | null
  filingUrl: string
}

export interface SecNportRecord {
  recordId: string
  company: string
  companyNorm: string
  reportDate: string
  nFunds: number
  medianPricePerShare: number | null
  minPricePerShare: number | null
  maxPricePerShare: number | null
  totalReportedUsd: number | null
  registrants: string
  sourceUrl: string
}

export interface RssFeedItem {
  title: string
  link: string
  description: string
  publishedAt: string
  sourceName: string
}

export interface HkexAnnouncement {
  investor: string
  investorName: string
  stockCode: string
  title: string
  publishedAt: string
  url: string
  category: string
}

export interface ExtractedCnEvent {
  company: string
  companyNorm: string
  roundDate: string
  roundStage: string
  roundStageNorm: string
  roundTotalUsdM: number | null
  roundTotalOriginal: string | null
  postMoneyValUsdM: number | null
  investors: Array<{ spec: InvestorSpec; role: ParticipantRole }>
  sourceTier: SourceTier
  sourceUrl: string
  sourceTitle: string
  publishedAt: string
  quoteSummary: string
  sectorTags: string[]
}

// ── Shared Utilities ────────────────────────────────────────────────────────────

export function roundNum(value: number, decimals = 2): number {
  const factor = 10 ** decimals
  return Math.round((value + Number.EPSILON) * factor) / factor
}

function decodeHtmlEntities(raw: string): string {
  return (raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#0*38;/g, '&')
    .replace(/&#8211;|&ndash;/g, '-')
    .replace(/&#8212;|&mdash;/g, '-')
    .replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function formatUsdMillions(usdM: number): string {
  if (!Number.isFinite(usdM) || usdM <= 0) return UNDISCLOSED_ZH
  if (usdM >= 1000) return `$${roundNum(usdM / 1000, 2)}B`
  return `$${roundNum(usdM, 1)}M`
}

export function normalizeStatus(raw: string | undefined | null): HoldingStatus {
  const s = (raw || '').trim().toLowerCase()
  if (s === 'ipo' || s === 'public' || s.includes('ipo') || s.includes('public')) return 'ipo'
  if (
    s === 'exited' ||
    s === 'acquired' ||
    s === 'closed' ||
    s === 'restructured' ||
    s === 'exit' ||
    s.includes('acquir') ||
    s.includes('exit') ||
    s.includes('m&a')
  ) {
    return 'exited'
  }
  return 'active'
}

export function normalizeRole(raw: string | undefined | null): ParticipantRole {
  const s = (raw || '').trim().toLowerCase()
  if (!s) return 'Unknown'
  if (s.includes('co-lead') || s.includes('colead') || s.includes('联领') || s.includes('联合领投')) {
    return 'Co-Lead'
  }
  if (s.includes('lead') || s.includes('领投')) return 'Lead'
  if (s.includes('strategic') || s.includes('战略')) return 'Strategic'
  if (
    s.includes('participant') ||
    s.includes('follow') ||
    s.includes('investor') ||
    s.includes('参投') ||
    s.includes('跟投') ||
    s.includes('投资')
  ) {
    return 'Participant'
  }
  return 'Unknown'
}

export function normalizeTier(raw: string | undefined | null): SourceTier {
  const s = (raw || '').trim().toUpperCase()
  if (s.startsWith('L1')) return 'L1'
  if (s.startsWith('L2')) return 'L2'
  return 'L3'
}

export function normalizeRoundStage(raw: string | undefined | null): string {
  const s = (raw || '').trim()
  if (!s) return 'undisclosed'
  // Strip parenthetical commentary like "(前轮 2024-02 Series B)" before normalizing stage
  const core = s.replace(/[(（][^()（）]*[)）]/g, '').trim()
  const lower = core.toLowerCase()

  if (/\bpre[-\s]?seed\b|种子前/.test(lower)) return 'pre_seed'
  if (/\bseed\b|种子轮|天使轮|天使\+/.test(lower)) return 'seed'
  const seriesMatch = /\bseries\s*([a-z][0-9]?(?:-[0-9])?)\b/i.exec(lower)
  if (seriesMatch) return `series_${seriesMatch[1]!.toLowerCase().replace('-', '_')}`
  const cnSeries = /([a-z])(?:\+{1,2}|[0-9])?轮/i.exec(core)
  if (cnSeries) return `series_${cnSeries[1]!.toLowerCase()}`
  if (/pre[-\s]?ipo/.test(lower)) return 'pre_ipo'
  if (/ipo/.test(lower)) return 'ipo'
  if (/secondary|老股|二级/.test(lower)) return 'secondary'
  if (/strategic|战略/.test(lower)) return 'strategic'
  if (/growth|late|成长/.test(lower)) return 'growth'
  return lower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'undisclosed'
}

export function buildCheckSizeDisclosure(params: {
  role: ParticipantRole
  investorAmountUsdM?: number | null
  investorAmountRange?: string | null
  roundTotalUsdM?: number | null
}): {
  checkSizeUsdM: number | null
  checkSizeDisclosure: CheckSizeDisclosure
  checkSizeLabel: string
} {
  const { role, investorAmountUsdM, investorAmountRange, roundTotalUsdM } = params
  if (
    typeof investorAmountUsdM === 'number' &&
    Number.isFinite(investorAmountUsdM) &&
    investorAmountUsdM > 0
  ) {
    return {
      checkSizeUsdM: roundNum(investorAmountUsdM, 2),
      checkSizeDisclosure: 'disclosed_exact',
      checkSizeLabel: `官方披露单笔额 ${formatUsdMillions(investorAmountUsdM)}`,
    }
  }
  if (investorAmountRange && investorAmountRange.trim()) {
    return {
      checkSizeUsdM: null,
      checkSizeDisclosure: 'disclosed_range',
      checkSizeLabel: `披露单笔区间 ${investorAmountRange.trim()}`,
    }
  }
  if (typeof roundTotalUsdM === 'number' && Number.isFinite(roundTotalUsdM) && roundTotalUsdM > 0) {
    return {
      checkSizeUsdM: null,
      checkSizeDisclosure: 'round_total_only',
      checkSizeLabel: `本轮总额 ${formatUsdMillions(roundTotalUsdM)}（单笔未公开）`,
    }
  }
  const roleZh =
    role === 'Lead'
      ? '领投'
      : role === 'Co-Lead'
        ? '联合领投'
        : role === 'Strategic'
          ? '战略投资'
          : '参投'
  return {
    checkSizeUsdM: null,
    checkSizeDisclosure: 'undisclosed',
    checkSizeLabel: `${roleZh}（金额未公开）`,
  }
}

export function inferSectorTags(text: string): string[] {
  const lower = (text || '').toLowerCase()
  const tags = new Set<string>()
  if (/(大模型|foundation model|llm|多模态|语言模型|gpt|claude|kimi|gemini|世界模型|world model)/i.test(lower)) {
    tags.add('foundation-model')
  }
  if (/(机器人|具身智能|人形|robotics|humanoid|embodied|autonomous|自动驾驶|物理\s*ai|physical ai)/i.test(lower)) {
    tags.add('robotics-physical-ai')
  }
  if (/(gpu\s*cloud|neocloud|算力云|智算中心|数据中心|data center|ai factory)/i.test(lower)) {
    tags.add('gpu-cloud')
  }
  if (/(芯片|半导体|硅光|光互连|光模块|gpu|asic|chip|semiconductor|photonics|quantum|量子|networking)/i.test(lower)) {
    tags.add('silicon-networking')
  }
  if (/(核聚变|核电|储能|电力|液冷|fusion|nuclear|power|grid|cooling|energy)/i.test(lower)) {
    tags.add('power-cooling')
  }
  if (/(ai\s*infra|推理框架|训练框架|强化学习|rl\b|向量库|database|developer|devtool|infra|基础设施)/i.test(lower)) {
    tags.add('ai-infra')
  }
  if (/(制药|生物|医疗|生命科学|临床|bio|health|medical|pharma|protein|drug)/i.test(lower)) {
    tags.add('ai-bio')
  }
  if (/(agent|智能体|编程|coding|法律|legal|enterprise|saas|workflow|垂直应用)/i.test(lower)) {
    tags.add('vertical-agent')
  }
  if (/(国防|航天|无人机|卫星|defense|aerospace|satellite|hypersonic|drone)/i.test(lower)) {
    tags.add('defense-aerospace')
  }
  if (/(安全|网络安全|security|cyber|compliance|检测)/i.test(lower)) {
    tags.add('security-compliance')
  }
  if (/(视频生成|语音|音频|consumer|media|社交|游戏|娱乐)/i.test(lower)) {
    tags.add('consumer-media')
  }
  if (/(金融|支付|银行|加密|fintech|crypto|payment|bank|prediction market)/i.test(lower)) {
    tags.add('crypto-fintech')
  }
  return [...tags]
}

// ── 1. Catalog-Diff & Official Portfolio Snapshot Loader ────────────────────────

const GV_NOISE_VALUES = new Set([
  'gv portfolio',
  'gv',
  'san francisco',
  'cambridge',
  'london',
  'new york',
  'mountain view',
  'mountain view, california',
  'san francisco, california',
  'new york, new york',
  'cambridge, massachusetts',
  'london, united kingdom',
  'palo alto, california',
  'life sciences',
  'enterprise',
  'consumer',
  'frontier',
  'crypto',
  'ai',
  'climate',
  'all',
  'portfolio',
  'team',
  'news',
  'about',
])

const LOCATION_NOISE_RE =
  /^[A-Z][a-zA-Z.\s-]+,\s*(?:California|New York|Massachusetts|Texas|Washington|Colorado|Illinois|Florida|Virginia|United Kingdom|UK|USA|US|Canada|Germany|France|Israel|India|Singapore)$/

function inferMonitorMeta(
  fileName: string,
  monitorId: string | undefined,
): { investor: string; vehicle: string; defaultUrl: string } | null {
  const key = `${monitorId ?? ''} ${fileName}`.toLowerCase()
  if (key.includes('nventures') || key.includes('nvidia')) {
    return {
      investor: 'nvidia',
      vehicle: 'NVentures',
      defaultUrl:
        'https://www.nvidia.com/content/dam/en-zz/nvidiaweb/startups/nventures/portfolio/companies.json',
    }
  }
  if (key.includes('m12') || key.includes('microsoft')) {
    return {
      investor: 'microsoft',
      vehicle: "M12 (Microsoft's Venture Fund)",
      defaultUrl: 'https://m12.vc/wp-json/wp/v2/portfolio?per_page=100',
    }
  }
  if (key.includes('founders_fund') || key.includes('founders-fund')) {
    return {
      investor: 'founders_fund',
      vehicle: 'Founders Fund',
      defaultUrl: 'https://foundersfund.com/wp-json/wp/v2/company?per_page=100',
    }
  }
  if (key.includes('capitalg')) {
    return {
      investor: 'alphabet',
      vehicle: 'CapitalG',
      defaultUrl: 'https://www.capitalg.com/portfolio/',
    }
  }
  if (key.includes('gv_') || key === 'gv.json' || key.includes('gv_portfolio')) {
    return {
      investor: 'alphabet',
      vehicle: 'GV (Google Ventures)',
      defaultUrl: 'https://www.gv.com/portfolio/',
    }
  }
  if (key.includes('alphabet')) {
    return {
      investor: 'alphabet',
      vehicle: 'GV / CapitalG',
      defaultUrl: 'https://www.gv.com/portfolio/',
    }
  }
  if (key.includes('a16z')) {
    return {
      investor: 'a16z',
      vehicle: 'Andreessen Horowitz (a16z)',
      defaultUrl: 'https://a16z.com/portfolio/',
    }
  }
  if (key.includes('sequoia')) {
    return {
      investor: 'sequoia',
      vehicle: 'Sequoia Capital',
      defaultUrl: 'https://www.sequoiacap.com/our-companies/',
    }
  }
  if (key.includes('lightspeed') || key.includes('lsvp')) {
    return {
      investor: 'lightspeed',
      vehicle: 'Lightspeed Venture Partners',
      defaultUrl: 'https://lsvp.com/companies/',
    }
  }
  return null
}

function extractRecordName(rec: Record<string, unknown>): string {
  const direct =
    rec.companyName ??
    rec.name ??
    rec.post_title ??
    rec.display_name ??
    (typeof rec.title === 'object' && rec.title !== null
      ? (rec.title as { rendered?: unknown }).rendered
      : rec.title) ??
    rec.slug
  return decodeHtmlEntities(typeof direct === 'string' ? direct : '')
}

function extractRecordWebsite(rec: Record<string, unknown>): string | null {
  for (const field of ['websiteUrl', 'external_url', 'company_url', 'website', 'url', 'link']) {
    const v = rec[field]
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) {
      return v.trim()
    }
  }
  return null
}

function extractRecordSummary(rec: Record<string, unknown>): string {
  if (typeof rec.website_description === 'string' && rec.website_description.trim()) {
    return decodeHtmlEntities(rec.website_description).slice(0, 400)
  }
  if (typeof rec.overview === 'string' && rec.overview.trim()) {
    return decodeHtmlEntities(rec.overview).slice(0, 400)
  }
  if (typeof rec.industry === 'string' && rec.industry.trim()) {
    return rec.industry.trim()
  }
  if (typeof rec.description === 'string' && rec.description.trim()) {
    return decodeHtmlEntities(rec.description).slice(0, 400)
  }
  if (Array.isArray(rec.description)) {
    // Sanity PortableText blocks
    const chunks: string[] = []
    for (const blk of rec.description) {
      if (blk && typeof blk === 'object' && Array.isArray((blk as { children?: unknown[] }).children)) {
        for (const ch of (blk as { children: Array<{ text?: unknown }> }).children) {
          if (typeof ch?.text === 'string') chunks.push(ch.text)
        }
      }
    }
    if (chunks.length) return chunks.join(' ').replace(/\s+/g, ' ').trim().slice(0, 400)
  }
  return ''
}

export interface SnapshotLoadResult {
  holdings: PortfolioHoldingSeed[]
  filesRead: string[]
  rawCountsByInvestor: Record<string, number>
  a16zRawRecords: Array<Record<string, unknown>>
  nventuresRawRecords: Array<Record<string, unknown>>
  warnings: string[]
}

/**
 * Load all full portfolio baselines from a Stream catalog-diff snapshots directory.
 * Automatically checks both `<dir>/*.json` and `<dir>/monitors/catalog/*.json` (if present).
 */
export function loadCatalogSnapshotsDir(
  snapshotsDir: string,
  fallbackDate: string,
): SnapshotLoadResult {
  const holdings: PortfolioHoldingSeed[] = []
  const filesRead: string[] = []
  const rawCountsByInvestor: Record<string, number> = {}
  const a16zRawRecords: Array<Record<string, unknown>> = []
  const nventuresRawRecords: Array<Record<string, unknown>> = []
  const warnings: string[] = []

  if (!snapshotsDir || !existsSync(snapshotsDir)) {
    return {
      holdings,
      filesRead,
      rawCountsByInvestor,
      a16zRawRecords,
      nventuresRawRecords,
      warnings,
    }
  }

  const candidateDirs: string[] = [snapshotsDir]
  const nestedCatalogDir = join(snapshotsDir, 'monitors', 'catalog')
  if (existsSync(nestedCatalogDir)) candidateDirs.push(nestedCatalogDir)
  // Also check sibling `monitors/catalog` when caller passed `.../catalog-diff-snapshots`
  const siblingCatalogDir = join(snapshotsDir, '..', 'monitors', 'catalog')
  if (
    basename(snapshotsDir) === 'catalog-diff-snapshots' &&
    existsSync(siblingCatalogDir)
  ) {
    candidateDirs.push(siblingCatalogDir)
  }

  const seenPaths = new Set<string>()
  for (const dir of candidateDirs) {
    let entries: string[]
    try {
      entries = readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
    } catch {
      continue
    }

    for (const fileName of entries) {
      const fullPath = join(dir, fileName)
      if (seenPaths.has(fullPath)) continue
      seenPaths.add(fullPath)

      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
      } catch (err) {
        warnings.push(`snapshot parse failed (${fileName}): ${(err as Error).message}`)
        continue
      }

      let monitorId: string | undefined
      let monitorUrl: string | undefined
      let capturedAt: string | undefined
      let records: unknown[] = []

      if (Array.isArray(parsed)) {
        records = parsed
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        monitorId = typeof obj.id === 'string' ? obj.id : typeof obj.investor === 'string' ? obj.investor : undefined
        monitorUrl = typeof obj.url === 'string' ? obj.url : undefined
        capturedAt =
          typeof obj.capturedAt === 'string'
            ? obj.capturedAt.slice(0, 10)
            : typeof obj.fetched_at === 'string'
              ? obj.fetched_at.slice(0, 10)
              : undefined
        if (Array.isArray(obj.records)) records = obj.records
        else if (Array.isArray(obj.portfolio)) records = obj.portfolio
      }

      const meta = inferMonitorMeta(fileName, monitorId)
      if (!meta || records.length === 0) continue

      const invSpec = INVESTOR_BY_SLUG.get(meta.investor)
      if (!invSpec) continue

      filesRead.push(fullPath)
      const sourceUrl = monitorUrl || meta.defaultUrl
      const snapDate = capturedAt || fallbackDate
      let countForFile = 0

      for (const item of records) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const rawName = extractRecordName(rec)
        if (!rawName || rawName.length < 2) continue

        // Filter GV location / category noise
        if (
          (monitorId?.includes('gv') || fileName.toLowerCase().includes('gv')) &&
          (GV_NOISE_VALUES.has(rawName.toLowerCase()) || LOCATION_NOISE_RE.test(rawName))
        ) {
          continue
        }

        const companyNorm = normalizeCompanyName(rawName)
        if (!companyNorm) continue

        if (meta.investor === 'a16z') a16zRawRecords.push(rec)
        if (meta.investor === 'nvidia') nventuresRawRecords.push(rec)

        const vehicle =
          typeof rec.vehicle === 'string' && rec.vehicle.trim()
            ? rec.vehicle.trim()
            : meta.vehicle
        const summary = extractRecordSummary(rec)
        const verticalsText =
          typeof rec.verticals === 'string'
            ? rec.verticals
            : Array.isArray(rec.verticals)
              ? rec.verticals.join(' ')
              : ''
        const sectorTags = inferSectorTags(`${rawName} ${summary} ${verticalsText}`)
        const status = normalizeStatus(
          (typeof rec.website_current_status === 'string' && rec.website_current_status) ||
            (typeof rec.status === 'string' && rec.status) ||
            'active',
        )
        const firstSeen =
          (typeof rec.initial_a16z_date_funded === 'string' &&
            rec.initial_a16z_date_funded.slice(0, 10)) ||
          (typeof rec.date === 'string' && rec.date.slice(0, 10)) ||
          (typeof rec.lastmod === 'string' && rec.lastmod.slice(0, 10)) ||
          snapDate

        holdings.push({
          investor: invSpec.slug,
          investorName: invSpec.name,
          region: invSpec.region,
          vehicle,
          company: canonicalCompanyDisplay(rawName),
          companyNorm,
          website: extractRecordWebsite(rec),
          businessSummary: summary,
          sectorTags,
          status,
          sourceTier: 'L1',
          sources: [
            {
              url: sourceUrl,
              title: `${invSpec.shortName} Official Portfolio (${monitorId ?? fileName})`,
              tier: 'L1',
              publishedAt: snapDate,
            },
          ],
          firstSeenAt: firstSeen || snapDate,
          lastSeenAt: snapDate,
        })
        countForFile += 1
      }

      rawCountsByInvestor[invSpec.slug] = (rawCountsByInvestor[invSpec.slug] ?? 0) + countForFile
    }
  }

  return {
    holdings,
    filesRead,
    rawCountsByInvestor,
    a16zRawRecords,
    nventuresRawRecords,
    warnings,
  }
}

// ── 2. Curated Deals Loader, Valuation/Metric Extractor & Round Merger ──────────

/**
 * Parse RMB/USD monetary amount from Chinese/English text into USD millions.
 */
export function parseAmountToUsdM(
  text: string,
  rmbPerUsd: number = DEFAULT_RMB_PER_USD,
): { usdM: number; original: string } | null {
  if (!text) return null

  // Match explicit USD like "$2.3B", "$250M", "USD 1.5 billion", "23 亿美元", "5000 万美元"
  const usdB = /\$\s*(\d+(?:\.\d+)?)\s*(?:b|bn|billion)\b/i.exec(text)
  if (usdB) {
    return { usdM: roundNum(Number(usdB[1]) * 1000, 2), original: usdB[0].trim() }
  }
  const usdM = /\$\s*(\d+(?:\.\d+)?)\s*(?:m|mn|million)\b/i.exec(text)
  if (usdM) {
    return { usdM: roundNum(Number(usdM[1]), 2), original: usdM[0].trim() }
  }
  const cnUsdYi = /(\d+(?:\.\d+)?)\s*亿美元/.exec(text)
  if (cnUsdYi) {
    return { usdM: roundNum(Number(cnUsdYi[1]) * 100, 2), original: cnUsdYi[0].trim() }
  }
  const cnUsdWan = /(\d+(?:\.\d+)?)\s*万美元/.exec(text)
  if (cnUsdWan) {
    return { usdM: roundNum(Number(cnUsdWan[1]) / 100, 2), original: cnUsdWan[0].trim() }
  }
  const eurB = /€\s*(\d+(?:\.\d+)?)\s*(?:b|bn|billion)\b/i.exec(text)
  if (eurB) {
    return { usdM: roundNum(Number(eurB[1]) * 1080, 2), original: eurB[0].trim() }
  }
  const cnRmbYi = /(\d+(?:\.\d+)?)\s*亿(?:元)?(?:人民币)?/.exec(text)
  if (cnRmbYi) {
    const rmbYi = Number(cnRmbYi[1])
    return {
      usdM: roundNum((rmbYi * 100) / rmbPerUsd, 2),
      original: `${cnRmbYi[1]}亿元人民币`,
    }
  }
  const cnRmbWan = /(\d+(?:\.\d+)?)\s*万(?:元)?(?:人民币)?/.exec(text)
  if (cnRmbWan) {
    const rmbWan = Number(cnRmbWan[1])
    return {
      usdM: roundNum(rmbWan / (100 * rmbPerUsd), 2),
      original: `${cnRmbWan[1]}万元人民币`,
    }
  }
  return null
}

/**
 * Extract structured post-money and pre-money valuations (in USD millions) from deal notes / titles.
 */
export function extractValuationFromText(
  text: string,
  rmbPerUsd: number = DEFAULT_RMB_PER_USD,
): { postMoneyValUsdM: number | null; preMoneyValUsdM: number | null; snippet: string | null } {
  if (!text) return { postMoneyValUsdM: null, preMoneyValUsdM: null, snippet: null }

  // Explicit pre-money
  const prePatterns = [
    /投前(?:估值)?(?:约|超|达)?\s*(\d+(?:\.\d+)?\s*(?:亿美元|万美元|亿元(?:人民币)?|亿(?:人民币)?))/i,
    /\$\s*(\d+(?:\.\d+)?\s*(?:b|bn|billion|m|mn|million))\s*pre[-\s]?money/i,
    /pre[-\s]?money(?:\s+valuation)?(?:\s+of)?\s*(\$\s*\d+(?:\.\d+)?\s*(?:b|bn|billion|m|mn|million))/i,
  ]
  for (const re of prePatterns) {
    const m = re.exec(text)
    if (m) {
      const parsed = parseAmountToUsdM(m[1] ?? m[0], rmbPerUsd)
      if (parsed && parsed.usdM > 0) {
        return { postMoneyValUsdM: null, preMoneyValUsdM: parsed.usdM, snippet: m[0].trim() }
      }
    }
  }

  // Explicit post-money / general valuation
  const postPatterns = [
    /(?:投后估值|投后|估值|隐含估值|市值)(?:约|超|达|升至|飙升至|突破|至)?\s*(\$\s*\d+(?:\.\d+)?\s*(?:b|bn|billion|m|mn|million)|\d+(?:\.\d+)?\s*(?:亿美元|万美元|亿元(?:人民币)?|亿(?:人民币)?|亿欧元))/i,
    /\bat\s+(?:a\s+)?(?:over\s+)?(\$\s*\d+(?:\.\d+)?\s*(?:b|bn|billion|m|mn|million))(?:\s+valuation)?/i,
    /(\$\s*\d+(?:\.\d+)?\s*(?:b|bn|billion|m|mn|million))\s+(?:post[-\s]?money\s+)?valuation/i,
  ]
  for (const re of postPatterns) {
    const m = re.exec(text)
    if (m) {
      const rawExpr = (m[1] ?? m[0]).trim()
      // Handle 亿欧元
      const cnEur = /(\d+(?:\.\d+)?)\s*亿欧元/.exec(rawExpr)
      if (cnEur) {
        return {
          postMoneyValUsdM: roundNum(Number(cnEur[1]) * 108, 2),
          preMoneyValUsdM: null,
          snippet: m[0].trim(),
        }
      }
      const parsed = parseAmountToUsdM(rawExpr, rmbPerUsd)
      if (parsed && parsed.usdM > 0) {
        return { postMoneyValUsdM: parsed.usdM, preMoneyValUsdM: null, snippet: m[0].trim() }
      }
    }
  }

  return { postMoneyValUsdM: null, preMoneyValUsdM: null, snippet: null }
}

/**
 * Extract strictly sourced operating metrics (ARR / revenue / compute scale) from factual text.
 * NEVER fabricates numbers; requires an explicit numeric figure in the input text.
 */
export function extractOperatingMetricsFromText(params: {
  company: string
  companyNorm: string
  text: string
  asOfPeriod: string
  sourceUrl: string
  sourceTier: SourceTier
}): CompanyMetricSeed[] {
  const { company, companyNorm, text, asOfPeriod, sourceUrl, sourceTier } = params
  if (!text || !sourceUrl) return []
  const metrics: CompanyMetricSeed[] = []

  // ARR / Annualized revenue
  const arrPatterns = [
    /(?:ARR|年化收入|年化营收)(?:已)?(?:突破|破|超|约|达)\s*(\d+(?:\.\d+)?)\s*(亿美元|万美元|亿元)/i,
    /(?:ARR|annualized revenue|revenue run[- ]?rate)[^\n.;]{0,25}\$\s*(\d+(?:\.\d+)?)\s*(B|M|billion|million)\b/i,
  ]
  for (const re of arrPatterns) {
    const m = re.exec(text)
    if (m) {
      const parsed = parseAmountToUsdM(m[0])
      if (parsed && parsed.usdM > 0) {
        const useB = parsed.usdM >= 1000
        metrics.push({
          recordKey: `${companyNorm}:arr:${asOfPeriod}`,
          company,
          companyNorm,
          metricType: 'arr',
          value: useB ? roundNum(parsed.usdM / 1000, 3) : roundNum(parsed.usdM, 2),
          unit: useB ? 'USD_B' : 'USD_M',
          displayValue: formatUsdMillions(parsed.usdM),
          asOfPeriod,
          sourceUrl,
          sourceTier,
          quoteSummary: m[0].trim(),
        })
        break
      }
    }
  }

  // Regular annual revenue (if ARR wasn't matched)
  if (metrics.length === 0) {
    const revRe = /(?:202\d\s*年收入|年收入)(?:翻倍至|约|破|超|达)\s*(\d+(?:\.\d+)?)\s*(亿美元|万美元|亿元)/i
    const m = revRe.exec(text)
    if (m) {
      const parsed = parseAmountToUsdM(m[0])
      if (parsed && parsed.usdM > 0) {
        const useB = parsed.usdM >= 1000
        metrics.push({
          recordKey: `${companyNorm}:revenue:${asOfPeriod}`,
          company,
          companyNorm,
          metricType: 'revenue',
          value: useB ? roundNum(parsed.usdM / 1000, 3) : roundNum(parsed.usdM, 2),
          unit: useB ? 'USD_B' : 'USD_M',
          displayValue: formatUsdMillions(parsed.usdM),
          asOfPeriod,
          sourceUrl,
          sourceTier,
          quoteSummary: m[0].trim(),
        })
      }
    }
  }

  // Compute scale (GW / MW)
  const gwMatch = /(\d+(?:\.\d+)?)\s*GW\b/i.exec(text)
  if (gwMatch) {
    const mw = roundNum(Number(gwMatch[1]) * 1000, 1)
    if (mw > 0) {
      metrics.push({
        recordKey: `${companyNorm}:compute_scale:${asOfPeriod}`,
        company,
        companyNorm,
        metricType: 'compute_scale',
        value: mw,
        unit: 'MW',
        displayValue: `${gwMatch[1]} GW (${mw} MW)`,
        asOfPeriod,
        sourceUrl,
        sourceTier,
        quoteSummary: gwMatch[0].trim(),
      })
    }
  }

  return metrics
}

export interface DealsLoadResult {
  rawDealsByInvestor: Record<string, CuratedDealRaw[]>
  holdings: PortfolioHoldingSeed[]
  rounds: FundingRoundSeed[]
  metrics: CompanyMetricSeed[]
  filesRead: string[]
  warnings: string[]
}

/**
 * Load curated `deals/*.jsonl` files (plus optional extra China deals JSONL file),
 * extract structured valuations & operating metrics, and merge multi-investor
 * co-investments in the same `(companyNorm, roundDate, roundStageNorm)` into ONE
 * `pm_funding_rounds` record with strict `checkSizeDisclosure` separation.
 */
export function loadCuratedDeals(
  dealsDir?: string,
  extraDealsFiles: string[] = [],
  fallbackDate = '2026-12-31',
): DealsLoadResult {
  const rawDealsByInvestor: Record<string, CuratedDealRaw[]> = {}
  const holdings: PortfolioHoldingSeed[] = []
  const roundsByKey = new Map<string, FundingRoundSeed>()
  const metricsByKey = new Map<string, CompanyMetricSeed>()
  const filesRead: string[] = []
  const warnings: string[] = []

  const jsonlPaths: string[] = []
  if (dealsDir && existsSync(dealsDir)) {
    for (const f of readdirSync(dealsDir).sort()) {
      if (f.endsWith('.jsonl')) jsonlPaths.push(join(dealsDir, f))
    }
  }
  for (const extra of extraDealsFiles) {
    if (extra && existsSync(extra) && !jsonlPaths.includes(extra)) {
      jsonlPaths.push(extra)
    }
  }

  for (const filePath of jsonlPaths) {
    filesRead.push(filePath)
    const fileStem = basename(filePath, '.jsonl')
    const lines = readFileSync(filePath, 'utf8').split('\n')

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!.trim()
      if (!line || line.startsWith('#')) continue
      let obj: CuratedDealRaw
      try {
        obj = JSON.parse(line) as CuratedDealRaw
      } catch (err) {
        warnings.push(`${basename(filePath)}:${idx + 1}: invalid JSON (${(err as Error).message})`)
        continue
      }

      const rawInvestor = (obj.investor || fileStem).trim().toLowerCase()
      const invSpec = resolveInvestorSpec(rawInvestor)
      const invSlug = invSpec?.slug ?? rawInvestor
      const invName = invSpec?.name ?? rawInvestor
      const region: InvestorRegion = invSpec?.region ?? 'overseas'

      rawDealsByInvestor[invSlug] = rawDealsByInvestor[invSlug] ?? []
      rawDealsByInvestor[invSlug]!.push(obj)

      const rawCompany = (obj.company || '').trim()
      const companyNorm = normalizeCompanyName(rawCompany)
      if (!companyNorm) continue
      const companyDisplay = canonicalCompanyDisplay(rawCompany)

      const roundDate = (obj.round_date || obj.first_seen_at || fallbackDate).trim().slice(0, 10)
      const roundStage = (obj.round_stage || 'Undisclosed').trim()
      const roundStageNorm = normalizeRoundStage(roundStage)
      const tier = normalizeTier(obj.confidence)
      const status = normalizeStatus(obj.status)
      const role = normalizeRole(obj.role)

      const sources: EvidenceSource[] = (obj.sources ?? [])
        .filter((s) => typeof s?.url === 'string' && /^https?:\/\//i.test(s.url.trim()))
        .map((s) => ({
          url: s.url!.trim(),
          title: (s.title || `${invName} / ${companyDisplay}`).trim(),
          tier: normalizeTier(s.type || obj.confidence),
          ...(s.verified_at ? { publishedAt: s.verified_at } : {}),
        }))

      const primarySource = sources[0]
      const sectorTags = Array.isArray(obj.sector_tags) && obj.sector_tags.length > 0
        ? obj.sector_tags
        : inferSectorTags(`${rawCompany} ${obj.business_at_invest_time ?? ''}`)

      // 1) Portfolio holding seed
      holdings.push({
        investor: invSlug,
        investorName: invName,
        region,
        vehicle: (obj.vehicle || invSpec?.vehicles[0] || invName).trim(),
        company: companyDisplay,
        companyNorm,
        website: null,
        businessSummary: (obj.business_at_invest_time || '').trim(),
        sectorTags,
        status,
        sourceTier: tier,
        sources,
        firstSeenAt: (obj.first_seen_at || roundDate).slice(0, 10),
        lastSeenAt: (obj.last_updated_at || obj.first_seen_at || roundDate).slice(0, 10),
      })

      // 2) Valuation extraction (structured fields first, then notes/source title/business text)
      const valFromText = extractValuationFromText(
        `${obj.notes ?? ''} ${obj.business_at_invest_time ?? ''} ${sources.map((s) => s.title).join(' ')}`,
      )
      const postMoneyValUsdM =
        typeof obj.post_money_val_usd_m === 'number' && Number.isFinite(obj.post_money_val_usd_m)
          ? roundNum(obj.post_money_val_usd_m, 2)
          : valFromText.postMoneyValUsdM
      const preMoneyValUsdM =
        typeof obj.pre_money_val_usd_m === 'number' && Number.isFinite(obj.pre_money_val_usd_m)
          ? roundNum(obj.pre_money_val_usd_m, 2)
          : valFromText.preMoneyValUsdM
      const roundTotalUsdM =
        typeof obj.amount_total_usd_m === 'number' && Number.isFinite(obj.amount_total_usd_m)
          ? roundNum(obj.amount_total_usd_m, 2)
          : null

      const checkInfo = buildCheckSizeDisclosure({
        role,
        investorAmountUsdM: obj.investor_amount_usd_m,
        investorAmountRange: obj.investor_amount_range,
        roundTotalUsdM,
      })

      const entryValuationUsdM = postMoneyValUsdM ?? preMoneyValUsdM ?? null
      const participant: FundingParticipant = {
        investor: invSlug,
        investorName: invName,
        vehicle: (obj.vehicle || invSpec?.vehicles[0] || invName).trim(),
        role,
        checkSizeUsdM: checkInfo.checkSizeUsdM,
        checkSizeDisclosure: checkInfo.checkSizeDisclosure,
        checkSizeLabel: checkInfo.checkSizeLabel,
        entryValuationUsdM,
        confidence: tier,
        sources,
      }

      // 3) Merge into multi-investor funding round by (companyNorm, roundDate, roundStageNorm)
      const roundKey = `${companyNorm}:${roundDate}:${roundStageNorm}`
      const existingRound = roundsByKey.get(roundKey)
      if (!existingRound) {
        const hasVal = postMoneyValUsdM !== null || preMoneyValUsdM !== null
        roundsByKey.set(roundKey, {
          recordKey: roundKey,
          company: companyDisplay,
          companyNorm,
          region,
          roundDate,
          roundStage,
          roundStageNorm,
          roundTotalUsdM,
          roundTotalOriginal: obj.amount_total_original ?? null,
          postMoneyValUsdM,
          preMoneyValUsdM,
          valuationTier: hasVal ? tier : 'undisclosed',
          valuationNote: hasVal
            ? valFromText.snippet ||
              (postMoneyValUsdM !== null
                ? `投后估值 ${formatUsdMillions(postMoneyValUsdM)}`
                : `投前估值 ${formatUsdMillions(preMoneyValUsdM!)}`)
            : UNDISCLOSED_ZH,
          businessSummary: (obj.business_at_invest_time || '').trim(),
          sectorTags: [...new Set(sectorTags)],
          status,
          participants: [participant],
        })
      } else {
        // Merge round-level fields & add participant if not already present
        if (existingRound.roundTotalUsdM === null && roundTotalUsdM !== null) {
          existingRound.roundTotalUsdM = roundTotalUsdM
        }
        if (!existingRound.roundTotalOriginal && obj.amount_total_original) {
          existingRound.roundTotalOriginal = obj.amount_total_original
        }
        if (existingRound.postMoneyValUsdM === null && postMoneyValUsdM !== null) {
          existingRound.postMoneyValUsdM = postMoneyValUsdM
          existingRound.valuationTier = tier
          existingRound.valuationNote =
            valFromText.snippet || `投后估值 ${formatUsdMillions(postMoneyValUsdM)}`
        }
        if (existingRound.preMoneyValUsdM === null && preMoneyValUsdM !== null) {
          existingRound.preMoneyValUsdM = preMoneyValUsdM
          if (existingRound.valuationTier === 'undisclosed') {
            existingRound.valuationTier = tier
            existingRound.valuationNote =
              valFromText.snippet || `投前估值 ${formatUsdMillions(preMoneyValUsdM)}`
          }
        }
        existingRound.sectorTags = [...new Set([...existingRound.sectorTags, ...sectorTags])]
        if (!existingRound.businessSummary && obj.business_at_invest_time) {
          existingRound.businessSummary = obj.business_at_invest_time.trim()
        }
        const dupIdx = existingRound.participants.findIndex((p) => p.investor === participant.investor)
        if (dupIdx === -1) {
          existingRound.participants.push(participant)
        } else {
          // Upgrade check size if new entry has exact disclosure
          const prevP = existingRound.participants[dupIdx]!
          if (
            prevP.checkSizeDisclosure !== 'disclosed_exact' &&
            participant.checkSizeDisclosure === 'disclosed_exact'
          ) {
            existingRound.participants[dupIdx] = participant
          }
        }
        // Propagate discovered round valuation back to participants missing entryValuationUsdM
        const resolvedVal = existingRound.postMoneyValUsdM ?? existingRound.preMoneyValUsdM
        if (resolvedVal !== null) {
          for (const p of existingRound.participants) {
            if (p.entryValuationUsdM === null) p.entryValuationUsdM = resolvedVal
          }
        }
      }

      // 4) Verified valuation & operating metrics (strictly requires sourceUrl!)
      if (primarySource) {
        if (postMoneyValUsdM !== null && postMoneyValUsdM > 0) {
          const mKey = `${companyNorm}:valuation:${roundDate}`
          if (!metricsByKey.has(mKey)) {
            const useB = postMoneyValUsdM >= 1000
            metricsByKey.set(mKey, {
              recordKey: mKey,
              company: companyDisplay,
              companyNorm,
              metricType: 'valuation',
              value: useB ? roundNum(postMoneyValUsdM / 1000, 3) : roundNum(postMoneyValUsdM, 2),
              unit: useB ? 'USD_B' : 'USD_M',
              displayValue: formatUsdMillions(postMoneyValUsdM),
              asOfPeriod: roundDate,
              sourceUrl: primarySource.url,
              sourceTier: tier,
              quoteSummary:
                valFromText.snippet ||
                `${roundStage} post-money valuation ${formatUsdMillions(postMoneyValUsdM)}`,
            })
          }
        }

        const opMetrics = extractOperatingMetricsFromText({
          company: companyDisplay,
          companyNorm,
          text: `${obj.business_at_invest_time ?? ''} ${obj.notes ?? ''}`,
          asOfPeriod: roundDate,
          sourceUrl: primarySource.url,
          sourceTier: tier,
        })
        for (const m of opMetrics) {
          if (!metricsByKey.has(m.recordKey)) metricsByKey.set(m.recordKey, m)
        }
      }
    }
  }

  return {
    rawDealsByInvestor,
    holdings,
    rounds: [...roundsByKey.values()],
    metrics: [...metricsByKey.values()],
    filesRead,
    warnings,
  }
}

// ── 3. SEC EDGAR Parsers (13F-HR XML, XBRL CompanyFacts, Form D XML) ────────────

function extractXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tag}>`, 'i')
  const m = re.exec(block)
  return m ? decodeHtmlEntities(m[1]!) : ''
}

/**
 * Parse a SEC Form 13F-HR XML information table into aggregated holdings sorted by USD value desc.
 *
 * Note on SEC 13F `<value>` unit:
 * Effective January 3, 2023, SEC Form 13F XML reports `<value>` in nearest whole USD dollars
 * (pre-2023 filings reported in $1,000s). We check `reportDate < '2023-01-01'` to scale
 * legacy $K filings by 1,000 while treating 2023+ filings as exact USD.
 */
export function parseSec13fXml(
  xmlText: string,
  meta: {
    investor: string
    investorName: string
    cik: string
    form: string
    accession: string
    filingDate: string
    reportDate: string
    filingUrl: string
  },
  maxHoldings = 30,
): Sec13fFilingSummary {
  const blockRe = /<(?:[a-zA-Z0-9_-]+:)?infoTable\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?infoTable>/gi
  const valueMultiplier = meta.reportDate && meta.reportDate < '2023-01-01' ? 1000 : 1
  const agg = new Map<string, Sec13fHolding>()

  let match: RegExpExecArray | null
  while ((match = blockRe.exec(xmlText)) !== null) {
    const blk = match[1]!
    const issuerRaw = extractXmlTag(blk, 'nameOfIssuer')
    if (!issuerRaw) continue
    const titleOfClass = extractXmlTag(blk, 'titleOfClass')
    const cusip = extractXmlTag(blk, 'cusip')
    const putCall = extractXmlTag(blk, 'putCall') || null
    const valRaw = Number(extractXmlTag(blk, 'value').replace(/,/g, ''))
    const shsRaw = Number(extractXmlTag(blk, 'sshPrnamt').replace(/,/g, ''))
    const valueUsd = Number.isFinite(valRaw) && valRaw > 0 ? Math.round(valRaw * valueMultiplier) : 0
    const shares = Number.isFinite(shsRaw) && shsRaw > 0 ? Math.round(shsRaw) : 0
    const key = `${cusip || issuerRaw.toUpperCase()}|${putCall ?? ''}`
    const prev = agg.get(key)
    if (!prev) {
      const displayIssuer = putCall ? `${issuerRaw} (${putCall})` : issuerRaw
      agg.set(key, {
        issuer: displayIssuer,
        companyNorm: normalizeCompanyName(issuerRaw),
        titleOfClass,
        cusip,
        putCall,
        valueUsd,
        valueUsdM: roundNum(valueUsd / 1e6, 2),
        shares,
      })
    } else {
      prev.valueUsd += valueUsd
      prev.valueUsdM = roundNum(prev.valueUsd / 1e6, 2)
      prev.shares += shares
    }
  }

  const allSorted = [...agg.values()].sort((a, b) => b.valueUsd - a.valueUsd)
  const totalValueUsd = allSorted.reduce((s, h) => s + h.valueUsd, 0)
  const keepLimit = allSorted.length <= 50 ? allSorted.length : maxHoldings

  return {
    investor: meta.investor,
    investorName: meta.investorName,
    cik: meta.cik,
    form: meta.form,
    accession: meta.accession,
    filingDate: meta.filingDate,
    reportDate: meta.reportDate,
    filingUrl: meta.filingUrl,
    totalValueUsd,
    totalValueUsdM: roundNum(totalValueUsd / 1e6, 2),
    totalPositions: allSorted.length,
    holdings: allSorted.slice(0, keepLimit),
  }
}

export const XBRL_EQUITY_TAGS = [
  {
    shortKey: 'non_marketable',
    tag: 'EquitySecuritiesWithoutReadilyDeterminableFairValueAmount',
    label: '非上市股权账面价值',
  },
  {
    shortKey: 'equity_method',
    tag: 'EquityMethodInvestments',
    label: '权益法投资',
  },
  {
    shortKey: 'marketable',
    tag: 'EquitySecuritiesFvNi',
    label: '公开股权证券 (FV-NI)',
  },
  {
    shortKey: 'upward_adj',
    tag: 'EquitySecuritiesWithoutReadilyDeterminableFairValueUpwardPriceAdjustmentCumulativeAmount',
    label: '非上市股权累计向上重估',
  },
] as const

/**
 * Parse SEC XBRL `companyfacts` JSON for strategic/non-marketable equity balances
 * across the latest 4-8 quarters with QoQ and YoY deltas.
 */
export function parseSecXbrlCompanyFacts(
  factsPayload: unknown,
  meta: { investor: string; investorName: string; cik: string },
  minEndDate = '2024-01-01',
  maxQuarters = 8,
): SecXbrlSummary {
  const usGaap = (
    (factsPayload as { facts?: { 'us-gaap'?: Record<string, unknown> } } | null)?.facts?.[
      'us-gaap'
    ] ?? {}
  ) as Record<string, { units?: { USD?: Array<Record<string, unknown>> } }>

  const metrics: Record<string, SecXbrlQuarterPoint[]> = {}

  for (const spec of XBRL_EQUITY_TAGS) {
    const units = usGaap[spec.tag]?.units?.USD
    if (!Array.isArray(units) || units.length === 0) continue

    const byEnd = new Map<string, { end: string; filed: string; form: string; valUsd: number }>()
    for (const u of units) {
      const end = typeof u.end === 'string' ? u.end : ''
      const filed = typeof u.filed === 'string' ? u.filed : ''
      const form = typeof u.form === 'string' ? u.form : ''
      const val = Number(u.val)
      if (!end || end < minEndDate || !Number.isFinite(val)) continue
      const prev = byEnd.get(end)
      if (!prev || filed >= prev.filed) {
        byEnd.set(end, { end, filed, form, valUsd: val })
      }
    }

    const sorted = [...byEnd.values()].sort((a, b) => a.end.localeCompare(b.end)).slice(-maxQuarters)
    if (sorted.length === 0) continue

    const series: SecXbrlQuarterPoint[] = sorted.map((pt, idx) => {
      const valUsdM = roundNum(pt.valUsd / 1e6, 2)
      const valUsdB = roundNum(pt.valUsd / 1e9, 2)
      const prevQ = idx > 0 ? sorted[idx - 1]! : null
      const qoqDeltaUsdM = prevQ ? roundNum((pt.valUsd - prevQ.valUsd) / 1e6, 2) : null
      const qoqDeltaPct =
        prevQ && prevQ.valUsd > 0 ? roundNum(((pt.valUsd - prevQ.valUsd) / prevQ.valUsd) * 100, 1) : null

      // Find closest YoY point (roughly 330-400 days prior)
      const ptMs = Date.parse(`${pt.end}T00:00:00Z`)
      let prevY: { valUsd: number } | null = null
      if (Number.isFinite(ptMs)) {
        for (let j = idx - 1; j >= 0; j -= 1) {
          const jMs = Date.parse(`${sorted[j]!.end}T00:00:00Z`)
          const diffDays = (ptMs - jMs) / 86_400_000
          if (diffDays >= 330 && diffDays <= 400) {
            prevY = sorted[j]!
            break
          }
        }
      }
      const yoyDeltaUsdM = prevY ? roundNum((pt.valUsd - prevY.valUsd) / 1e6, 2) : null
      const yoyDeltaPct =
        prevY && prevY.valUsd > 0 ? roundNum(((pt.valUsd - prevY.valUsd) / prevY.valUsd) * 100, 1) : null

      return {
        end: pt.end,
        filed: pt.filed,
        form: pt.form,
        valUsd: pt.valUsd,
        valUsdM,
        valUsdB,
        qoqDeltaUsdM,
        qoqDeltaPct,
        yoyDeltaUsdM,
        yoyDeltaPct,
      }
    })

    metrics[spec.shortKey] = series
  }

  return {
    investor: meta.investor,
    investorName: meta.investorName,
    cik: meta.cik,
    metrics,
  }
}

const FORM_D_NOISE_RE =
  /\b(real estate|reit|properties|property|residential|apartments?|multifamily|oil|gas|coal|mining|banking|mortgage|credit fund|lending|biotech|biotechnology|pharma|pharmaceuticals?|therapeutics?|dst|delaware statutory trust|commercial|hospitality|hotel|self[-\s]?storage|agriculture|timber|mineral|royalty)\b/i

const FORM_D_TECH_OR_VC_RE =
  /\b(ai|artificial intelligence|llm|compute|gpu|semiconductor|silicon|chip|photonics|robotics|humanoid|autonom\w*|quantum|data\s*center|datacenter|cloud|cyber|software|sequoia|andreessen|a16z|founders fund|thrive|benchmark|coatue|lightspeed|tiger global|khosla|openai|anthropic|xai|mistral|perplexity|databricks|anduril|coreweave|scale ai|groq|cerebras|anysphere|cursor|sierra|harvey|figure|crusoe|cohere|fireworks|world labs|skild|physical intelligence)\b/i

export function isNoisyFormD(issuerName: string, industryGroup: string): boolean {
  const combined = `${issuerName} ${industryGroup}`
  if (FORM_D_NOISE_RE.test(combined)) return true
  return false
}

export function parseSecFormDXml(
  xmlText: string,
  meta: {
    accession: string
    cik: string
    filingDate: string
    fallbackName?: string
    filingUrl: string
  },
): SecFormDRecord | null {
  const entityName = extractXmlTag(xmlText, 'entityName') || (meta.fallbackName ?? '').trim()
  if (!entityName) return null
  const industryGroup =
    extractXmlTag(xmlText, 'industryGroupType') ||
    extractXmlTag(xmlText, 'investmentFundType') ||
    'Other Technology'

  if (isNoisyFormD(entityName, industryGroup)) return null

  const offRaw = extractXmlTag(xmlText, 'totalOfferingAmount')
  const soldRaw = extractXmlTag(xmlText, 'totalAmountSold')
  const isIndef = offRaw.toLowerCase() === 'indefinite'
  const offVal = Number(offRaw.replace(/,/g, ''))
  const soldVal = Number(soldRaw.replace(/,/g, ''))
  const offeringAmountUsd = Number.isFinite(offVal) && offVal > 0 ? offVal : null
  const amountSoldUsd = Number.isFinite(soldVal) && soldVal > 0 ? soldVal : null
  const maxUsd = Math.max(offeringAmountUsd ?? 0, amountSoldUsd ?? 0)

  const isTechIndustry = /^(other technology|computers|telecommunications)$/i.test(industryGroup.trim())
  const isTechOrVcName = FORM_D_TECH_OR_VC_RE.test(entityName)

  if (!isTechIndustry && !isTechOrVcName) return null
  if (!isIndef && maxUsd < 5_000_000) return null
  if (isIndef && !isTechOrVcName) return null

  const isEquity = extractXmlTag(xmlText, 'isEquityType').toLowerCase() === 'true'
  const isDebt = extractXmlTag(xmlText, 'isDebtType').toLowerCase() === 'true'
  const isPooledFund = extractXmlTag(xmlText, 'isPooledInvestmentFundType').toLowerCase() === 'true'
  const nInvNum = Number(extractXmlTag(xmlText, 'totalNumberAlreadyInvested').replace(/,/g, ''))
  const nInvestors = Number.isFinite(nInvNum) && nInvNum > 0 ? Math.round(nInvNum) : null

  return {
    accession: meta.accession,
    cik: meta.cik,
    filingDate: meta.filingDate,
    issuerName: entityName,
    companyNorm: normalizeCompanyName(entityName),
    industryGroup,
    isEquity,
    isDebt,
    isPooledFund,
    offeringAmountUsd,
    offeringIndefinite: isIndef,
    amountSoldUsd,
    nInvestors,
    filingUrl: meta.filingUrl,
  }
}

// ── 4. Generic RSS / Atom XML Parser ────────────────────────────────────────────

export function parseRssOrAtomXml(xmlText: string, sourceName: string): RssFeedItem[] {
  if (!xmlText || !/(<rss|<feed|<item|<entry)/i.test(xmlText)) return []
  const items: RssFeedItem[] = []
  const blockRe = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi
  let match: RegExpExecArray | null

  while ((match = blockRe.exec(xmlText)) !== null) {
    const blk = match[2]!
    const title = extractXmlTag(blk, 'title')
    let link = extractXmlTag(blk, 'link')
    if (!link) {
      const hrefM = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(blk)
      if (hrefM) link = decodeHtmlEntities(hrefM[1]!)
    }
    const description =
      extractXmlTag(blk, 'description') ||
      extractXmlTag(blk, 'summary') ||
      extractXmlTag(blk, 'content') ||
      ''
    const pubRaw =
      extractXmlTag(blk, 'pubDate') ||
      extractXmlTag(blk, 'published') ||
      extractXmlTag(blk, 'updated') ||
      ''
    let publishedAt = ''
    if (pubRaw) {
      const d = new Date(pubRaw)
      if (Number.isFinite(d.getTime())) {
        publishedAt = d.toISOString().slice(0, 10)
      }
    }
    if (!title || !link || !/^https?:\/\//i.test(link)) continue
    items.push({
      title,
      link,
      description: description.slice(0, 1200),
      publishedAt,
      sourceName,
    })
  }
  return items
}

// ── 5. China L1 (HKEXnews JSON) & L2/L3 Chinese Tech/VC RSS Funding Extractor ──

const HKEX_INVESTMENT_RE =
  /(acquisit|discloseable transaction|major transaction|connected transaction|subscription of|equity investment|joint venture|investment in|capital injection|acquisition of|strategic investment|收购|增资|认购|股权投资|关联交易|须予披露交易|主要交易|合资)/i

export function parseHkexTitleSearchJson(
  rawJson: unknown,
  spec: InvestorSpec,
): HkexAnnouncement[] {
  const payload = rawJson as { result?: unknown } | null
  if (!payload) return []
  let list: unknown[] = []
  if (typeof payload.result === 'string' && payload.result.trim()) {
    try {
      const parsed = JSON.parse(payload.result)
      if (Array.isArray(parsed)) list = parsed
    } catch {
      return []
    }
  } else if (Array.isArray(payload.result)) {
    list = payload.result
  }

  const out: HkexAnnouncement[] = []
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const title = decodeHtmlEntities(String(r.TITLE ?? ''))
    const shortText = decodeHtmlEntities(String(r.SHORT_TEXT ?? ''))
    const fileLink = String(r.FILE_LINK ?? '').trim()
    const dateRaw = String(r.DATE_TIME ?? '').trim()
    if (!title || !fileLink) continue
    if (!HKEX_INVESTMENT_RE.test(`${title} ${shortText}`)) continue

    // Parse HKEX `DD/MM/YYYY HH:MM` -> `YYYY-MM-DD`
    let publishedAt = ''
    const dm = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(dateRaw)
    if (dm) {
      publishedAt = `${dm[3]}-${dm[2]}-${dm[1]}`
    }

    const url = fileLink.startsWith('http')
      ? fileLink
      : `https://www1.hkexnews.hk${fileLink.startsWith('/') ? '' : '/'}${fileLink}`

    out.push({
      investor: spec.slug,
      investorName: spec.name,
      stockCode: spec.hkexStockCode ?? '',
      title,
      publishedAt,
      url,
      category: shortText || 'HKEX Disclosure',
    })
  }
  return out
}

const CN_FUNDING_KEYWORD_RE =
  /(融资|领投|跟投|参投|战略投资|完成.{0,12}(?:天使|种子|Pre-[A-Z]|[A-F]\+?|[A-F][0-9]?)轮|估值|入股|注资|募资)/

const CN_STAGE_RE =
  /(Pre-?[A-F]\+?\d?轮|天使\+?\d?轮|种子轮|战略融资|战略投资|[A-F]\+?\d?轮|Pre-IPO轮?|Series\s*[A-F][0-9]?)/i

const CN_COMPANY_BEFORE_FUNDING_RE =
  /(?:^|[，。；：、！？\s「」『』《》“”"'])([A-Za-z0-9\u4e00-\u9fff]{2,20}?)(?:宣布|近日|正式|日前|近期)?(?:完成|获|获得|获投|拿下|官宣)(?:超|约|近|数)?(?:[0-9一二三四五六七八九十百千万亿两.]+(?:亿|万)?(?:美元|元|人民币)?|数(?:千|百)?(?:万|亿)(?:美元|元|人民币)?|新一轮|首轮|战略|天使|种子|Pre-?[A-F]|[A-F]\+?\d?轮)/

const CN_OFFICIAL_PR_DOMAINS = [
  'antgroup.com',
  'alibabagroup.com',
  'tencent.com',
  'bytedance.com',
  'meituan.com',
  'baidu.com',
  'hongshan.com',
  'hillhouseinvestment.com',
  'qimingvc.com',
  'sourcecodecap.com',
  'hkexnews.hk',
]

function detectCnRole(text: string, investor: InvestorSpec): ParticipantRole {
  for (const alias of investor.aliases) {
    const idx = text.indexOf(alias)
    if (idx === -1) continue
    // Inspect immediate trailing text up to the next clause delimiter first
    const afterFull = text.slice(idx + alias.length, Math.min(text.length, idx + alias.length + 24))
    const afterClause = afterFull.split(/[，。；！？]/)[0] ?? ''
    if (/^(?:与|和|及|、)[^，。；！？]{1,16}(?:联合领投|共同领投|联领)/.test(afterClause)) {
      return 'Co-Lead'
    }
    if (/^[^，。；、！？]{0,8}(?:联合领投|共同领投|联领)/.test(afterClause)) return 'Co-Lead'
    if (/^[^，。；、！？]{0,6}(?:跟投|参投|追投|加注)/.test(afterClause)) return 'Participant'
    if (/^[^，。；、！？]{0,6}领投/.test(afterClause)) return 'Lead'
    if (/^[^，。；、！？]{0,6}(?:战略投资|战略入股|战投)/.test(afterClause)) return 'Strategic'

    // Fallback: check same clause before the investor (e.g. "美团龙珠与腾讯投资联合领投" -> afterClause of 腾讯投资 matches above;
    // also handle "领投方为蚂蚁集团")
    const beforeRaw = text.slice(Math.max(0, idx - 14), idx)
    const beforeClause = beforeRaw.split(/[，。；、！？]/).pop() ?? ''
    if (/(?:联合领投|共同领投)/.test(beforeClause)) return 'Co-Lead'
    if (/领投(?:方为|方|机构)/.test(beforeClause)) return 'Lead'
    if (/(?:战略投资|战略入股)/.test(beforeClause)) return 'Strategic'
  }
  return 'Participant'
}

function detectKnownCompanyInCnText(text: string): { company: string; companyNorm: string } | null {
  // Check canonical China + global AI company aliases first for highest precision
  const priorityNames = [
    '灵波科技',
    '蚂蚁灵波',
    'Robbyant',
    '宇树科技',
    'Unitree',
    '智谱AI',
    '智谱华章',
    '月之暗面',
    'Moonshot',
    'Kimi',
    'MiniMax',
    '稀宇科技',
    '阶跃星辰',
    'StepFun',
    '银河通用',
    'Galbot',
    '智元机器人',
    'Agibot',
    '百川智能',
    '零一万物',
    '深度求索',
    'DeepSeek',
    '千寻智能',
    '星海图',
    '星动纪元',
    '傅利叶智能',
    '逐际动力',
    '松延动力',
    '众擎机器人',
    '它石智航',
    '摩尔线程',
    '壁仞科技',
    '燧原科技',
    '沐曦',
  ]
  for (const name of priorityNames) {
    const isAscii = /^[A-Za-z0-9.\s]+$/.test(name)
    const matched = isAscii
      ? new RegExp(`(?:^|[^a-z0-9])${name.replace('.', '\\.')}(?:$|[^a-z0-9])`, 'i').test(text)
      : text.includes(name)
    if (matched) {
      return {
        company: canonicalCompanyDisplay(name),
        companyNorm: normalizeCompanyName(name),
      }
    }
  }
  return null
}

/**
 * Deterministic funding-event extractor for Chinese tech/VC RSS items.
 * Matches tracked domestic CVCs/VCs + funding keywords, extracts company name,
 * round stage, RMB/USD amount, valuation (if explicitly stated), investor roles,
 * and tags strictly L2 (official PR) or L3 (media report).
 */
export function extractChineseFundingEvents(
  items: RssFeedItem[],
  fallbackDate: string,
  rmbPerUsd: number = DEFAULT_RMB_PER_USD,
): ExtractedCnEvent[] {
  const events: ExtractedCnEvent[] = []
  const seenKeys = new Set<string>()

  for (const item of items) {
    const combined = `${item.title} ${item.description}`.trim()
    if (!CN_FUNDING_KEYWORD_RE.test(combined)) continue

    const investors = matchTrackedInvestorsInText(combined, 'china')
    if (investors.length === 0) continue

    // 1) Identify target company (known high-profile alias first, then regex pattern)
    let target = detectKnownCompanyInCnText(combined)
    if (!target) {
      const m = CN_COMPANY_BEFORE_FUNDING_RE.exec(item.title) ?? CN_COMPANY_BEFORE_FUNDING_RE.exec(combined)
      if (m && m[1]) {
        const candidate = m[1].trim()
        // Reject if extracted token is actually an investor name itself
        const asInvestor = matchTrackedInvestorsInText(candidate, 'china')
        if (asInvestor.length === 0 && candidate.length >= 2) {
          const norm = normalizeCompanyName(candidate)
          if (norm) {
            target = { company: canonicalCompanyDisplay(candidate), companyNorm: norm }
          }
        }
      }
    }
    if (!target) continue

    const stageMatch = CN_STAGE_RE.exec(combined)
    const roundStage = stageMatch ? stageMatch[1]!.trim() : '战略/未披露轮次'
    const roundStageNorm = normalizeRoundStage(roundStage)
    const roundDate = (item.publishedAt || fallbackDate).slice(0, 7) // YYYY-MM for round merging

    const valInfo = extractValuationFromText(combined, rmbPerUsd)
    // Remove valuation clause when parsing round funding amount so valuation isn't mistaken for round total
    const textWithoutVal = valInfo.snippet ? combined.replace(valInfo.snippet, ' ') : combined
    const amtInfo = parseAmountToUsdM(textWithoutVal, rmbPerUsd)

    const isOfficialPr = CN_OFFICIAL_PR_DOMAINS.some((dom) => item.link.toLowerCase().includes(dom))
    const sourceTier: SourceTier = isOfficialPr ? 'L2' : 'L3'

    const key = `${target.companyNorm}:${roundDate}:${roundStageNorm}:${item.link}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)

    events.push({
      company: target.company,
      companyNorm: target.companyNorm,
      roundDate,
      roundStage,
      roundStageNorm,
      roundTotalUsdM: amtInfo?.usdM ?? null,
      roundTotalOriginal: amtInfo?.original ?? null,
      postMoneyValUsdM: valInfo.postMoneyValUsdM,
      investors: investors.map((spec) => ({
        spec,
        role: detectCnRole(combined, spec),
      })),
      sourceTier,
      sourceUrl: item.link,
      sourceTitle: item.title,
      publishedAt: item.publishedAt || fallbackDate,
      quoteSummary: item.title.slice(0, 240),
      sectorTags: inferSectorTags(combined),
    })
  }

  return events
}

/**
 * Parse Lightspeed Sanity CDN JSON (`*[_type == "company"]`) into portfolio holding seeds.
 */
export function parseLightspeedSanityPayload(
  payload: unknown,
  asOfDate: string,
  sourceUrl: string,
): PortfolioHoldingSeed[] {
  const result = (payload as { result?: unknown } | null)?.result
  if (!Array.isArray(result)) return []
  const spec = INVESTOR_BY_SLUG.get('lightspeed')!
  const out: PortfolioHoldingSeed[] = []

  for (const row of result) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    const rawName = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!rawName) continue
    const companyNorm = normalizeCompanyName(rawName)
    if (!companyNorm) continue
    const summary = extractRecordSummary(rec)
    const updated = typeof rec._updatedAt === 'string' ? rec._updatedAt.slice(0, 10) : asOfDate
    out.push({
      investor: spec.slug,
      investorName: spec.name,
      region: 'overseas',
      vehicle: spec.vehicles[0]!,
      company: canonicalCompanyDisplay(rawName),
      companyNorm,
      website: extractRecordWebsite(rec),
      businessSummary: summary,
      sectorTags: inferSectorTags(`${rawName} ${summary}`),
      status: normalizeStatus(typeof rec.status === 'string' ? rec.status : 'active'),
      sourceTier: 'L1',
      sources: [
        {
          url: sourceUrl,
          title: 'Lightspeed Official Portfolio (Sanity API)',
          tier: 'L1',
          publishedAt: updated,
        },
      ],
      firstSeenAt: updated,
      lastSeenAt: updated,
    })
  }
  return out
}

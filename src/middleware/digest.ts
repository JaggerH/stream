import type { KnowledgeMiddlewareStore, StoredRecord } from '../knowledge/index.ts'
import { isPotentialContradictionPair, type ContradictionRecord } from './contradiction.ts'
import { isPlainObject, nonEmptyString, normalizeUrlForIdentity } from './internal.ts'

export interface DailyDigestOptions {
  /** Trailing lookback window in hours. Default `24`. */
  hours?: number
  /** Hard card budget (clamped to `1..12`). Default `8`. */
  limit?: number
  /** Maximum true event age in days (`publishedAt || filingDate || eventDate || firstSeenAt`). Default `14`. */
  maxEventAgeDays?: number
  /** Optional namespace filter for L3 belief contradictions. */
  namespace?: string
  /** Optional custom domain/track keywords for generalist media relevance gating. */
  trackKeywords?: readonly string[]
  /** Optional output format hint (`json` | `markdown`). */
  format?: 'json' | 'markdown'
  /** Optional reference timestamp (ISO) for deterministic runs/tests. */
  nowIso?: string
}

export interface DailyDigestCard {
  id: string
  title: string
  summary: string
  primaryUrl?: string
  primaryDomain?: string
  entity?: string
  sourceSchema: 'intel_events' | 'primary_event_cards' | 'primary_sec_filings'
  primarySourceId: string
  sources: string[]
  campTags: string[]
  credibilityTier?: number
  bridgingMultiplier: number
  isBlindspot: boolean
  isPricingChange: boolean
  onTrack: boolean
  relevanceScore: number
  signalCount: number
  echoCount: number
  mergedCount: number
  score: number
  firstSeenAt: string
  publishedAt?: string
  observedAt: string
  primaryCard?: {
    investor: string
    company: string
    roundAndAmount: string
    instrumentType: string
    plainSummaryZh: string
    supplyChainLayer: string
  }
}

export interface DailyDigestStats {
  rawEventCount: number
  consolidatedEventCount: number
  selectedCount: number
  compressionRatio: number
  windowHours: number
  generatedAt: string
  earliestFirstSeenAt: string | null
}

export interface DailyDigest {
  stats: DailyDigestStats
  cards: DailyDigestCard[]
  blindspotCard: DailyDigestCard | null
  contradictions: ContradictionRecord[]
}

/** Overly broad geo/year/buzzword/publisher tokens excluded from event consolidation similarity. */
export const GENERIC_CONSOLIDATION_TOKENS = new Set([
  'ai', 'artificial', 'intelligence', 'tech', 'technology', 'taiwan', 'china', 'chinese',
  'us', 'usa', 'america', 'american', 'europe', 'european', 'asia', 'asian', 'global',
  'world', 'market', 'markets', 'company', 'companies', 'firm', 'firms', 'industry',
  'business', 'record', 'report', 'reports', 'news', 'says', 'said', 'new', 'latest',
  'update', 'updates', '2023', '2024', '2025', '2026', '2027', '2028', '2029', '2030',
  'credit', 'photo', 'image', 'review', 'weekly', 'daily', 'today', 'first', 'next',
  'big', 'top', 'best', 'plan', 'plans', 'deal', 'deals', 'growth', 'future', 'year',
  'years', 'month', 'months', 'week', 'day', 'days', 'quarter', 'quarterly', 'annual',
  'billion', 'million', 'percent', 'stock', 'stocks', 'share', 'shares', 'ceo', 'chief',
  'group', 'corp', 'inc', 'ltd', 'co', 'data', 'system', 'systems', 'platform', 'service',
  'services', 'product', 'products', 'launch', 'launches', 'launched', 'release', 'releases',
  'released', 'announce', 'announces', 'announced', 'listing', 'listings', 'push', 'sector',
  'sec', 'filing', 'filings', 'form', 'statement', 'changes', 'beneficial', 'ownership',
  'securities', 'foreign', 'issuer',
])

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'it', 'its',
  'this', 'that', 'these', 'those', 'into', 'over', 'after', 'before', 'about', 'new', 'now',
  'report', 'reports', 'says', 'said', 'news', 'update', 'updates', 'announces', 'announced',
  'launches', 'launched', 'releases', 'released', 'via', 'how', 'why', 'what', 'more', 'will',
  'can', 'may', 'out', 'off', 'up', 'down', 'all', 'any', 'one', 'two', 'three', 'see', 'sees',
  ...GENERIC_CONSOLIDATION_TOKENS,
])

/** Default generic industry keywords for AI / semiconductor / cloud / robotics / tech-capital track relevance. */
export const DEFAULT_TRACK_KEYWORDS: readonly string[] = [
  'ai', 'artificial intelligence', 'llm', 'llms', 'model', 'models', 'foundation model',
  'chip', 'chips', 'gpu', 'gpus', 'tpu', 'npu', 'asic', 'semiconductor', 'semiconductors',
  'foundry', 'wafer', 'lithography', 'packaging', 'cowos', 'datacenter', 'data center',
  'hyperscaler', 'cloud', 'compute', 'robotics', 'robot', 'humanoid', 'autonomous', 'quantum',
  'venture', 'vc', 'funding', 'series a', 'series b', 'series c', 'series d', 'seed round',
  'ipo', 'capex', 'earnings', 'revenue', 'guidance', 'sec', '10-k', '10-q', '8-k', 'form d',
  'n-port', '13f', 'filing', 'pricing', 'price cut', 'api', 'inference', 'training',
  'pretraining', 'fine-tuning', 'open-source', 'open source', 'open weights', 'cybersecurity',
  'vulnerability', 'cve', 'silicon', 'photonic', 'photonics', 'optical', 'interconnect',
  'memory', 'hbm', 'dram', 'nand', 'server', 'rack', 'liquid cooling', 'power grid',
  'substation', 'transformer', 'nuclear', 'energy', 'acquisition', 'merger', 'valuation',
  'startup', 'agent', 'agents', 'agentic', 'coding', 'compiler', 'kernel', 'neural',
  'benchmark', 'reasoning', 'multimodal', 'token', 'tokens', 'runtime', 'database',
  'firmware', 'telemetry', 'supply chain', 'export control', 'fab', 'microchip', 'processor',
  'accelerator', 'supercomputer', 'cluster', 'bandwidth', 'fiber', 'software', 'hardware',
  'storage', 'battery', 'batteries', 'semicap', 'eda', 'fintech', 'biotech', 'equity',
  '人工智能', '大模型', '芯片', '算力', '半导体', '融资', '估值', '数据中心', '机器人',
  '财报', '开源', '模型', '光模块', '液冷', '储能', '电网', '核电', '并购', '上市',
  '推理', '训练', '智能体', '具身智能', '自动驾驶', '量子', '晶圆', '代工', '光刻',
  '存储', '服务器', '云计算', '资本开支', '降价', '涨价', '定价',
]

const DEDICATED_VERTICAL_CAMPS = new Set([
  'ai_lab',
  'frontier_labs',
  'supply_chain',
  'primary_vc',
  'primary_capital',
  'regulator_sec',
  'regulatory',
  'hardware',
  'hardware_lab',
  'energy_infra',
  'semiconductor',
  'chip_infra',
  'cloud_infra',
  'robotics',
])

const BARE_SEC_FORM_TITLE_RE =
  /^(?:Form\s+)?(3(?:\/A)?|4(?:\/A)?|5(?:\/A)?|6-K(?:\/A)?|8-K(?:\/A)?|10-K(?:\/A)?|10-Q(?:\/A)?|13F-HR(?:\/A)?|13D(?:\/A)?|13G(?:\/A)?|S-1(?:\/A)?|20-F(?:\/A)?|D(?:\/A)?|SC\s+13[DG](?:\/A)?)(?:\s*[-–:]\s*|\s*$)(.*)$/i

const ROUTINE_SEC_FILING_RE =
  /^(?:\[[^\]]+\]\s*)?(?:Form\s+)?(?:3(?:\/A)?|4(?:\/A)?|5(?:\/A)?|6-K(?:\/A)?|13F-HR\/A|13G(?:\/A)?|SC\s+13G(?:\/A)?)(?:\s*[-–:]|\s|$)/i

const ROUTINE_SEC_PHRASE_RE =
  /\b(?:statement\s+of\s+changes\s+in\s+beneficial\s+ownership|initial\s+statement\s+of\s+beneficial\s+ownership|annual\s+statement\s+of\s+changes\s+in\s+beneficial\s+ownership|report\s+of\s+foreign\s+(?:private\s+)?issuer)\b/i

const RAW_EDGAR_URL_RE = /https?:\/\/(?:www\.)?sec\.gov\/Archives\/edgar\/\S+/i
const EDGAR_ACCESSION_RE = /\b\d{10}-\d{2}-\d{6}\b/
const PHOTO_CREDIT_STUB_RE =
  /^(?:credit|photo|image|source|via|by|illustration|courtesy|file\s+photo|getty|ap\s+photo)\s*[:：\-]/i
const PURE_URL_RE = /^https?:\/\/\S+$/i

export const MIN_SUBSTANTIVE_SUMMARY_CHARS = 30

const PRICING_SIGNAL_RE =
  /\b(?:pricing|price\s+(?:cut|hike|drop|change|increase|update)|api\s+rates?|token\s+pric|subscription\s+tier|cost\s+per\s+million)\b|降价|涨价|定价调整|资费调整/i

const DEFAULT_MAX_EVENT_AGE_DAYS = 14

const NPORT_FILING_RE = /^n[_-]?port/i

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

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const KEYWORD_REGEX_CACHE = new Map<string, RegExp>()

function keywordToRegex(kw: string): RegExp {
  const key = kw.toLowerCase().trim()
  const cached = KEYWORD_REGEX_CACHE.get(key)
  if (cached) return cached
  const isCjk = /[\u4e00-\u9fff]/.test(key)
  const escaped = escapeRegExp(key).replace(/\s+/g, '\\s+')
  // ASCII words use word boundaries (allowing trailing digits for terms like Firmware1 / Telemetry1)
  const re = isCjk
    ? new RegExp(escaped, 'i')
    : key.length <= 4
      ? new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i')
      : new RegExp(`(?<![a-z])${escaped}(?![a-z])`, 'i')
  KEYWORD_REGEX_CACHE.set(key, re)
  return re
}

export interface TrackRelevanceResult {
  onTrack: boolean
  relevanceScore: number
  matchedKeywords: string[]
  isVerticalCamp: boolean
}

/**
 * Score whether a digest card belongs to the tracked AI / semiconductor / cloud / robotics /
 * tech-capital domain. Dedicated vertical camps (`ai_lab`, `supply_chain`, `primary_vc`,
 * `regulator_sec`) naturally pass; generalist media (`wall_street_media`, `skeptical_critic`,
 * untagged outlets) MUST match track keywords to pass.
 */
export function scoreTrackRelevance(
  card: {
    title: string
    summary?: string
    campTags?: readonly string[]
    sourceSchema?: DailyDigestCard['sourceSchema']
    isPricingChange?: boolean
  },
  trackKeywords?: readonly string[],
): TrackRelevanceResult {
  const keywords = trackKeywords && trackKeywords.length > 0 ? trackKeywords : DEFAULT_TRACK_KEYWORDS
  const text = `${card.title} ${card.summary ?? ''}`
  const matchedKeywords: string[] = []
  for (const kw of keywords) {
    const trimmed = kw.trim()
    if (!trimmed) continue
    if (keywordToRegex(trimmed).test(text)) {
      matchedKeywords.push(trimmed)
      if (matchedKeywords.length >= 6) break
    }
  }

  const isPrimarySchema =
    card.sourceSchema === 'primary_event_cards' || card.sourceSchema === 'primary_sec_filings'
  const isVerticalCamp = (card.campTags ?? []).some((c) => DEDICATED_VERTICAL_CAMPS.has(c.trim().toLowerCase()))

  if (isPrimarySchema) {
    return {
      onTrack: true,
      relevanceScore: Math.min(1, Number((0.85 + Math.min(0.15, matchedKeywords.length * 0.05)).toFixed(2))),
      matchedKeywords,
      isVerticalCamp: true,
    }
  }

  if (isVerticalCamp) {
    return {
      onTrack: true,
      relevanceScore: Math.min(1, Number((0.75 + Math.min(0.25, matchedKeywords.length * 0.08)).toFixed(2))),
      matchedKeywords,
      isVerticalCamp: true,
    }
  }

  const onTrack = matchedKeywords.length > 0 || card.isPricingChange === true
  const relevanceScore = onTrack
    ? Math.min(1, Number((0.55 + Math.min(0.45, matchedKeywords.length * 0.15)).toFixed(2)))
    : 0
  return { onTrack, relevanceScore, matchedKeywords, isVerticalCamp: false }
}

/** Boolean convenience wrapper around `scoreTrackRelevance`. */
export function isOnTrackCard(
  card: Parameters<typeof scoreTrackRelevance>[0],
  trackKeywords?: readonly string[],
): boolean {
  return scoreTrackRelevance(card, trackKeywords).onTrack
}

/** Returns true when a card or title represents a routine boilerplate SEC filing (Form 3/4/5/6-K/13F-HR/A/13G). */
export function isRoutineSecFiling(cardOrText: string | { title: string; summary?: string }): boolean {
  const title = typeof cardOrText === 'string' ? cardOrText : cardOrText.title
  const summary = typeof cardOrText === 'string' ? '' : (cardOrText.summary ?? '')
  return (
    ROUTINE_SEC_FILING_RE.test(title.trim()) ||
    ROUTINE_SEC_PHRASE_RE.test(title) ||
    ROUTINE_SEC_PHRASE_RE.test(summary)
  )
}

function isRawEdgarBoilerplate(text: string): boolean {
  const plain = stripHtmlBasic(text)
  if (!plain) return true
  const hasEdgarMarker =
    RAW_EDGAR_URL_RE.test(plain) ||
    EDGAR_ACCESSION_RE.test(plain) ||
    /\bacc[- ]?no\s*:/i.test(plain)
  if (!hasEdgarMarker) return false
  const residual = plain
    .replace(RAW_EDGAR_URL_RE, ' ')
    .replace(EDGAR_ACCESSION_RE, ' ')
    .replace(/\b(?:filed|acc[- ]?no|size|film\s*no|act|file\s*no|cik|items?)\s*[:：]\s*[^\s,;|]+/gi, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:kb|mb|bytes?)\b/gi, ' ')
    .replace(/[\s\-–—|:;,./()[\]]+/g, ' ')
    .trim()
  return residual.length < MIN_SUBSTANTIVE_SUMMARY_CHARS
}

/** Returns true when a summary is empty, a <30-char stub, a photo/credit byline, a bare URL, or raw EDGAR dump. */
export function isStubOrJunkSummary(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return true
  const plain = stripHtmlBasic(raw)
  if (plain.length < MIN_SUBSTANTIVE_SUMMARY_CHARS) return true
  if (PURE_URL_RE.test(plain)) return true
  if (PHOTO_CREDIT_STUB_RE.test(plain)) return true
  if (isRawEdgarBoilerplate(plain)) return true
  if (RAW_EDGAR_URL_RE.test(plain) && plain.replace(RAW_EDGAR_URL_RE, '').trim().length < MIN_SUBSTANTIVE_SUMMARY_CHARS) {
    return true
  }
  return false
}

/** Returns true when a summary is substantive (>= 30 chars, not a photo/credit stub or raw URL/EDGAR dump). */
export function isSubstantiveSummary(raw: string | undefined | null): boolean {
  return !isStubOrJunkSummary(raw)
}

function cleanSecFilerLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let cleaned = stripHtmlBasic(raw)
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned
      .replace(/\s*\((?:filer|issuer|reporting|subject|cik\s*\d+|\d{6,10})\)\s*$/i, '')
      .replace(/\s*[-–|]\s*(?:latest\s+filings?|sec\s+filings?|edgar\s+filings?|filings?)\s*$/i, '')
      .trim()
  }
  if (!cleaned || cleaned.length < 2) return undefined
  const lower = cleaned.toLowerCase()
  if (
    lower === 'sec.gov' ||
    lower === 'sec' ||
    lower === 'edgar' ||
    lower === 'sec filings' ||
    lower === 'latest filings' ||
    lower === 'unknown' ||
    EDGAR_ACCESSION_RE.test(cleaned)
  ) {
    return undefined
  }
  return cleaned
}

function enrichRetroactiveSecTitle(
  rawTitle: string,
  data: Record<string, unknown>,
  primaryUrl: string | undefined,
  primaryDomain: string | undefined,
): { title: string; filerName?: string; formCode?: string; formDesc?: string } {
  const trimmed = rawTitle.trim()
  const match = BARE_SEC_FORM_TITLE_RE.exec(trimmed)
  if (!match) return { title: trimmed }

  const formCode = match[1]!.toUpperCase().replace(/\s+/g, ' ')
  const formDesc = match[2]?.replace(/\s+/g, ' ').trim() ?? ''

  const rawPayload = isPlainObject(data.rawPayload) ? data.rawPayload : undefined
  const entityCandidate = nonEmptyString(data.entity)
  const entityIsDomain =
    entityCandidate && primaryDomain && entityCandidate.toLowerCase().replace(/^www\./, '') === primaryDomain.toLowerCase()

  const candidates = [
    nonEmptyString(data.company),
    nonEmptyString(data.issuer),
    nonEmptyString(data.entityName),
    nonEmptyString(data.filerName),
    nonEmptyString(data.sourceLabel),
    nonEmptyString(data.streamLabel),
    nonEmptyString(rawPayload?.streamLabel),
    !entityIsDomain ? entityCandidate : undefined,
  ]

  let filerName: string | undefined
  for (const c of candidates) {
    const cleaned = cleanSecFilerLabel(c)
    if (cleaned) {
      filerName = cleaned
      break
    }
  }
  if (!filerName && primaryUrl) {
    const cikMatch = /\/Archives\/edgar\/data\/0*(\d+)\//i.exec(primaryUrl)
    if (cikMatch) filerName = `SEC CIK ${cikMatch[1]}`
  }

  const enrichedTitle =
    filerName && !trimmed.toLowerCase().includes(filerName.toLowerCase())
      ? `[${filerName}] ${trimmed}`
      : trimmed

  return {
    title: enrichedTitle,
    ...(filerName ? { filerName } : {}),
    formCode,
    ...(formDesc ? { formDesc } : {}),
  }
}

function isNportRecord(data: Record<string, unknown>): boolean {
  const candidates = [data.filingType, data.filing_type, data.form, data.formType, data.form_type]
  for (const raw of candidates) {
    const s = nonEmptyString(raw)
    if (s && NPORT_FILING_RE.test(s.replace(/\s+/g, '_'))) return true
  }
  return false
}

function pickFirstValidIso(candidates: ReadonlyArray<unknown>): string | undefined {
  for (const raw of candidates) {
    const iso = nonEmptyString(raw)
    if (!iso) continue
    if (parseIsoMs(iso) !== null) return iso
  }
  return undefined
}

function extractTrueEventAt(row: StoredRecord): string | undefined {
  const d = row.data
  return pickFirstValidIso([
    d.publishedAt,
    d.published_at,
    d.filingDate,
    d.filing_date,
    d.filedAt,
    d.filed_at,
    d.eventDate,
    d.event_date,
    d.reportDate,
    d.report_date,
    d.firstSeenAt,
    row.observedAt,
  ])
}

function isWithinMaxEventAge(trueEventAt: string | undefined, nowMs: number, maxEventAgeDays: number): boolean {
  if (!trueEventAt) return true
  const ms = parseIsoMs(trueEventAt)
  if (ms === null) return true
  const maxAgeMs = maxEventAgeDays * 86_400_000
  return nowMs - ms <= maxAgeMs
}

function trimToConciseSentence(raw: string, maxLen = 240): string {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen - 3).trimEnd()}...`
}

function extractSummaryDate(data: Record<string, unknown>, fallbackDate?: string): string | undefined {
  for (const raw of [
    data.publishedAt,
    data.published_at,
    data.filingDate,
    data.filing_date,
    data.filedAt,
    data.filed_at,
    data.eventDate,
    fallbackDate,
    data.firstSeenAt,
  ]) {
    const s = nonEmptyString(raw)
    if (!s) continue
    const isoMatch = /(?:^|[^\d])(20\d{2}-\d{2}-\d{2})(?:[^\d]|$)/.exec(s)
    if (isoMatch) return isoMatch[1]
    const ms = parseIsoMs(s)
    if (ms !== null) return new Date(ms).toISOString().slice(0, 10)
  }
  return undefined
}

function ensureSubstantiveLength(sentence: string, fallbackContext: string): string {
  const cleaned = trimToConciseSentence(sentence)
  if (cleaned.length >= 35) return cleaned
  const padded = `${cleaned.replace(/\.$/, '')} — ${fallbackContext}.`
  return trimToConciseSentence(padded)
}

export function buildGuaranteedSummary(
  data: Record<string, unknown>,
  fallback: {
    title: string
    primaryDomain?: string
    entity?: string
    investor?: string
    company?: string
    roundAndAmount?: string
    form?: string
    formDesc?: string
    publishedAt?: string
    sourceSchema: DailyDigestCard['sourceSchema']
  },
): string {
  let shortCleanSnippet: string | undefined
  for (const raw of [
    data.summary,
    data.plainSummaryZh,
    data.description,
    data.claimText,
    data.evidence,
    data.bodyText,
  ]) {
    const s = nonEmptyString(raw)
    if (!s) continue
    const plain = stripHtmlBasic(s)
    if (!plain) continue
    if (!isStubOrJunkSummary(plain)) {
      return trimToConciseSentence(plain)
    }
    // Preserve a short non-credit, non-URL, non-EDGAR snippet to enrich synthesized fallback if needed
    if (
      !shortCleanSnippet &&
      plain.length >= 10 &&
      !PHOTO_CREDIT_STUB_RE.test(plain) &&
      !PURE_URL_RE.test(plain) &&
      !RAW_EDGAR_URL_RE.test(plain) &&
      !isRawEdgarBoilerplate(plain)
    ) {
      shortCleanSnippet = plain
    }
  }

  const dateStr = extractSummaryDate(data, fallback.publishedAt)
  const datePart = dateStr ? ` on ${dateStr}` : ''

  if (fallback.sourceSchema === 'primary_event_cards') {
    const inv = fallback.investor ?? 'Primary investor'
    const co = fallback.company ?? fallback.title
    const amt = fallback.roundAndAmount && fallback.roundAndAmount !== '未披露' ? ` (${fallback.roundAndAmount})` : ''
    return ensureSubstantiveLength(
      `${inv} backed ${co}${amt}${datePart}.`,
      'tracked via primary capital monitor',
    )
  }
  if (fallback.sourceSchema === 'primary_sec_filings' || fallback.form) {
    const co = fallback.company ?? fallback.entity ?? 'SEC filer'
    const form = fallback.form ? (fallback.form.toLowerCase().startsWith('form') ? fallback.form : `SEC Form ${fallback.form}`) : 'SEC filing'
    const descPart = fallback.formDesc ? ` (${fallback.formDesc})` : ''
    const amt = fallback.roundAndAmount && fallback.roundAndAmount !== '未披露' ? ` (${fallback.roundAndAmount})` : ''
    return ensureSubstantiveLength(
      `${co} submitted ${form}${descPart}${amt}${datePart}.`,
      'regulatory disclosure captured from official filing stream',
    )
  }

  const sourceDisplay = fallback.primaryDomain ?? fallback.entity ?? 'monitored source'
  const snippetPart =
    shortCleanSnippet && !fallback.title.toLowerCase().includes(shortCleanSnippet.toLowerCase())
      ? ` — ${shortCleanSnippet}`
      : ''
  const base = `${fallback.title}${snippetPart} (reported via ${sourceDisplay}${datePart}).`
  return ensureSubstantiveLength(base, `monitored intelligence event from ${sourceDisplay}`)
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

function tokenizeTitle(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '')
    if (tok.length >= 2 && !STOPWORDS.has(tok)) tokens.add(tok)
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

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): { shared: number; jaccard: number } {
  if (a.size === 0 || b.size === 0) return { shared: 0, jaccard: 0 }
  let shared = 0
  for (const tok of a) {
    if (b.has(tok)) shared += 1
  }
  const union = a.size + b.size - shared
  return { shared, jaccard: union > 0 ? shared / union : 0 }
}

function extractHost(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.hostname.toLowerCase().replace(/^www\./, '')
    }
  } catch {
    // ignore
  }
  return undefined
}

function normalizeEntityKey(raw: string | undefined, primaryDomain?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().toLowerCase().replace(/^www\./, '')
  if (!trimmed) return undefined
  // A publisher's domain is NOT an event subject entity; never merge distinct stories just because
  // they came from the same publication domain.
  if (primaryDomain && trimmed === primaryDomain.toLowerCase().replace(/^www\./, '')) return undefined
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(trimmed)) return undefined
  if (GENERIC_CONSOLIDATION_TOKENS.has(trimmed) || STOPWORDS.has(trimmed)) return undefined
  const norm = trimmed.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
  if (norm.length < 3 || GENERIC_CONSOLIDATION_TOKENS.has(norm) || STOPWORDS.has(norm)) return undefined
  return norm
}

interface InternalCandidate {
  id: string
  title: string
  summary: string
  primaryUrl?: string
  normalizedUrl?: string
  primaryDomain?: string
  entity?: string
  normalizedEntity?: string
  sourceSchema: DailyDigestCard['sourceSchema']
  primarySourceId: string
  sources: string[]
  campTags: string[]
  credibilityTier?: number
  bridgingMultiplier: number
  isBlindspot: boolean
  isPricingChange: boolean
  signalCount: number
  echoCount: number
  mergedCount: number
  firstSeenAt: string
  publishedAt?: string
  observedAt: string
  tokens: Set<string>
  primaryCard?: DailyDigestCard['primaryCard']
}

function recordInWindow(record: StoredRecord, cutoffMs: number, nowMs: number, maxEventAgeDays: number): boolean {
  if (record.data.relevant === false) return false
  const trueEventAt = extractTrueEventAt(record)
  if (!isWithinMaxEventAge(trueEventAt, nowMs, maxEventAgeDays)) return false
  const candidates = [
    parseIsoMs(record.observedAt),
    parseIsoMs(record.updatedAt),
    parseIsoMs(record.data.observedAt),
    parseIsoMs(record.data.firstSeenAt),
  ].filter((ms): ms is number => ms !== null)
  if (candidates.length === 0) return false
  return candidates.some((ms) => ms >= cutoffMs && ms <= nowMs)
}

function readWindowRecords(
  store: KnowledgeMiddlewareStore,
  schemaId: DailyDigestCard['sourceSchema'],
  cutoffMs: number,
  nowMs: number,
  maxEventAgeDays: number,
): StoredRecord[] {
  if (!store.schemas.getSchema(schemaId)) return []
  const rows = store.schemas.queryRecords(schemaId, {
    limit: 5000,
    sortDir: 'desc',
  })
  return rows.filter((row) => {
    // Quarterly N-PORT holdings marks belong in primaryCapitalTable, not daily news headlines or blindspots.
    if (schemaId === 'primary_sec_filings' && isNportRecord(row.data)) return false
    return recordInWindow(row, cutoffMs, nowMs, maxEventAgeDays)
  })
}

function toCandidateFromIntelEvent(row: StoredRecord): InternalCandidate {
  const d = row.data
  const rawTitle = nonEmptyString(d.title) ?? row.recordKey
  const primaryUrl = nonEmptyString(d.primaryUrl) ?? nonEmptyString(d.url)
  const normalizedUrl = primaryUrl ? (normalizeUrlForIdentity(primaryUrl) ?? primaryUrl) : undefined
  const primaryDomain = nonEmptyString(d.primaryDomain) ?? extractHost(primaryUrl)
  const secEnriched = enrichRetroactiveSecTitle(rawTitle, d, primaryUrl, primaryDomain)
  const title = secEnriched.title
  const publishedAt = extractTrueEventAt(row)
  const explicitEntity = secEnriched.filerName ?? nonEmptyString(d.company) ?? nonEmptyString(d.entity)
  const entity = explicitEntity ?? primaryDomain
  const summary = buildGuaranteedSummary(d, {
    title,
    ...(primaryDomain ? { primaryDomain } : {}),
    ...(explicitEntity ? { entity: explicitEntity } : {}),
    ...(secEnriched.filerName ? { company: secEnriched.filerName } : {}),
    ...(secEnriched.formCode ? { form: secEnriched.formCode } : {}),
    ...(secEnriched.formDesc ? { formDesc: secEnriched.formDesc } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    sourceSchema: 'intel_events',
  })
  const primarySourceId = nonEmptyString(d.primarySourceId) ?? row.sourceId ?? 'unknown'
  const sources = Array.isArray(d.sources)
    ? d.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [primarySourceId]
  const campTags: string[] = []
  if (nonEmptyString(d.campTag)) campTags.push(nonEmptyString(d.campTag)!)
  if (Array.isArray(d.campTags)) {
    for (const c of d.campTags) {
      const s = nonEmptyString(c)
      if (s && !campTags.includes(s)) campTags.push(s)
    }
  }
  const credibilityTier =
    typeof d.credibilityTier === 'number' && Number.isFinite(d.credibilityTier)
      ? d.credibilityTier
      : undefined
  const bridgingMultiplier =
    typeof d.bridgingMultiplier === 'number' && Number.isFinite(d.bridgingMultiplier)
      ? d.bridgingMultiplier
      : 1
  const signalCount =
    typeof d.signalCount === 'number' && Number.isFinite(d.signalCount) && d.signalCount > 0
      ? d.signalCount
      : 1
  const echoCount =
    typeof d.echoCount === 'number' && Number.isFinite(d.echoCount) && d.echoCount > 0
      ? d.echoCount
      : signalCount
  const observedAt = nonEmptyString(d.observedAt) ?? row.observedAt
  const firstSeenAt =
    pickEarliestIso([d.firstSeenAt, d.observedAt, row.observedAt, row.updatedAt]) ?? observedAt
  const isPricingChange =
    d.isPricingChange === true || PRICING_SIGNAL_RE.test(`${title} ${summary}`)
  const normalizedEntity = normalizeEntityKey(explicitEntity, primaryDomain)

  return {
    id: nonEmptyString(d.clusterId) ?? row.recordKey,
    title,
    summary,
    ...(primaryUrl ? { primaryUrl } : {}),
    ...(normalizedUrl ? { normalizedUrl } : {}),
    ...(primaryDomain ? { primaryDomain } : {}),
    ...(entity ? { entity } : {}),
    ...(normalizedEntity ? { normalizedEntity } : {}),
    sourceSchema: 'intel_events',
    primarySourceId,
    sources: [...new Set(sources)],
    campTags,
    ...(credibilityTier !== undefined ? { credibilityTier } : {}),
    bridgingMultiplier,
    isBlindspot: d.isBlindspot === true,
    isPricingChange,
    signalCount,
    echoCount,
    mergedCount: 1,
    firstSeenAt,
    ...(publishedAt ? { publishedAt } : {}),
    observedAt,
    tokens: tokenizeTitle(title),
  }
}

function toCandidateFromPrimaryCard(row: StoredRecord): InternalCandidate {
  const d = row.data
  const investor = nonEmptyString(d.investor) ?? nonEmptyString(d.sourceMonitorId) ?? 'Primary Monitor'
  const company = nonEmptyString(d.company) ?? row.recordKey
  const roundAndAmount = nonEmptyString(d.roundAndAmount) ?? '未披露'
  const instrumentType = nonEmptyString(d.instrumentType) ?? 'unknown'
  const supplyChainLayer = nonEmptyString(d.supplyChainLayer) ?? 'other'
  const title = `${investor} -> ${company}${roundAndAmount !== '未披露' ? ` (${roundAndAmount})` : ''}`
  const primaryUrl = nonEmptyString(d.companyUrl) ?? nonEmptyString(d.url)
  const normalizedUrl = primaryUrl ? (normalizeUrlForIdentity(primaryUrl) ?? primaryUrl) : undefined
  const primaryDomain = extractHost(primaryUrl)
  const plainSummaryZh = buildGuaranteedSummary(d, {
    title,
    investor,
    company,
    roundAndAmount,
    ...(primaryDomain ? { primaryDomain } : {}),
    sourceSchema: 'primary_event_cards',
  })
  const observedAt = nonEmptyString(d.observedAt) ?? row.observedAt
  const firstSeenAt = pickEarliestIso([d.firstSeenAt, row.observedAt, row.updatedAt]) ?? observedAt
  const publishedAt = extractTrueEventAt(row)
  const primarySourceId = nonEmptyString(d.sourceMonitorId) ?? row.sourceId ?? 'primary_event_cards'

  return {
    id: nonEmptyString(d.cardId) ?? row.recordKey,
    title,
    summary: plainSummaryZh,
    ...(primaryUrl ? { primaryUrl } : {}),
    ...(normalizedUrl ? { normalizedUrl } : {}),
    ...(primaryDomain ? { primaryDomain } : {}),
    entity: company,
    ...(normalizeEntityKey(company) ? { normalizedEntity: normalizeEntityKey(company) } : {}),
    sourceSchema: 'primary_event_cards',
    primarySourceId,
    sources: [primarySourceId],
    campTags: ['primary_capital'],
    credibilityTier: 1,
    bridgingMultiplier: 1,
    isBlindspot: false,
    isPricingChange: false,
    signalCount: 1,
    echoCount: 1,
    mergedCount: 1,
    firstSeenAt,
    ...(publishedAt ? { publishedAt } : {}),
    observedAt,
    tokens: tokenizeTitle(`${company} ${investor} ${plainSummaryZh}`),
    primaryCard: {
      investor,
      company,
      roundAndAmount,
      instrumentType,
      plainSummaryZh,
      supplyChainLayer,
    },
  }
}

function toCandidateFromSecFiling(row: StoredRecord): InternalCandidate {
  const d = row.data
  const company = nonEmptyString(d.company) ?? nonEmptyString(d.issuer) ?? nonEmptyString(d.entityName)
  const form = nonEmptyString(d.form) ?? nonEmptyString(d.formType) ?? nonEmptyString(d.filingType)
  const primaryUrl = nonEmptyString(d.url) ?? nonEmptyString(d.canonicalUrl) ?? nonEmptyString(d.filingUrl)
  const normalizedUrl = primaryUrl ? (normalizeUrlForIdentity(primaryUrl) ?? primaryUrl) : undefined
  const primaryDomain = extractHost(primaryUrl)
  const rawTitle =
    nonEmptyString(d.title) ??
    (company && form ? `${company} ${form} Filing` : company ?? row.recordKey)
  const secEnriched = enrichRetroactiveSecTitle(rawTitle, d, primaryUrl, primaryDomain)
  const title = secEnriched.title
  const resolvedCompany = company ?? secEnriched.filerName
  const roundAndAmount = nonEmptyString(d.roundAndAmount) ?? nonEmptyString(d.amount)
  const publishedAt = extractTrueEventAt(row)
  const summary = buildGuaranteedSummary(d, {
    title,
    ...(resolvedCompany ? { company: resolvedCompany } : {}),
    ...(form ?? secEnriched.formCode ? { form: form ?? secEnriched.formCode } : {}),
    ...(secEnriched.formDesc ? { formDesc: secEnriched.formDesc } : {}),
    ...(roundAndAmount ? { roundAndAmount } : {}),
    ...(primaryDomain ? { primaryDomain } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    sourceSchema: 'primary_sec_filings',
  })
  const observedAt = nonEmptyString(d.observedAt) ?? row.observedAt
  const firstSeenAt =
    pickEarliestIso([d.firstSeenAt, d.filingDate, d.filedAt, row.observedAt, row.updatedAt]) ?? observedAt
  const primarySourceId = nonEmptyString(d.sourceId) ?? row.sourceId ?? 'primary_sec_filings'
  const entity = resolvedCompany ?? primaryDomain
  const normalizedEntity = normalizeEntityKey(resolvedCompany, primaryDomain)

  return {
    id: row.recordKey,
    title,
    summary,
    ...(primaryUrl ? { primaryUrl } : {}),
    ...(normalizedUrl ? { normalizedUrl } : {}),
    ...(primaryDomain ? { primaryDomain } : {}),
    ...(entity ? { entity } : {}),
    ...(normalizedEntity ? { normalizedEntity } : {}),
    sourceSchema: 'primary_sec_filings',
    primarySourceId,
    sources: [primarySourceId],
    campTags: nonEmptyString(d.campTag) ? [nonEmptyString(d.campTag)!] : ['regulatory'],
    credibilityTier: 1,
    bridgingMultiplier: 1,
    isBlindspot: false,
    isPricingChange: PRICING_SIGNAL_RE.test(`${title} ${summary}`),
    signalCount: 1,
    echoCount: 1,
    mergedCount: 1,
    firstSeenAt,
    ...(publishedAt ? { publishedAt } : {}),
    observedAt,
    tokens: tokenizeTitle(title),
  }
}

function schemaPriority(schema: DailyDigestCard['sourceSchema']): number {
  if (schema === 'primary_event_cards') return 3
  if (schema === 'primary_sec_filings') return 2
  return 1
}

function shouldConsolidate(a: InternalCandidate, b: InternalCandidate): boolean {
  if (a.normalizedUrl && b.normalizedUrl && a.normalizedUrl === b.normalizedUrl) {
    return true
  }
  if (isPotentialContradictionPair(a.title, b.title)) {
    return false
  }
  const { shared, jaccard } = jaccardSimilarity(a.tokens, b.tokens)
  if (shared >= 2 && jaccard >= 0.5) return true
  if (
    a.normalizedEntity &&
    b.normalizedEntity &&
    a.normalizedEntity === b.normalizedEntity &&
    ((shared >= 1 && jaccard >= 0.35) || shared >= 2)
  ) {
    return true
  }
  return false
}

function mergeCandidates(target: InternalCandidate, incoming: InternalCandidate): void {
  const preferIncoming =
    schemaPriority(incoming.sourceSchema) > schemaPriority(target.sourceSchema) ||
    (schemaPriority(incoming.sourceSchema) === schemaPriority(target.sourceSchema) &&
      (incoming.credibilityTier ?? 9) < (target.credibilityTier ?? 9))

  if (preferIncoming) {
    target.title = incoming.title
    if (incoming.summary) target.summary = incoming.summary
    if (incoming.primaryUrl) {
      target.primaryUrl = incoming.primaryUrl
      target.normalizedUrl = incoming.normalizedUrl
    }
    if (incoming.primaryDomain) target.primaryDomain = incoming.primaryDomain
    if (incoming.entity) {
      target.entity = incoming.entity
      target.normalizedEntity = incoming.normalizedEntity
    }
    target.sourceSchema = incoming.sourceSchema
    target.primarySourceId = incoming.primarySourceId
    if (incoming.primaryCard) target.primaryCard = incoming.primaryCard
  } else {
    if (!target.summary && incoming.summary) target.summary = incoming.summary
    if (!target.primaryUrl && incoming.primaryUrl) {
      target.primaryUrl = incoming.primaryUrl
      target.normalizedUrl = incoming.normalizedUrl
    }
    if (!target.primaryCard && incoming.primaryCard) target.primaryCard = incoming.primaryCard
  }

  target.firstSeenAt = pickEarliestIso([target.firstSeenAt, incoming.firstSeenAt]) ?? target.firstSeenAt
  target.publishedAt = pickEarliestIso([target.publishedAt, incoming.publishedAt]) ?? target.publishedAt
  if (incoming.observedAt > target.observedAt) target.observedAt = incoming.observedAt
  target.signalCount += incoming.signalCount
  target.echoCount += incoming.echoCount
  target.mergedCount += incoming.mergedCount
  target.isBlindspot = target.isBlindspot || incoming.isBlindspot
  target.isPricingChange = target.isPricingChange || incoming.isPricingChange
  target.bridgingMultiplier = Math.max(target.bridgingMultiplier, incoming.bridgingMultiplier)
  if (incoming.credibilityTier !== undefined) {
    target.credibilityTier =
      target.credibilityTier !== undefined
        ? Math.min(target.credibilityTier, incoming.credibilityTier)
        : incoming.credibilityTier
  }
  for (const s of incoming.sources) {
    if (!target.sources.includes(s)) target.sources.push(s)
  }
  for (const c of incoming.campTags) {
    if (!target.campTags.includes(c)) target.campTags.push(c)
  }
  for (const tok of incoming.tokens) {
    target.tokens.add(tok)
  }
}

function scoreCandidate(candidate: InternalCandidate, cutoffMs: number, windowMs: number): number {
  let score = 0
  if (candidate.sourceSchema === 'primary_event_cards') score += 40
  else if (candidate.sourceSchema === 'primary_sec_filings') score += 38
  if (candidate.isPricingChange) score += 30

  if (candidate.credibilityTier === 1) score += 25
  else if (candidate.credibilityTier === 2) score += 12
  else if (candidate.credibilityTier === 3) score += 4

  if (candidate.bridgingMultiplier > 1) {
    score += Math.min(25, (candidate.bridgingMultiplier - 1) * 15)
  }

  score += Math.min(20, Math.log2(1 + Math.max(1, candidate.echoCount)) * 6)

  const obsMs = parseIsoMs(candidate.observedAt)
  if (obsMs !== null && windowMs > 0) {
    const recencyRatio = Math.min(1, Math.max(0, (obsMs - cutoffMs) / windowMs))
    score += recencyRatio * 10
  }

  return Math.round(score * 100) / 100
}

function queryWindowContradictions(
  store: KnowledgeMiddlewareStore,
  cutoffIso: string,
  nowIso: string,
  namespace: string | undefined,
): ContradictionRecord[] {
  const nsClause = namespace ? 'AND namespace = ?' : ''
  const nsParams = namespace ? [namespace] : []
  const rows = store.db
    .prepare(
      `SELECT id, entity_name, claim_text, recorded_at, last_verified_at, superseded_by, valid_to, metadata_json
         FROM knowledge_beliefs
        WHERE (recorded_at >= ? OR last_verified_at >= ? OR (valid_to IS NOT NULL AND valid_to >= ?))
          AND recorded_at <= ?
          ${nsClause}
        ORDER BY recorded_at DESC
        LIMIT 500`,
    )
    .all(cutoffIso, cutoffIso, cutoffIso, nowIso, ...nsParams) as Array<{
    id: string
    entity_name: string
    claim_text: string
    recorded_at: string
    last_verified_at: string
    superseded_by: string | null
    valid_to: string | null
    metadata_json: string
  }>

  const results: ContradictionRecord[] = []
  const seen = new Set<string>()
  const pushUnique = (rec: ContradictionRecord): void => {
    const key = `${rec.priorBeliefId}->${rec.newBeliefId}`
    if (seen.has(key)) return
    seen.add(key)
    results.push(rec)
  }

  for (const row of rows) {
    // 1. Structured contradiction metadata on newer beliefs
    try {
      const meta = JSON.parse(row.metadata_json) as unknown
      if (isPlainObject(meta)) {
        const list = Array.isArray(meta.contradictions)
          ? meta.contradictions
          : isPlainObject(meta.contradiction)
            ? [meta.contradiction]
            : []
        for (const item of list) {
          if (!isPlainObject(item)) continue
          const priorBeliefId = nonEmptyString(item.priorBeliefId)
          const newBeliefId = nonEmptyString(item.newBeliefId) ?? row.id
          if (!priorBeliefId) continue
          pushUnique({
            priorBeliefId,
            priorClaim: nonEmptyString(item.priorClaim) ?? '',
            priorRecordedAt: nonEmptyString(item.priorRecordedAt) ?? '',
            newBeliefId,
            newClaim: nonEmptyString(item.newClaim) ?? row.claim_text,
            newRecordedAt: nonEmptyString(item.newRecordedAt) ?? row.recorded_at,
            entityName: nonEmptyString(item.entityName) ?? row.entity_name,
            reason: nonEmptyString(item.reason) ?? 'Superseded by contradicting claim',
            confidence:
              typeof item.confidence === 'number' && Number.isFinite(item.confidence)
                ? item.confidence
                : 0.8,
          })
        }
      }
    } catch {
      // ignore malformed metadata JSON
    }

    // 2. Superseded belief link fallback (even when metadata was not explicitly attached)
    if (row.superseded_by) {
      const next = store.beliefs.get(row.superseded_by)
      if (next) {
        const nextMs = parseIsoMs(next.recordedAt)
        const cutoffMs = parseIsoMs(cutoffIso)
        if (nextMs === null || cutoffMs === null || nextMs >= cutoffMs) {
          pushUnique({
            priorBeliefId: row.id,
            priorClaim: row.claim_text,
            priorRecordedAt: row.recorded_at,
            newBeliefId: next.id,
            newClaim: next.claimText,
            newRecordedAt: next.recordedAt,
            entityName: next.entityName || row.entity_name,
            reason: 'Superseded by newer conflicting belief',
            confidence: next.confidence,
          })
        }
      }
    }
  }

  return results
}

/**
 * Build a compressed daily intelligence digest (target >=95% compression ratio on high-volume
 * feeds) with second-pass event consolidation, earliest `firstSeenAt` lead-time preservation,
 * dedicated L4 Blindspot card, and L3 Contradictions list.
 */
export function buildDailyDigest(
  knowledgeStore: KnowledgeMiddlewareStore,
  opts: DailyDigestOptions = {},
): DailyDigest {
  const windowHours =
    typeof opts.hours === 'number' && Number.isFinite(opts.hours) && opts.hours > 0
      ? opts.hours
      : 24
  const rawLimit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.floor(opts.limit)
      : 8
  const limit = Math.min(12, Math.max(1, rawLimit))
  const maxEventAgeDays =
    typeof opts.maxEventAgeDays === 'number' && Number.isFinite(opts.maxEventAgeDays) && opts.maxEventAgeDays > 0
      ? opts.maxEventAgeDays
      : DEFAULT_MAX_EVENT_AGE_DAYS
  const generatedAt = nonEmptyString(opts.nowIso) ?? new Date().toISOString()
  const nowMs = parseIsoMs(generatedAt) ?? Date.now()
  const windowMs = windowHours * 3_600_000
  const cutoffMs = nowMs - windowMs
  const cutoffIso = new Date(cutoffMs).toISOString()

  const intelRows = readWindowRecords(knowledgeStore, 'intel_events', cutoffMs, nowMs, maxEventAgeDays)
  const primaryCardRows = readWindowRecords(knowledgeStore, 'primary_event_cards', cutoffMs, nowMs, maxEventAgeDays)
  const secFilingRows = readWindowRecords(knowledgeStore, 'primary_sec_filings', cutoffMs, nowMs, maxEventAgeDays)

  const rawCandidates: InternalCandidate[] = [
    ...primaryCardRows.map(toCandidateFromPrimaryCard),
    ...secFilingRows.map(toCandidateFromSecFiling),
    ...intelRows.map(toCandidateFromIntelEvent),
  ]

  const rawEventCount = rawCandidates.length

  // Second-pass consolidation across schemas and overlapping event clusters
  const consolidated: InternalCandidate[] = []
  for (const cand of rawCandidates) {
    let merged = false
    for (const group of consolidated) {
      if (shouldConsolidate(group, cand)) {
        mergeCandidates(group, cand)
        merged = true
        break
      }
    }
    if (!merged) {
      consolidated.push(cand)
    }
  }

  const rankedCards: DailyDigestCard[] = consolidated
    .map((c) => {
      const baseScore = scoreCandidate(c, cutoffMs, windowMs)
      const finalSummary =
        nonEmptyString(c.summary) && !isStubOrJunkSummary(c.summary)
          ? c.summary
          : buildGuaranteedSummary(
              {},
              {
                title: c.title,
                ...(c.primaryDomain ? { primaryDomain: c.primaryDomain } : {}),
                ...(c.entity ? { entity: c.entity } : {}),
                ...(c.publishedAt ? { publishedAt: c.publishedAt } : {}),
                sourceSchema: c.sourceSchema,
              },
            )
      const relevance = scoreTrackRelevance(
        {
          title: c.title,
          summary: finalSummary,
          campTags: c.campTags,
          sourceSchema: c.sourceSchema,
          isPricingChange: c.isPricingChange,
        },
        opts.trackKeywords,
      )
      // Heavily penalize off-topic generalist articles so lifestyle/movie/geopolitics essays
      // never crowd out tracked AI/semiconductor/capital stories.
      const adjustedScore = relevance.onTrack
        ? Math.round((baseScore + (relevance.isVerticalCamp ? 6 : 0)) * 100) / 100
        : Math.max(0, Math.round((baseScore - 40) * 100) / 100)
      return {
        id: c.id,
        title: c.title,
        summary: finalSummary,
        ...(c.primaryUrl ? { primaryUrl: c.primaryUrl } : {}),
        ...(c.primaryDomain ? { primaryDomain: c.primaryDomain } : {}),
        ...(c.entity ? { entity: c.entity } : {}),
        sourceSchema: c.sourceSchema,
        primarySourceId: c.primarySourceId,
        sources: c.sources,
        campTags: c.campTags,
        ...(c.credibilityTier !== undefined ? { credibilityTier: c.credibilityTier } : {}),
        bridgingMultiplier: c.bridgingMultiplier,
        isBlindspot: c.isBlindspot,
        isPricingChange: c.isPricingChange,
        onTrack: relevance.onTrack,
        relevanceScore: relevance.relevanceScore,
        signalCount: c.signalCount,
        echoCount: c.echoCount,
        mergedCount: c.mergedCount,
        score: adjustedScore,
        firstSeenAt: c.firstSeenAt,
        ...(c.publishedAt ? { publishedAt: c.publishedAt } : {}),
        observedAt: c.observedAt,
        ...(c.primaryCard ? { primaryCard: c.primaryCard } : {}),
      }
    })
    .sort((a, b) => {
      if (a.onTrack !== b.onTrack) return a.onTrack ? -1 : 1
      if (b.score !== a.score) return b.score - a.score
      return b.observedAt.localeCompare(a.observedAt)
    })

  const onTrackCards = rankedCards.filter((c) => c.onTrack)
  // Hard-filter off-topic generalist essays out of Top K whenever enough on-track candidates exist.
  const cards = (onTrackCards.length >= limit ? onTrackCards : rankedCards).slice(0, limit)

  // Exclude routine boilerplate SEC filings (Form 3/4/5/6-K/13F-HR/A) and stub/URL summaries from blindspotCard.
  const eligibleBlindspots = rankedCards.filter(
    (c) => !isRoutineSecFiling(c) && isSubstantiveSummary(c.summary),
  )
  const blindspotCard =
    eligibleBlindspots.find((c) => c.isBlindspot && c.onTrack) ??
    eligibleBlindspots.find((c) => c.isBlindspot) ??
    eligibleBlindspots.find((c) => c.campTags.length === 1 && c.onTrack) ??
    eligibleBlindspots.find((c) => c.campTags.length === 1) ??
    null

  const contradictions = queryWindowContradictions(
    knowledgeStore,
    cutoffIso,
    generatedAt,
    nonEmptyString(opts.namespace),
  )

  const earliestFirstSeenAt =
    pickEarliestIso(
      (cards.length > 0 ? cards : rankedCards).map((c) => c.firstSeenAt),
    ) ?? null

  const compressionRatio =
    rawEventCount > 0 ? Number((1 - cards.length / rawEventCount).toFixed(4)) : 0

  return {
    stats: {
      rawEventCount,
      consolidatedEventCount: consolidated.length,
      selectedCount: cards.length,
      compressionRatio,
      windowHours,
      generatedAt,
      earliestFirstSeenAt,
    },
    cards,
    blindspotCard,
    contradictions,
  }
}

/** Render a `DailyDigest` into clean Markdown with lead-time timestamps, L4 Blindspot, and L3 Contradictions. */
export function renderDailyDigestMarkdown(digest: DailyDigest): string {
  const { stats, cards, blindspotCard, contradictions } = digest
  const pct = (stats.compressionRatio * 100).toFixed(1)
  const lines: string[] = [
    `# Daily Intelligence Digest (${stats.windowHours}h)`,
    '',
    `- **Generated**: ${stats.generatedAt}`,
    `- **Compression**: ${stats.rawEventCount} raw -> ${stats.consolidatedEventCount} consolidated -> ${stats.selectedCount} selected (${pct}%)`,
    ...(stats.earliestFirstSeenAt
      ? [`- **Earliest firstSeenAt**: ${stats.earliestFirstSeenAt}`]
      : []),
    '',
    `## Top ${cards.length} Incremental Events`,
    '',
  ]

  if (cards.length === 0) {
    lines.push('_No incremental events in this window._', '')
  } else {
    cards.forEach((card, idx) => {
      const linkPart = card.primaryUrl ? ` — ${card.primaryUrl}` : ''
      const badges: string[] = [
        `firstSeenAt: ${card.firstSeenAt}`,
        `echo: ${card.echoCount}`,
      ]
      if (card.credibilityTier !== undefined) badges.push(`tier: T${card.credibilityTier}`)
      if (card.campTags.length > 0) badges.push(`camps: ${card.campTags.join(',')}`)
      if (card.isPricingChange) badges.push('pricing-change')
      lines.push(`${idx + 1}. **${card.title}**${linkPart}`)
      lines.push(`   - ${badges.join(' | ')}`)
      if (card.primaryCard) {
        const pc = card.primaryCard
        lines.push(
          `   - [${pc.supplyChainLayer} / ${pc.instrumentType} / ${pc.roundAndAmount}] ${pc.plainSummaryZh}`,
        )
      } else if (card.summary) {
        lines.push(`   - ${card.summary.slice(0, 260)}`)
      }
    })
    lines.push('')
  }

  lines.push('## L4 Blindspot', '')
  if (blindspotCard) {
    lines.push(
      `- **${blindspotCard.title}** (firstSeenAt: ${blindspotCard.firstSeenAt}, camps: ${
        blindspotCard.campTags.join(', ') || 'single-camp'
      })`,
    )
    if (blindspotCard.summary) {
      lines.push(`  ${blindspotCard.summary.slice(0, 240)}`)
    }
  } else {
    lines.push('_No L4 blindspot detected in this window._')
  }
  lines.push('')

  lines.push('## L3 Contradictions', '')
  if (contradictions.length === 0) {
    lines.push('_No cross-day contradictions detected in this window._')
  } else {
    for (const c of contradictions) {
      lines.push(
        `- **${c.entityName}** (confidence ${c.confidence.toFixed(2)}): "${c.priorClaim}" (${c.priorRecordedAt.slice(0, 10)}) -> "${c.newClaim}" (${c.newRecordedAt.slice(0, 10)})`,
      )
      lines.push(`  - Reason: ${c.reason}`)
    }
  }

  return `${lines.join('\n')}\n`
}

import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KnowledgeMiddlewareStore, type StoredRecord } from '../knowledge/index.ts'
import {
  buildDailyDigest,
  renderDailyDigestMarkdown,
  type DailyDigest,
  type DailyDigestCard,
} from './digest.ts'
import { isPlainObject, nonEmptyString } from './internal.ts'

export interface PrimaryCapitalBetRow {
  date: string
  investor: string
  company: string
  roundAndAmount: string
  instrumentType: string
  supplyChainLayer: string
  plainSummaryZh: string
  sourceSchema: 'primary_event_cards' | 'primary_portfolios' | 'primary_sec_filings'
  url?: string
}

export interface CuratedSourceEntry {
  id: string
  title: string
  xmlUrl: string
  htmlUrl?: string
  adapter?: string
  campTag?: string
  category?: string
}

export interface BuildPinnedExportPackOptions {
  /** Existing open KnowledgeMiddlewareStore (if omitted, opens `<dataDir>/knowledge.db`). */
  knowledge?: KnowledgeMiddlewareStore
  /** Data directory holding `knowledge.db`, `stream.db`, and optional `source-health.json`. */
  dataDir?: string
  /** Optional explicit path to `stream.db`. Defaults to `<dataDir>/stream.db`. */
  streamDbPath?: string
  /** Optional explicit path to `source-health.json`. Defaults to `<dataDir>/source-health.json`. */
  sourceHealthPath?: string
  /** Trailing days for primary-capital table. Default `30`. */
  days?: number
  /** Trailing hours for daily digest. Default `24`. */
  hours?: number
  /** Top-K card limit for daily digest (1..12). Default `8`. */
  limit?: number
  /** Channel ID or label in `stream.db` for curated OPML pack. Default `'default-timeline'`. */
  channel?: string
  /** Optional namespace for L3 contradictions. */
  namespace?: string
  /** Optional minimum USD deal/holding amount filter for primary capital rows. */
  minAmountUsd?: number
  /** Optional reference ISO timestamp for deterministic runs/tests. */
  nowIso?: string
}

export interface PinnedExportPack {
  generatedAt: string
  windowDays: number
  windowHours: number
  channel: string
  primaryCapitalTable: PrimaryCapitalBetRow[]
  dailyDigest: DailyDigest
  curatedSources: CuratedSourceEntry[]
  opml: string
  markdown: string
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'auth_token',
  'api_token',
  'key',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'auth',
  'authorization',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'cookie',
  'session',
  'session_id',
  'jwt',
  'bearer',
  'code',
  'credential',
  'private_key',
])

const SENSITIVE_QUERY_SUFFIX_RE = /(?:_|-)(?:token|key|secret|auth|password|sig|signature|cookie|session)$/i

function isPrivateOrTailscaleHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.ts.net') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host === '::1' ||
    host === '::'
  ) {
    return true
  }

  // IPv6 ULA (fc00::/7 -> fc* / fd*) and link-local (fe80::/10)
  if (host.includes(':')) {
    if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true
    if (host.startsWith('::ffff:')) {
      return isPrivateOrTailscaleHostname(host.slice('::ffff:'.length))
    }
    return false
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!ipv4) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  const c = Number(ipv4[3])
  const d = Number(ipv4[4])
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  // Tailscale / RFC 6598 CGNAT 100.64.0.0/10 (100.64.* - 100.127.*)
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/**
 * Sanitize a public HTTP(S) URL:
 * - Rejects non-HTTP(S), malformed URLs, loopback, RFC1918 private IPs, Tailscale CGNAT IPs,
 *   IPv6 ULA (`fd*`/`fc*`), and internal hostnames (`.local`, `.internal`, `.ts.net`).
 * - Strips userinfo (`user:pass@`) and sensitive query parameters (`token`, `key`, `api_key`,
 *   `secret`, `auth`, etc.).
 */
export function sanitizeUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (isPrivateOrTailscaleHostname(parsed.hostname)) return null

  parsed.username = ''
  parsed.password = ''

  const keysToDelete: string[] = []
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase()
    if (SENSITIVE_QUERY_KEYS.has(lower) || SENSITIVE_QUERY_SUFFIX_RE.test(lower)) {
      keysToDelete.push(key)
    }
  }
  for (const key of keysToDelete) {
    parsed.searchParams.delete(key)
  }

  return parsed.toString()
}

/**
 * Strip secrets, auth tokens, private/Tailscale IPs, internal hostnames, and local filesystem
 * paths from text intended for public posting.
 */
export function sanitizePublicText(text: string): string {
  if (typeof text !== 'string' || !text) return ''

  // 1. Sanitize embedded URLs first so public URLs stay readable with tokens stripped,
  //    while private/Tailscale URLs are completely redacted.
  let out = text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (match) => {
    const trailing = /[.,;:!?]+$/.exec(match)?.[0] ?? ''
    const core = trailing ? match.slice(0, -trailing.length) : match
    const clean = sanitizeUrl(core)
    return clean ? `${clean}${trailing}` : `[redacted-url]${trailing}`
  })

  // 2. Redact known credential & token patterns
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, '[redacted-key]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[redacted-token]')
    .replace(/\b(?:xox[baprs]|whsec)_[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]')
    .replace(
      /\b(token|access_token|api_key|apikey|secret|client_secret|authorization|cookie|password)\s*[:=]\s*([^\s,;'"&]+)/gi,
      '$1=[redacted]',
    )

  // 3. Redact local filesystem paths (Unix home/root/srv and Windows drive paths)
  out = out
    .replace(/(?:\/(?:home|Users)\/[A-Za-z0-9._-]+|\/root|\/srv)(?:\/[^\s"'<>)\],;:]*)*/g, '[redacted-path]')
    .replace(/\b[A-Za-z]:\\(?:Users|Windows|Program Files)[^\s"'<>)\],;:]*/gi, '[redacted-path]')

  // 4. Redact private, loopback, RFC1918, Tailscale CGNAT, and IPv6 ULA addresses
  out = out
    .replace(
      /\b(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\b/g,
      '[redacted-ip]',
    )
    .replace(/\b(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]+\b/gi, '[redacted-ip]')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ts\.net|internal|local)\b/gi, '[redacted-host]')

  return out
}

function escapeXml(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

const NPORT_FILING_RE = /^n[_-]?port/i

function isNportFiling(data: Record<string, unknown>): boolean {
  for (const raw of [data.filingType, data.filing_type, data.form, data.formType, data.form_type]) {
    const s = nonEmptyString(raw)
    if (s && NPORT_FILING_RE.test(s.replace(/\s+/g, '_'))) return true
  }
  return false
}

function normalizeCompanyGroupKey(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/\b(?:inc|incorporated|corp|corporation|llc|ltd|limited|co|company|pbc|lp|holdings|group)\b\.?/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
  return cleaned || raw.trim().toLowerCase()
}

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const compact = /^\$?\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*([kmb])?\b/i.exec(trimmed)
    if (compact) {
      const base = Number(compact[1]!.replace(/,/g, ''))
      if (!Number.isFinite(base)) return null
      const unit = compact[2]?.toLowerCase()
      if (unit === 'b') return base * 1_000_000_000
      if (unit === 'm') return base * 1_000_000
      if (unit === 'k') return base * 1_000
      return base
    }
    const plain = Number(trimmed.replace(/[$,\s]/g, ''))
    return Number.isFinite(plain) ? plain : null
  }
  return null
}

function extractAmountUsd(data: Record<string, unknown>): number | null {
  for (const key of [
    'totalValueUsd',
    'total_value_usd',
    'valueUsd',
    'value_usd',
    'marketValueUsd',
    'amountUsd',
    'amount_usd',
    'valUsd',
    'offeringAmountUsd',
    'totalOfferingAmount',
    'amount',
    'roundAndAmount',
  ]) {
    const val = parseFiniteNumber(data[key])
    if (val !== null && val >= 0) return val
  }
  return null
}

function extractPricePerShare(data: Record<string, unknown>): number | null {
  for (const key of ['pricePerShare', 'price_per_share', 'sharePrice', 'share_price', 'pps', 'markPrice']) {
    const val = parseFiniteNumber(data[key])
    if (val !== null && val > 0) return val
  }
  const valueUsd = extractAmountUsd(data)
  const shares = parseFiniteNumber(data.shares ?? data.totalShares ?? data.balance)
  if (valueUsd !== null && valueUsd > 0 && shares !== null && shares > 0) {
    return valueUsd / shares
  }
  return null
}

function extractNFunds(data: Record<string, unknown>): number | null {
  for (const key of ['nFunds', 'n_funds', 'fundCount', 'fund_count', 'fundsCount']) {
    const val = parseFiniteNumber(data[key])
    if (val !== null && val > 0) return Math.round(val)
  }
  return null
}

function formatUsdCompact(usd: number): string {
  if (usd >= 1_000_000_000) return `$${(usd / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(0)}K`
  return `$${usd.toFixed(0)}`
}

function formatSharePrice(price: number): string {
  return price >= 10 ? price.toFixed(1) : price.toFixed(2)
}

function pickFirstValidIsoDate(candidates: ReadonlyArray<unknown>): string | null {
  for (const raw of candidates) {
    const iso = nonEmptyString(raw)
    if (!iso) continue
    if (parseIsoMs(iso) !== null) return iso
  }
  return null
}

function dateWithinRange(dateIso: string | null, cutoffMs: number, nowMs: number): boolean {
  if (!dateIso) return false
  const ms = parseIsoMs(dateIso)
  return ms !== null && ms >= cutoffMs && ms <= nowMs
}

interface NportQuarterPoint {
  reportDate: string
  filingDate?: string
  firstSeenAt?: string
  companyDisplay: string
  valueUsd: number | null
  pricePerShare: number | null
  nFunds: number | null
  supplyChainLayer?: string
  url?: string
  plainSummaryZh?: string
}

function collectPrimaryCapitalRows(
  knowledge: KnowledgeMiddlewareStore,
  days: number,
  nowMs: number,
  minAmountUsd?: number,
): PrimaryCapitalBetRow[] {
  const cutoffMs = nowMs - days * 86_400_000
  const byKey = new Map<string, PrimaryCapitalBetRow>()

  const passesRelevanceAndAmount = (data: Record<string, unknown>): boolean => {
    if (data.relevant === false) return false
    if (typeof minAmountUsd === 'number' && Number.isFinite(minAmountUsd) && minAmountUsd > 0) {
      const amt = extractAmountUsd(data)
      if (amt !== null && amt < minAmountUsd) return false
    }
    return true
  }

  const byCompanyHighestPrio = new Map<string, number>()

  const upsertRow = (row: PrimaryCapitalBetRow, priority: number): void => {
    const companyKey = normalizeCompanyGroupKey(row.company)
    // Skip lower-priority raw portfolio rows when an enriched primary_event_card already exists
    // for the same normalized company (even if investor label differs from monitorId).
    if (priority === 1 && (byCompanyHighestPrio.get(companyKey) ?? 0) >= 3) {
      return
    }
    const key = `${row.investor.toLowerCase()}::${companyKey}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, row)
      byCompanyHighestPrio.set(companyKey, Math.max(byCompanyHighestPrio.get(companyKey) ?? 0, priority))
      return
    }
    const existingPrio =
      existing.sourceSchema === 'primary_event_cards'
        ? 3
        : existing.sourceSchema === 'primary_sec_filings'
          ? 2
          : 1
    if (priority > existingPrio) {
      byKey.set(key, {
        ...row,
        date: row.date < existing.date ? row.date : existing.date,
      })
      byCompanyHighestPrio.set(companyKey, Math.max(byCompanyHighestPrio.get(companyKey) ?? 0, priority))
    }
  }

  // 1. primary_event_cards (richest 5-field cards)
  if (knowledge.schemas.getSchema('primary_event_cards')) {
    const rows = knowledge.schemas.queryRecords('primary_event_cards', { limit: 2000, sortDir: 'desc' })
    for (const r of rows) {
      const d = r.data
      if (!passesRelevanceAndAmount(d)) continue
      const realDate = pickFirstValidIsoDate([
        d.eventDate,
        d.event_date,
        d.filingDate,
        d.filing_date,
        d.publishedAt,
        d.published_at,
        d.firstSeenAt,
        d.observedAt,
        r.observedAt,
      ])
      if (!dateWithinRange(realDate, cutoffMs, nowMs)) continue
      const cleanUrl = nonEmptyString(d.companyUrl) ? sanitizeUrl(String(d.companyUrl)) : null
      const investor = sanitizePublicText(nonEmptyString(d.investor) ?? nonEmptyString(d.sourceMonitorId) ?? 'Monitor')
      const company = sanitizePublicText(nonEmptyString(d.company) ?? r.recordKey)
      const roundAndAmount = sanitizePublicText(nonEmptyString(d.roundAndAmount) ?? '未披露')
      const plainSummaryZh = sanitizePublicText(
        nonEmptyString(d.plainSummaryZh) ?? nonEmptyString(d.evidence) ?? `${investor} backed ${company}.`,
      )
      upsertRow(
        {
          date: realDate!.slice(0, 10),
          investor,
          company,
          roundAndAmount,
          instrumentType: sanitizePublicText(nonEmptyString(d.instrumentType) ?? 'unknown'),
          supplyChainLayer: sanitizePublicText(nonEmptyString(d.supplyChainLayer) ?? 'other'),
          plainSummaryZh,
          sourceSchema: 'primary_event_cards',
          ...(cleanUrl ? { url: cleanUrl } : {}),
        },
        3,
      )
    }
  }

  // 2. primary_sec_filings (separate quarterly N-PORT consolidation vs discrete filings like Form D)
  if (knowledge.schemas.getSchema('primary_sec_filings')) {
    const rows = knowledge.schemas.queryRecords('primary_sec_filings', { limit: 2000, sortDir: 'desc' })
    const nportByCompany = new Map<string, NportQuarterPoint[]>()

    for (const r of rows) {
      const d = r.data
      if (!passesRelevanceAndAmount(d)) continue
      const rawUrl = nonEmptyString(d.url) ?? nonEmptyString(d.canonicalUrl) ?? nonEmptyString(d.filingUrl)
      const cleanUrl = rawUrl ? sanitizeUrl(rawUrl) : null

      if (isNportFiling(d)) {
        const companyDisplay = sanitizePublicText(
          nonEmptyString(d.issuer_norm) ??
            nonEmptyString(d.issuerNorm) ??
            nonEmptyString(d.company) ??
            nonEmptyString(d.issuer) ??
            nonEmptyString(d.entityName) ??
            nonEmptyString(d.entity_name) ??
            nonEmptyString(d.title) ??
            r.recordKey,
        )
        const groupKey = normalizeCompanyGroupKey(
          nonEmptyString(d.issuer_norm) ?? nonEmptyString(d.issuerNorm) ?? companyDisplay,
        )
        const reportDate = pickFirstValidIsoDate([d.reportDate, d.report_date, d.filingDate, d.filing_date, d.filedAt, d.filed_at, d.firstSeenAt, r.observedAt])
        if (!reportDate) continue
        const filingDate = pickFirstValidIsoDate([d.filingDate, d.filedAt, d.filing_date, d.filed_at]) ?? undefined
        const firstSeenAt = pickFirstValidIsoDate([d.firstSeenAt]) ?? undefined
        const point: NportQuarterPoint = {
          reportDate: reportDate.slice(0, 10),
          ...(filingDate ? { filingDate } : {}),
          ...(firstSeenAt ? { firstSeenAt } : {}),
          companyDisplay,
          valueUsd: extractAmountUsd(d),
          pricePerShare: extractPricePerShare(d),
          nFunds: extractNFunds(d),
          ...(nonEmptyString(d.supplyChainLayer) ? { supplyChainLayer: sanitizePublicText(String(d.supplyChainLayer)) } : {}),
          ...(cleanUrl ? { url: cleanUrl } : {}),
          ...(nonEmptyString(d.plainSummaryZh) ? { plainSummaryZh: sanitizePublicText(String(d.plainSummaryZh)) } : {}),
        }
        const list = nportByCompany.get(groupKey)
        if (list) list.push(point)
        else nportByCompany.set(groupKey, [point])
        continue
      }

      const realDate = pickFirstValidIsoDate([
        d.filingDate,
        d.filing_date,
        d.filedAt,
        d.filed_at,
        d.publishedAt,
        d.published_at,
        d.reportDate,
        d.report_date,
        d.firstSeenAt,
        r.observedAt,
      ])
      if (!dateWithinRange(realDate, cutoffMs, nowMs)) continue
      const company = sanitizePublicText(
        nonEmptyString(d.company) ??
          nonEmptyString(d.companyName) ??
          nonEmptyString(d.company_name) ??
          nonEmptyString(d.issuer) ??
          nonEmptyString(d.issuerName) ??
          nonEmptyString(d.issuer_name) ??
          nonEmptyString(d.entityName) ??
          nonEmptyString(d.entity_name) ??
          nonEmptyString(d.title) ??
          r.recordKey,
      )
      const formLabel = sanitizePublicText(
        nonEmptyString(d.investor) ??
          nonEmptyString(d.form) ??
          nonEmptyString(d.formType) ??
          nonEmptyString(d.form_type) ??
          nonEmptyString(d.filingType) ??
          nonEmptyString(d.filing_type) ??
          'SEC Filing',
      )
      const numericAmt = extractAmountUsd(d)
      const roundAndAmount = sanitizePublicText(
        nonEmptyString(d.roundAndAmount) ??
          nonEmptyString(d.amount) ??
          (numericAmt !== null && numericAmt > 0 ? formatUsdCompact(numericAmt) : '未披露'),
      )
      const plainSummaryZh = sanitizePublicText(
        nonEmptyString(d.plainSummaryZh) ??
          nonEmptyString(d.summary) ??
          nonEmptyString(d.title) ??
          `${company} ${formLabel} (${roundAndAmount}).`,
      )
      upsertRow(
        {
          date: realDate!.slice(0, 10),
          investor: formLabel,
          company,
          roundAndAmount,
          instrumentType: sanitizePublicText(nonEmptyString(d.instrumentType) ?? 'equity'),
          supplyChainLayer: sanitizePublicText(nonEmptyString(d.supplyChainLayer) ?? 'other'),
          plainSummaryZh,
          sourceSchema: 'primary_sec_filings',
          ...(cleanUrl ? { url: cleanUrl } : {}),
        },
        2,
      )
    }

    // Consolidate each company's N-PORT quarters into ONE single row ordered by reportDate ascending
    for (const [groupKey, rawPoints] of nportByCompany.entries()) {
      // Deduplicate same reportDate by keeping the richest/largest holding snapshot
      const byQuarter = new Map<string, NportQuarterPoint>()
      for (const pt of rawPoints) {
        const prev = byQuarter.get(pt.reportDate)
        if (
          !prev ||
          (pt.nFunds ?? 0) > (prev.nFunds ?? 0) ||
          ((pt.nFunds ?? 0) === (prev.nFunds ?? 0) && (pt.valueUsd ?? 0) > (prev.valueUsd ?? 0))
        ) {
          byQuarter.set(pt.reportDate, pt)
        }
      }
      const quarters = [...byQuarter.values()].sort((a, b) => a.reportDate.localeCompare(b.reportDate))
      if (quarters.length === 0) continue
      const latest = quarters[quarters.length - 1]!

      // Include company if its latest filingDate, reportDate, or firstSeenAt is within the lookback window
      const freshnessAnchor = latest.filingDate ?? latest.reportDate ?? latest.firstSeenAt ?? null
      const inRange =
        dateWithinRange(freshnessAnchor, cutoffMs, nowMs) ||
        dateWithinRange(latest.reportDate, cutoffMs, nowMs) ||
        (latest.firstSeenAt ? dateWithinRange(latest.firstSeenAt, cutoffMs, nowMs) : false)
      if (!inRange) continue

      const pricedQuarters = quarters.filter((q): q is NportQuarterPoint & { pricePerShare: number } => q.pricePerShare !== null)
      const latestValStr = latest.valueUsd !== null ? formatUsdCompact(latest.valueUsd) : '未披露'

      let qoqStr = ''
      let priceTrailStr = ''
      if (pricedQuarters.length >= 2) {
        const prevPrice = pricedQuarters[pricedQuarters.length - 2]!.pricePerShare
        const currPrice = pricedQuarters[pricedQuarters.length - 1]!.pricePerShare
        const deltaPct = prevPrice > 0 ? ((currPrice - prevPrice) / prevPrice) * 100 : 0
        const sign = deltaPct >= 0 ? '+' : ''
        qoqStr = `${sign}${deltaPct.toFixed(1)}% QoQ`
        priceTrailStr = `${pricedQuarters.map((q) => `$${formatSharePrice(q.pricePerShare)}`).join(' → ')}/sh (${qoqStr})`
      } else if (pricedQuarters.length === 1) {
        priceTrailStr = `$${formatSharePrice(pricedQuarters[0]!.pricePerShare)}/sh`
      }

      const roundAndAmount = priceTrailStr
        ? `N-PORT ${latestValStr} · ${priceTrailStr}`
        : `N-PORT ${latestValStr}`

      const fundsLabel = latest.nFunds ? ` (${latest.nFunds} funds)` : ''
      const investor = `SEC N-PORT${fundsLabel}`
      const summaryParts: string[] = [
        `SEC N-PORT 季度公允价值持仓 ${latestValStr}${latest.nFunds ? `（${latest.nFunds} 只基金持有）` : ''}`,
      ]
      if (priceTrailStr) {
        summaryParts.push(`每股估值 ${priceTrailStr}`)
      } else if (quarters.length >= 2) {
        const prevVal = quarters[quarters.length - 2]!.valueUsd
        if (prevVal && prevVal > 0 && latest.valueUsd !== null) {
          const valDelta = ((latest.valueUsd - prevVal) / prevVal) * 100
          const sign = valDelta >= 0 ? '+' : ''
          summaryParts.push(`季度持仓估值环比 ${sign}${valDelta.toFixed(1)}% QoQ`)
        }
      }
      const plainSummaryZh = sanitizePublicText(`${summaryParts.join('，')}。`)

      byKey.set(`sec-nport::${groupKey}`, {
        date: latest.reportDate,
        investor,
        company: latest.companyDisplay,
        roundAndAmount,
        instrumentType: 'n_port_mark',
        supplyChainLayer: latest.supplyChainLayer ?? 'other',
        plainSummaryZh,
        sourceSchema: 'primary_sec_filings',
        ...(latest.url ? { url: latest.url } : {}),
      })
    }
  }

  // 3. primary_portfolios (raw catalog additions ONLY — exclude baseline dumps and non-addition diffs)
  if (knowledge.schemas.getSchema('primary_portfolios')) {
    const rows = knowledge.schemas.queryRecords('primary_portfolios', { limit: 2000, sortDir: 'desc' })
    for (const r of rows) {
      const d = r.data
      if (!passesRelevanceAndAmount(d)) continue
      if (d.isBaseline === true || d.baseline === true || d.is_baseline === true) continue
      const action = nonEmptyString(d.action)?.toLowerCase()
      if (action !== 'added') continue
      const realDate = pickFirstValidIsoDate([
        d.eventDate,
        d.event_date,
        d.publishedAt,
        d.published_at,
        d.firstSeenAt,
        d.observedAt,
        r.observedAt,
      ])
      if (!dateWithinRange(realDate, cutoffMs, nowMs)) continue
      const rawUrl = nonEmptyString(d.canonicalUrl) ?? nonEmptyString(d.url)
      const cleanUrl = rawUrl ? sanitizeUrl(rawUrl) : null
      const investor = sanitizePublicText(nonEmptyString(d.investor) ?? nonEmptyString(d.monitorId) ?? nonEmptyString(d.sourceId) ?? 'Portfolio')
      const company = sanitizePublicText(nonEmptyString(d.company) ?? nonEmptyString(d.title) ?? nonEmptyString(d.recordKey) ?? r.recordKey)
      upsertRow(
        {
          date: realDate!.slice(0, 10),
          investor,
          company,
          roundAndAmount: sanitizePublicText(nonEmptyString(d.roundAndAmount) ?? '未披露'),
          instrumentType: sanitizePublicText(nonEmptyString(d.instrumentType) ?? 'unknown'),
          supplyChainLayer: sanitizePublicText(nonEmptyString(d.supplyChainLayer) ?? 'other'),
          plainSummaryZh: sanitizePublicText(
            nonEmptyString(d.plainSummaryZh) ??
              nonEmptyString(d.bodyText)?.slice(0, 160) ??
              `${investor} portfolio addition: ${company}.`,
          ),
          sourceSchema: 'primary_portfolios',
          ...(cleanUrl ? { url: cleanUrl } : {}),
        },
        1,
      )
    }
  }

  return [...byKey.values()].sort((a, b) => b.date.localeCompare(a.date) || a.company.localeCompare(b.company))
}

function sanitizeDigestCard(card: DailyDigestCard): DailyDigestCard {
  const cleanUrl = card.primaryUrl ? sanitizeUrl(card.primaryUrl) : null
  return {
    ...card,
    title: sanitizePublicText(card.title),
    summary: sanitizePublicText(card.summary),
    ...(cleanUrl ? { primaryUrl: cleanUrl } : { primaryUrl: undefined }),
    ...(card.entity ? { entity: sanitizePublicText(card.entity) } : {}),
    primarySourceId: sanitizePublicText(card.primarySourceId),
    sources: card.sources.map((s) => sanitizePublicText(s)),
    ...(card.primaryCard
      ? {
          primaryCard: {
            investor: sanitizePublicText(card.primaryCard.investor),
            company: sanitizePublicText(card.primaryCard.company),
            roundAndAmount: sanitizePublicText(card.primaryCard.roundAndAmount),
            instrumentType: sanitizePublicText(card.primaryCard.instrumentType),
            plainSummaryZh: sanitizePublicText(card.primaryCard.plainSummaryZh),
            supplyChainLayer: sanitizePublicText(card.primaryCard.supplyChainLayer),
          },
        }
      : {}),
  }
}

function sanitizeDigest(digest: DailyDigest): DailyDigest {
  return {
    ...digest,
    cards: digest.cards.map(sanitizeDigestCard),
    blindspotCard: digest.blindspotCard ? sanitizeDigestCard(digest.blindspotCard) : null,
    contradictions: digest.contradictions.map((c) => ({
      ...c,
      entityName: sanitizePublicText(c.entityName),
      priorClaim: sanitizePublicText(c.priorClaim),
      newClaim: sanitizePublicText(c.newClaim),
      reason: sanitizePublicText(c.reason),
    })),
  }
}

function loadUnhealthySourceIds(
  sourceHealthPath: string | undefined,
  knowledge: KnowledgeMiddlewareStore | undefined,
): Set<string> {
  const unhealthy = new Set<string>()
  if (sourceHealthPath && existsSync(sourceHealthPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(sourceHealthPath, 'utf8'))
      if (isPlainObject(parsed)) {
        for (const [sourceId, entry] of Object.entries(parsed)) {
          if (!isPlainObject(entry)) continue
          const state = nonEmptyString(entry.state)?.toLowerCase()
          const lastOutcome = nonEmptyString(entry.lastOutcome)?.toLowerCase()
          if (state === 'dead' || state === 'error' || lastOutcome === 'error') {
            unhealthy.add(sourceId)
          }
        }
      }
    } catch {
      // ignore unreadable health file
    }
  }

  if (knowledge) {
    try {
      for (const h of knowledge.intelligence.reputation.listSourceHealth({ status: 'quarantined' })) {
        unhealthy.add(h.sourceId)
      }
    } catch {
      // ignore
    }
  }

  return unhealthy
}

function collectCuratedSources(
  streamDbPath: string | undefined,
  channel: string,
  unhealthySources: ReadonlySet<string>,
): CuratedSourceEntry[] {
  if (!streamDbPath || !existsSync(streamDbPath)) return []

  let db: Database.Database | null = null
  try {
    db = new Database(streamDbPath, { readonly: true, fileMustExist: true })
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    )
    if (!tables.has('streams')) return []

    let allowedStreamIds: Set<string> | null = null
    if (channel && channel !== '*' && channel !== 'all' && tables.has('channels')) {
      const chRows = db.prepare('SELECT id, label, stream_ids FROM channels').all() as Array<{
        id: string
        label?: string
        stream_ids?: string
      }>
      const lowerCh = channel.toLowerCase()
      const matched = chRows.filter(
        (r) => r.id.toLowerCase() === lowerCh || (r.label && r.label.toLowerCase() === lowerCh),
      )
      if (matched.length > 0) {
        allowedStreamIds = new Set<string>()
        for (const row of matched) {
          if (!row.stream_ids) continue
          try {
            const parsed = JSON.parse(row.stream_ids) as unknown
            if (Array.isArray(parsed)) {
              for (const sid of parsed) {
                const s = nonEmptyString(sid)
                if (s) allowedStreamIds.add(s)
              }
            }
          } catch {
            // ignore malformed stream_ids
          }
        }
      } else {
        return []
      }
    }

    const streamCols = new Set(
      (db.prepare('PRAGMA table_info(streams)').all() as Array<{ name: string }>).map((c) => c.name),
    )
    const selectCols = ['id', 'label', 'members', 'options']
    for (const extra of ['enabled', 'health_state', 'status'] as const) {
      if (streamCols.has(extra)) selectCols.push(extra)
    }

    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM streams ORDER BY id ASC`).all() as Array<
      Record<string, unknown>
    >

    const entries: CuratedSourceEntry[] = []
    const seenUrls = new Set<string>()

    for (const row of rows) {
      const id = nonEmptyString(row.id)
      if (!id) continue
      if (allowedStreamIds && !allowedStreamIds.has(id)) continue

      // Check stream-level enabled / health flags
      if (row.enabled === 0 || row.enabled === false) continue
      const rowHealth = (nonEmptyString(row.health_state) ?? nonEmptyString(row.status))?.toLowerCase()
      if (rowHealth === 'error' || rowHealth === 'dead') continue
      if (unhealthySources.has(id)) continue

      let opts: Record<string, unknown> = {}
      if (typeof row.options === 'string' && row.options.trim()) {
        try {
          const parsed = JSON.parse(row.options) as unknown
          if (isPlainObject(parsed)) opts = parsed
        } catch {
          // ignore
        }
      }
      if (opts.enabled === false || opts.disabled === true || opts.paused === true) continue
      const optHealth = (nonEmptyString(opts.healthState) ?? nonEmptyString(opts.health_state) ?? nonEmptyString(opts.status))?.toLowerCase()
      if (optHealth === 'error' || optHealth === 'dead') continue

      const campTag = nonEmptyString(opts.campTag) ?? nonEmptyString(opts.camp_tag)
      const category = nonEmptyString(opts.category) ?? campTag
      const label = sanitizePublicText(nonEmptyString(row.label) ?? id)

      let members: unknown[] = []
      if (typeof row.members === 'string' && row.members.trim()) {
        try {
          const parsed = JSON.parse(row.members) as unknown
          if (Array.isArray(parsed)) members = parsed
        } catch {
          // ignore
        }
      }

      for (const member of members) {
        if (!isPlainObject(member)) continue
        if (member.enabled === false || member.disabled === true) continue
        const sourceId = nonEmptyString(member.source_id) ?? nonEmptyString(member.sourceId)
        if (sourceId && unhealthySources.has(sourceId)) continue

        const params = isPlainObject(member.params) ? member.params : undefined
        const rawUrl = nonEmptyString(params?.url)
        if (!rawUrl) continue

        // Skip any member carrying auth headers/cookies unless URL is purely public; always omit headers/cookies.
        const cleanUrl = sanitizeUrl(rawUrl)
        if (!cleanUrl || seenUrls.has(cleanUrl)) continue
        seenUrls.add(cleanUrl)

        let htmlUrl: string | undefined
        try {
          const parsedUrl = new URL(cleanUrl)
          htmlUrl = `${parsedUrl.protocol}//${parsedUrl.host}`
        } catch {
          htmlUrl = undefined
        }

        entries.push({
          id,
          title: label,
          xmlUrl: cleanUrl,
          ...(htmlUrl ? { htmlUrl } : {}),
          ...(sourceId ? { adapter: sourceId } : {}),
          ...(campTag ? { campTag: sanitizePublicText(campTag) } : {}),
          ...(category ? { category: sanitizePublicText(category) } : {}),
        })
      }
    }

    return entries
  } catch {
    return []
  } finally {
    db?.close()
  }
}

/** Render a curated public source list into valid OPML 2.0 XML. */
export function renderCuratedSourcesOpml(
  sources: ReadonlyArray<CuratedSourceEntry>,
  title = 'Stream Curated Sources',
): string {
  const byCategory = new Map<string, CuratedSourceEntry[]>()
  for (const src of sources) {
    const cat = src.category || 'General'
    const list = byCategory.get(cat)
    if (list) list.push(src)
    else byCategory.set(cat, [src])
  }

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    '  </head>',
    '  <body>',
  ]

  for (const [category, list] of byCategory.entries()) {
    lines.push(`    <outline text="${escapeXml(category)}" title="${escapeXml(category)}">`)
    for (const src of list) {
      const htmlAttr = src.htmlUrl ? ` htmlUrl="${escapeXml(src.htmlUrl)}"` : ''
      lines.push(
        `      <outline type="rss" text="${escapeXml(src.title)}" title="${escapeXml(src.title)}" xmlUrl="${escapeXml(src.xmlUrl)}"${htmlAttr}/>`,
      )
    }
    lines.push('    </outline>')
  }

  lines.push('  </body>', '</opml>', '')
  return lines.join('\n')
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

/** Render the complete sanitized pinned-post export pack as Markdown. */
export function renderPinnedExportPackMarkdown(
  pack: Pick<PinnedExportPack, 'generatedAt' | 'windowDays' | 'windowHours' | 'channel' | 'primaryCapitalTable' | 'dailyDigest' | 'curatedSources'>,
): string {
  const lines: string[] = [
    `# Stream Pinned-Post Intelligence Pack`,
    '',
    `- **Generated**: ${pack.generatedAt}`,
    `- **Primary Capital Window**: trailing ${pack.windowDays} days (${pack.primaryCapitalTable.length} rows)`,
    `- **Daily Digest Window**: trailing ${pack.windowHours} hours (${pack.dailyDigest.stats.selectedCount}/${pack.dailyDigest.stats.rawEventCount}, ${(pack.dailyDigest.stats.compressionRatio * 100).toFixed(1)}% compression)`,
    `- **Curated Sources (${pack.channel})**: ${pack.curatedSources.length} active public feeds`,
    '',
    `## ${pack.windowDays}-Day Primary Capital New-Bets Table`,
    '',
  ]

  if (pack.primaryCapitalTable.length === 0) {
    lines.push('_No primary capital additions recorded in this window._', '')
  } else {
    lines.push('| Date | Investor | Company | Round / Amount | Instrument | Supply Chain Layer | Summary |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const row of pack.primaryCapitalTable) {
      const companyCell = row.url ? `[${mdCell(row.company)}](${row.url})` : mdCell(row.company)
      lines.push(
        `| ${mdCell(row.date)} | ${mdCell(row.investor)} | ${companyCell} | ${mdCell(row.roundAndAmount)} | ${mdCell(row.instrumentType)} | ${mdCell(row.supplyChainLayer)} | ${mdCell(row.plainSummaryZh)} |`,
      )
    }
    lines.push('')
  }

  lines.push(renderDailyDigestMarkdown(pack.dailyDigest).trimEnd(), '')

  lines.push(`## Curated Public Sources (${pack.curatedSources.length})`, '')
  if (pack.curatedSources.length === 0) {
    lines.push('_No active public sources found for this channel._')
  } else {
    for (const src of pack.curatedSources) {
      lines.push(`- **${src.title}**${src.category ? ` [${src.category}]` : ''}: ${src.xmlUrl}`)
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Build a sanitized public-ready export pack containing:
 * 1. Trailing N-day Primary Capital New-Bets Table (JSON + Markdown table)
 * 2. Latest 24h compressed Top 5-8 Daily Digest + L4 Blindspot + L3 Contradictions
 * 3. Curated zero-noise public Source Pack (JSON + valid OPML 2.0 XML)
 */
export function buildPinnedExportPack(opts: BuildPinnedExportPackOptions): PinnedExportPack {
  const days =
    typeof opts.days === 'number' && Number.isFinite(opts.days) && opts.days > 0
      ? Math.floor(opts.days)
      : 30
  const hours =
    typeof opts.hours === 'number' && Number.isFinite(opts.hours) && opts.hours > 0
      ? opts.hours
      : 24
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.min(12, Math.max(1, Math.floor(opts.limit)))
      : 8
  const channel = nonEmptyString(opts.channel) ?? 'default-timeline'
  const generatedAt = nonEmptyString(opts.nowIso) ?? new Date().toISOString()
  const nowMs = parseIsoMs(generatedAt) ?? Date.now()

  const streamDbPath =
    nonEmptyString(opts.streamDbPath) ??
    (opts.dataDir ? join(opts.dataDir, 'stream.db') : undefined)
  const sourceHealthPath =
    nonEmptyString(opts.sourceHealthPath) ??
    (opts.dataDir ? join(opts.dataDir, 'source-health.json') : undefined)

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
    const primaryCapitalTable = knowledge
      ? collectPrimaryCapitalRows(knowledge, days, nowMs, opts.minAmountUsd)
      : []

    const rawDigest: DailyDigest = knowledge
      ? buildDailyDigest(knowledge, {
          hours,
          limit,
          ...(opts.namespace ? { namespace: opts.namespace } : {}),
          nowIso: generatedAt,
        })
      : {
          stats: {
            rawEventCount: 0,
            consolidatedEventCount: 0,
            selectedCount: 0,
            compressionRatio: 0,
            windowHours: hours,
            generatedAt,
            earliestFirstSeenAt: null,
          },
          cards: [],
          blindspotCard: null,
          contradictions: [],
        }

    const dailyDigest = sanitizeDigest(rawDigest)
    const unhealthySources = loadUnhealthySourceIds(sourceHealthPath, knowledge)
    const curatedSources = collectCuratedSources(streamDbPath, channel, unhealthySources)
    const opml = renderCuratedSourcesOpml(curatedSources, `Stream Curated Sources (${channel})`)

    const basePack = {
      generatedAt,
      windowDays: days,
      windowHours: hours,
      channel,
      primaryCapitalTable,
      dailyDigest,
      curatedSources,
    }
    const markdown = renderPinnedExportPackMarkdown(basePack)

    return {
      ...basePack,
      opml,
      markdown,
    }
  } finally {
    ownedDb?.close()
  }
}

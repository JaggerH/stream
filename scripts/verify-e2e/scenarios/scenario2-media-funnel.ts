/**
 * Scenario 2: Self-Media High-Frequency Daily "Verify Primary Source" Funnel (`ai_capital_event`)
 *
 * Exercises real `JaggerH/stream` modules:
 * - `extractArticleFromHtml` + `htmlToMarkdown` + `guardArticleText`
 * - `attributePrimarySource` + `resolveOfficialDomains` (L2 outbound penetration + custom preset)
 * - `computeSignalSeenKey` + `filterUnseenSignals` (UTM dedup ledger)
 * - `validateMergeGroup` + `applyAntiOverMergeGuard` (anti-over-merge vs bilingual duplicate)
 * - `diffCatalogRecords` (ARK ARKK CSV delta)
 * - Minimum-Row Completeness Guard (905 -> 21 portfolio silent truncation detection)
 */
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { extractArticleFromHtml } from '../../../src/content/extract.ts'
import { htmlToMarkdown } from '../../../src/content/article-text.ts'
import { guardArticleText } from '../../../src/content/boilerplate-guard.ts'
import {
  attributePrimarySource,
  resolveOfficialDomains,
  type AttributionSignal,
} from '../../../src/intelligence/attribution.ts'
import {
  applyAntiOverMergeGuard,
  type ClusterableSignal,
} from '../../../src/intelligence/llm-cluster.ts'
import { diffCatalogRecords } from '../../../src/middleware/diff/catalog-diff.ts'
import {
  computeSignalSeenKey,
  filterUnseenSignals,
} from '../../../src/middleware/diff/seen-ledger.ts'
import {
  makeCheck,
  parseRssOrAtomFeed,
  roundMs,
  safeLiveGet,
  type CheckResult,
  type LiveProbeResult,
  type ScenarioResult,
  type VerifySuiteOptions,
} from '../types.ts'

interface Scenario2Fixture {
  articles: {
    nvidiaNewsroom: { url: string; html: string }
    adblockTrap: { url: string; html: string }
    loaderShellTrap: { url: string; html: string }
  }
  capitalGradientCustomDomains: string[]
  attributionClusters: Array<{
    name: string
    expectedReason: string
    expectedPrimaryDomain: string
    signals: AttributionSignal[]
  }>
  seenLedgerBatch: Array<{
    signalId: string
    sourceId: string
    title: string
    canonicalUrl: string
  }>
  antiOverMergeCases: {
    shouldVetoGroup: ClusterableSignal[]
    shouldAllowBilingualGroup: ClusterableSignal[]
  }
  arkkCsvPrevious: string
  arkkCsvCurrent: string
  portfolioTruncation: {
    previousRowCount: number
    truncatedRowCount: number
    minRetentionRatio: number
  }
}

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/scenario2-media-funnel.json', import.meta.url))

export interface CompletenessGuardResult {
  ok: boolean
  truncated: boolean
  previousCount: number
  currentCount: number
  retentionRatio: number
  blockedFalseRemovals: number
  warning?: string
}

/**
 * Minimum-Row Completeness Guard preventing silent upstream truncation
 * (e.g., a16z portfolio page degrading from 905 rows to 21 logo stubs) from
 * emitting hundreds of false removals.
 */
export function evaluateMinimumRowCompleteness(
  previousCount: number,
  currentCount: number,
  minRetentionRatio = 0.5,
): CompletenessGuardResult {
  if (previousCount <= 0) {
    return {
      ok: true,
      truncated: false,
      previousCount,
      currentCount,
      retentionRatio: 1,
      blockedFalseRemovals: 0,
    }
  }
  const retentionRatio = Math.round((currentCount / previousCount) * 10_000) / 10_000
  const truncated = retentionRatio < minRetentionRatio
  const blockedFalseRemovals = truncated ? Math.max(0, previousCount - currentCount) : 0
  return {
    ok: !truncated,
    truncated,
    previousCount,
    currentCount,
    retentionRatio,
    blockedFalseRemovals,
    ...(truncated
      ? {
          warning: `Structural truncation detected: rows dropped ${previousCount} -> ${currentCount} (${(retentionRatio * 100).toFixed(1)}% < ${(minRetentionRatio * 100).toFixed(0)}%); blocked ${blockedFalseRemovals} false removals`,
        }
      : {}),
  }
}

function parseCsvRows(csv: string): Array<Record<string, string>> {
  const lines = csv
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length < 2) return []

  const splitLine = (line: string): string[] => {
    const cells: string[] = []
    let curr = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '"') {
        inQuotes = !inQuotes
      } else if (ch === ',' && !inQuotes) {
        cells.push(curr.trim())
        curr = ''
      } else {
        curr += ch
      }
    }
    cells.push(curr.trim())
    return cells
  }

  const headers = splitLine(lines[0]).map((h) => h.toLowerCase())
  const rows: Array<Record<string, string>> = []
  for (let i = 1; i < lines.length; i++) {
    const vals = splitLine(lines[i])
    if (vals.length < 3 || !vals[2]) continue
    const row: Record<string, string> = {}
    headers.forEach((h, idx) => {
      row[h] = vals[idx] ?? ''
    })
    if (row.ticker || row.company) rows.push(row)
  }
  return rows
}

async function runLiveProbes(timeoutMs: number): Promise<LiveProbeResult[]> {
  const feeds = [
    { name: 'NVIDIA Newsroom RSS', url: 'https://nvidianews.nvidia.com/releases.xml', kind: 'feed' as const },
    { name: 'Microsoft Official Blog RSS', url: 'https://blogs.microsoft.com/feed/', kind: 'feed' as const },
    { name: 'a16z News RSS', url: 'https://www.a16z.news/feed', kind: 'feed' as const },
    { name: 'Sequoia Capital RSS', url: 'https://www.sequoiacap.com/feed', kind: 'feed' as const },
    {
      name: 'ARK ARKK Holdings CSV',
      url: 'https://assets.ark-funds.com/fund-documents/funds-etf-csv/ARK_INNOVATION_ETF_ARKK_HOLDINGS.csv',
      kind: 'csv' as const,
    },
  ]

  const results: LiveProbeResult[] = []
  let topArticleCandidate: { sourceName: string; url: string } | null = null

  for (const target of feeds) {
    const res = await safeLiveGet(target.url, { timeoutMs })
    if (!res.ok) {
      results.push({
        name: target.name,
        url: target.url,
        ok: false,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        error: res.error ?? `HTTP ${res.status}`,
      })
      continue
    }

    if (target.kind === 'feed') {
      const items = parseRssOrAtomFeed(res.text)
      if (!topArticleCandidate && items.length > 0 && /^https?:\/\//i.test(items[0].link)) {
        topArticleCandidate = { sourceName: target.name, url: items[0].link }
      }
      results.push({
        name: target.name,
        url: target.url,
        ok: items.length > 0,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        parsedCount: items.length,
        note: items.length > 0 ? `top="${items[0].title.slice(0, 72)}"` : '0 RSS/Atom entries parsed',
      })
    } else {
      const rows = parseCsvRows(res.text)
      const keyed = rows.map((r) => ({ id: r.ticker || r.company, ...r }))
      const repeatDiff = diffCatalogRecords(keyed, keyed, { ignoreFields: ['date'] })
      const zeroDiff =
        repeatDiff.added.length === 0 &&
        repeatDiff.removed.length === 0 &&
        repeatDiff.updated.length === 0
      results.push({
        name: target.name,
        url: target.url,
        ok: rows.length > 0 && zeroDiff,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        parsedCount: rows.length,
        idempotentZeroDiff: zeroDiff,
        note: `rows=${rows.length}, repeat-diff=${zeroDiff ? '0' : 'NON-ZERO'}`,
      })
    }
  }

  // Real article extraction check on top live entry URL
  if (topArticleCandidate) {
    const page = await safeLiveGet(topArticleCandidate.url, { timeoutMs })
    if (!page.ok) {
      results.push({
        name: `Live Article Extract (${topArticleCandidate.sourceName})`,
        url: topArticleCandidate.url,
        ok: false,
        httpStatus: page.status,
        latencyMs: page.latencyMs,
        error: page.error ?? `HTTP ${page.status}`,
      })
    } else {
      const extracted = extractArticleFromHtml(page.text, topArticleCandidate.url)
      const md = extracted?.html ? htmlToMarkdown(extracted.html) : ''
      const guarded = guardArticleText(md)
      results.push({
        name: `Live Article Extract (${topArticleCandidate.sourceName})`,
        url: topArticleCandidate.url,
        ok: Boolean(extracted) && guarded.ok && guarded.text.length >= 120,
        httpStatus: page.status,
        latencyMs: page.latencyMs,
        parsedCount: guarded.text.length,
        note: extracted
          ? `title="${(extracted.title ?? '').slice(0, 60)}", chars=${guarded.text.length}, guard=${guarded.ok ? 'PASS' : `REJECT(${guarded.reason})`}`
          : 'extractArticleFromHtml returned null',
      })
    }
  }

  return results
}

export async function runScenario2MediaFunnel(opts: VerifySuiteOptions): Promise<ScenarioResult> {
  const start = performance.now()
  const checks: CheckResult[] = []
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Scenario2Fixture

  // 1. Extraction + Boilerplate Guard (clean real article + reject adblock & loader.svg traps)
  const nvdaArticle = extractArticleFromHtml(
    fixture.articles.nvidiaNewsroom.html,
    fixture.articles.nvidiaNewsroom.url,
  )
  const nvdaMd = nvdaArticle?.html ? htmlToMarkdown(nvdaArticle.html) : ''
  const nvdaGuarded = guardArticleText(nvdaMd)
  const adStripped = !/\nAdvertisement\n|^Advertisement$/im.test(nvdaGuarded.text)

  const adblockExtracted = extractArticleFromHtml(
    fixture.articles.adblockTrap.html,
    fixture.articles.adblockTrap.url,
  )
  const adblockText = adblockExtracted?.html
    ? htmlToMarkdown(adblockExtracted.html)
    : 'A required part of this site couldn\'t load. Please disable your ad blocker.'
  const adblockGuarded = guardArticleText(adblockText)

  const loaderExtracted = extractArticleFromHtml(
    fixture.articles.loaderShellTrap.html,
    fixture.articles.loaderShellTrap.url,
  )
  const loaderText = loaderExtracted?.html
    ? htmlToMarkdown(loaderExtracted.html)
    : 'Home\nMarkets\nSign in or register\nloader.svg\nPrivacy Policy\nTerms of Service\n© 2026 Empty News Media. All rights reserved.'
  const loaderGuarded = guardArticleText(loaderText)

  checks.push(
    makeCheck(
      'article_extraction_and_boilerplate_guard',
      Boolean(nvdaArticle) &&
        nvdaGuarded.ok &&
        adStripped &&
        nvdaGuarded.text.includes('Blackwell Ultra') &&
        !adblockGuarded.ok &&
        !loaderGuarded.ok,
      `clean=${nvdaGuarded.ok} (${nvdaGuarded.text.length} chars, adStripped=${adStripped}), adblockRejected=${!adblockGuarded.ok} (${adblockGuarded.reason}), loaderShellRejected=${!loaderGuarded.ok} (${loaderGuarded.reason})`,
      {
        cleanChars: nvdaGuarded.text.length,
        adblockReason: adblockGuarded.reason,
        loaderReason: loaderGuarded.reason,
      },
    ),
  )

  // 2. L2 Outbound Primary Attribution with Capital Gradient custom domain preset
  const resolvedDomains = resolveOfficialDomains({
    presets: ['ai-labs', 'finance-tech'],
    customDomains: fixture.capitalGradientCustomDomains,
  })
  const attributionOutcomes = fixture.attributionClusters.map((cluster) => {
    const res = attributePrimarySource(cluster.signals, {
      presets: ['ai-labs', 'finance-tech'],
      customDomains: fixture.capitalGradientCustomDomains,
    })
    const passed =
      res.reason === cluster.expectedReason &&
      res.resolvedPrimaryDomain === cluster.expectedPrimaryDomain &&
      res.penetratedFromAggregator === true &&
      res.primaryInferred === false
    return {
      name: cluster.name,
      passed,
      reason: res.reason,
      domain: res.resolvedPrimaryDomain,
      penetrated: res.penetratedFromAggregator,
    }
  })

  const attributionPassedCount = attributionOutcomes.filter((o) => o.passed).length
  checks.push(
    makeCheck(
      'l2_outbound_primary_attribution_penetration',
      attributionPassedCount === fixture.attributionClusters.length &&
        resolvedDomains.includes('a16z.news'),
      `${attributionPassedCount}/${fixture.attributionClusters.length} clusters penetrated aggregators -> official_domain/outbound_primary (0 degraded to earliest); domains=${resolvedDomains.length}`,
      { outcomes: attributionOutcomes, resolvedDomainCount: resolvedDomains.length },
    ),
  )

  // 3. Seen-ledger UTM dedup + Anti-Over-Merge guard vs bilingual duplicate merge
  const seenRes = filterUnseenSignals(fixture.seenLedgerBatch, new Set())
  const key1 = computeSignalSeenKey(fixture.seenLedgerBatch[0])
  const key2 = computeSignalSeenKey(fixture.seenLedgerBatch[1])
  const utmDedupOk = key1 === key2 && seenRes.unseen.length === 2 && seenRes.blockedSeenCount === 1

  const guardRes = applyAntiOverMergeGuard([
    fixture.antiOverMergeCases.shouldVetoGroup,
    fixture.antiOverMergeCases.shouldAllowBilingualGroup,
  ])
  const critiqueSplitOk =
    guardRes.vetoedMerges.length === 1 &&
    guardRes.vetoedMerges[0].reason === 'focused_opinion_vs_release_roundup'
  const bilingualMergedOk = guardRes.groups.some(
    (g) => g.length === 2 && g.some((s) => s.signalId === 'b_en') && g.some((s) => s.signalId === 'b_zh'),
  )

  checks.push(
    makeCheck(
      'seen_ledger_utm_dedup_and_anti_over_merge',
      utmDedupOk && critiqueSplitOk && bilingualMergedOk,
      `utmBlocked=${seenRes.blockedSeenCount}, critiqueVetoed=${critiqueSplitOk} (${guardRes.vetoedMerges[0]?.reason ?? 'none'}), bilingualMerged=${bilingualMergedOk}`,
      {
        utmBlocked: seenRes.blockedSeenCount,
        vetoedMerges: guardRes.vetoedMerges.length,
        resultingGroups: guardRes.groups.length,
      },
    ),
  )

  // 4. ARK ARKK CSV delta + Minimum-Row Completeness Guard (905 -> 21 truncation pitfall)
  const arkkPrev = parseCsvRows(fixture.arkkCsvPrevious).map((r) => ({ id: r.ticker, ...r }))
  const arkkCurr = parseCsvRows(fixture.arkkCsvCurrent).map((r) => ({ id: r.ticker, ...r }))
  const arkkDiff = diffCatalogRecords(arkkPrev, arkkCurr, { ignoreFields: ['date'] })
  const arkkDeltaOk =
    arkkDiff.added.length === 1 &&
    (arkkDiff.added[0] as Record<string, string>).ticker === 'TEM' &&
    arkkDiff.updated.length === 2 &&
    arkkDiff.unchangedCount === 1

  const truncCheck = evaluateMinimumRowCompleteness(
    fixture.portfolioTruncation.previousRowCount,
    fixture.portfolioTruncation.truncatedRowCount,
    fixture.portfolioTruncation.minRetentionRatio,
  )
  const truncGuardOk =
    truncCheck.truncated === true &&
    truncCheck.ok === false &&
    truncCheck.blockedFalseRemovals === 884

  checks.push(
    makeCheck(
      'arkk_csv_delta_and_min_row_completeness_guard',
      arkkDeltaOk && truncGuardOk,
      `ARKK diff (added=${arkkDiff.added.length}, updated=${arkkDiff.updated.length}, unchanged=${arkkDiff.unchangedCount}); truncation 905->21 flagged=${truncCheck.truncated}, blockedFalseRemovals=${truncCheck.blockedFalseRemovals}`,
      {
        arkkAdded: arkkDiff.added.length,
        arkkUpdated: arkkDiff.updated.length,
        retentionRatio: truncCheck.retentionRatio,
        blockedFalseRemovals: truncCheck.blockedFalseRemovals,
      },
    ),
  )

  const liveProbes = opts.live ? await runLiveProbes(opts.liveTimeoutMs ?? 12_000) : undefined
  const allPassed = checks.every((c) => c.passed)

  return {
    id: 'scenario-2-media-funnel',
    title: 'Self-Media High-Frequency Daily Primary-Source Funnel',
    consumer: '自媒体 / Capital Gradient',
    status: allPassed ? 'PASS' : 'FAIL',
    durationMs: roundMs(performance.now() - start),
    checks,
    metrics: {
      attributionClustersPassed: attributionPassedCount,
      utmDedupBlocked: seenRes.blockedSeenCount,
      vetoedMerges: guardRes.vetoedMerges.length,
      blockedFalseRemovals: truncCheck.blockedFalseRemovals,
    },
    ...(liveProbes ? { liveProbes } : {}),
  }
}

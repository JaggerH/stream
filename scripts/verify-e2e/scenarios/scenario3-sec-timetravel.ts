/**
 * Scenario 3: Self-Media US Equities SEC Filings & Quarterly Time-Travel Replay
 * (`sec_filing_signal` + `primary_portfolio_delta`)
 *
 * Exercises real `JaggerH/stream` modules:
 * - `KnowledgeMiddlewareStore` (Mode A bi-temporal beliefs + Mode B custom schemas)
 * - `detectHistoryIntent` (bilingual ZH + EN historical comparison routing)
 * - `diffCatalogRecords` (NVentures / GV trailing `*` normalization / M12 modified separation)
 */
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  detectHistoryIntent,
  KnowledgeMiddlewareStore,
  type BeliefInsertInput,
  type JsonSchema,
} from '../../../src/knowledge/index.ts'
import { diffCatalogRecords } from '../../../src/middleware/diff/catalog-diff.ts'
import {
  makeCheck,
  roundMs,
  safeLiveGet,
  type CheckResult,
  type LiveProbeResult,
  type ScenarioResult,
  type VerifySuiteOptions,
} from '../types.ts'

interface Scenario3Fixture {
  beliefs: {
    nvdaQ2: BeliefInsertInput
    nvdaQ3: BeliefInsertInput
    metaHyperion: BeliefInsertInput
    amazonOpenAi: BeliefInsertInput
  }
  queries: {
    currentEn: string
    historyZh: string
    historyEn: string
  }
  vcPortfolios: {
    nventuresPrevious: Array<Record<string, unknown>>
    nventuresCurrent: Array<Record<string, unknown>>
    gvPrevious: Array<{ rawName: string; websiteUrl: string; sector: string }>
    gvCurrent: Array<{ rawName: string; websiteUrl: string; sector: string }>
    m12Previous: Array<Record<string, unknown>>
    m12Current: Array<Record<string, unknown>>
  }
}

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/scenario3-sec-timetravel.json', import.meta.url))
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const SEC_USER_AGENT = 'StreamValidation/1.0 (contact: validation@stream.local)'

const SEC_FILING_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['accession_number', 'cik', 'form', 'filing_date', 'primary_document_url'],
  properties: {
    accession_number: { type: 'string', minLength: 1 },
    cik: { type: 'string', minLength: 1 },
    entity_name: { type: 'string' },
    form: { type: 'string', minLength: 1 },
    filing_date: { type: 'string', minLength: 8 },
    primary_document_url: { type: 'string', minLength: 1 },
  },
  additionalProperties: true,
}

const PORTFOLIO_DELTA_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['portfolio_key', 'fund', 'company_name'],
  properties: {
    portfolio_key: { type: 'string', minLength: 1 },
    fund: { type: 'string', minLength: 1 },
    company_name: { type: 'string', minLength: 1 },
    website_url: { type: 'string' },
    event_date: { type: 'string' },
    modified: { type: 'string' },
  },
  additionalProperties: true,
}

/** Normalize GV exited-company trailing `*` marker so exit-flag edits never trigger false additions. */
export function normalizeGvCompanyName(rawName: string): string {
  return rawName.replace(/\*+$/g, '').trim()
}

interface ParsedSecFiling {
  accession_number: string
  cik: string
  entity_name: string
  form: string
  filing_date: string
  primary_document_url: string
}

function parseSecSubmissions(json: unknown): ParsedSecFiling[] {
  if (!json || typeof json !== 'object') return []
  const root = json as Record<string, unknown>
  const cikRaw = String(root.cik ?? '').replace(/^0+/, '') || '0'
  const entityName = typeof root.name === 'string' ? root.name : 'Unknown'
  const filings = root.filings as Record<string, unknown> | undefined
  const recent = filings?.recent as Record<string, unknown> | undefined
  if (!recent) return []

  const forms = Array.isArray(recent.form) ? recent.form : []
  const accessions = Array.isArray(recent.accessionNumber) ? recent.accessionNumber : []
  const dates = Array.isArray(recent.filingDate) ? recent.filingDate : []
  const docs = Array.isArray(recent.primaryDocument) ? recent.primaryDocument : []

  const targetForms = new Set(['8-K', '10-Q', '10-K', '4'])
  const out: ParsedSecFiling[] = []
  for (let i = 0; i < forms.length && out.length < 25; i++) {
    const form = String(forms[i] ?? '')
    if (!targetForms.has(form)) continue
    const accession = String(accessions[i] ?? '')
    const filingDate = String(dates[i] ?? '')
    const primaryDoc = String(docs[i] ?? '')
    if (!accession || !filingDate || !primaryDoc) continue
    const accNoDash = accession.replace(/-/g, '')
    out.push({
      accession_number: accession,
      cik: cikRaw,
      entity_name: entityName,
      form,
      filing_date: filingDate,
      primary_document_url: `https://www.sec.gov/Archives/edgar/data/${cikRaw}/${accNoDash}/${primaryDoc}`,
    })
  }
  return out
}

async function runLiveProbes(timeoutMs: number): Promise<LiveProbeResult[]> {
  const results: LiveProbeResult[] = []

  // SEC EDGAR probes (must send compliant SEC User-Agent!)
  const secTargets = [
    { name: 'SEC EDGAR NVIDIA (CIK0001045810)', url: 'https://data.sec.gov/submissions/CIK0001045810.json' },
    { name: 'SEC EDGAR Microsoft (CIK0000789019)', url: 'https://data.sec.gov/submissions/CIK0000789019.json' },
  ]

  for (const target of secTargets) {
    const res = await safeLiveGet(target.url, {
      timeoutMs,
      headers: {
        'User-Agent': SEC_USER_AGENT,
        Accept: 'application/json',
      },
    })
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
    try {
      const parsed: unknown = JSON.parse(res.text)
      const filings = parseSecSubmissions(parsed)
      // Validate against real Stream Mode B schema store in memory
      const db = new Database(':memory:')
      let schemaValid = false
      try {
        const store = new KnowledgeMiddlewareStore(db)
        store.schemas.registerSchema({
          schemaId: 'sec_filing_signal',
          name: 'SEC Filing Signals',
          primaryKey: 'accession_number',
          updatePolicy: 'upsert',
          jsonSchema: SEC_FILING_SCHEMA,
        })
        if (filings.length > 0) {
          const w = store.schemas.writeRecords('sec_filing_signal', filings as unknown as Array<Record<string, unknown>>)
          schemaValid = w.inserted === filings.length
        }
      } finally {
        db.close()
      }
      const repeatDiff = diffCatalogRecords(filings, filings, { keyFn: (r) => (r as ParsedSecFiling).accession_number })
      const zeroDiff = repeatDiff.added.length === 0 && repeatDiff.removed.length === 0 && repeatDiff.updated.length === 0
      results.push({
        name: target.name,
        url: target.url,
        ok: filings.length > 0 && schemaValid && zeroDiff,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        parsedCount: filings.length,
        idempotentZeroDiff: zeroDiff,
        note: filings[0]
          ? `latest=${filings[0].form} (${filings[0].filing_date}) ${filings[0].accession_number}; schemaValidated=${schemaValid}`
          : '0 target filings parsed',
        ...(filings[0] ? { sample: filings[0] as unknown as Record<string, unknown> } : {}),
      })
    } catch (err) {
      results.push({
        name: target.name,
        url: target.url,
        ok: false,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        error: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  // NVentures live JSON portfolio probe
  const nventuresUrl =
    'https://www.nvidia.com/content/dam/en-zz/nvidiaweb/startups/nventures/portfolio/companies.json'
  const nvRes = await safeLiveGet(nventuresUrl, { timeoutMs })
  if (!nvRes.ok) {
    results.push({
      name: 'NVentures Live Portfolio JSON',
      url: nventuresUrl,
      ok: false,
      httpStatus: nvRes.status,
      latencyMs: nvRes.latencyMs,
      error: nvRes.error ?? `HTTP ${nvRes.status}`,
    })
  } else {
    try {
      const parsed: unknown = JSON.parse(nvRes.text)
      let companies: unknown[] = []
      if (Array.isArray(parsed)) {
        companies = parsed
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        const firstArray = Object.values(obj).find((v) => Array.isArray(v))
        if (Array.isArray(firstArray)) companies = firstArray
      }
      const repeatDiff = diffCatalogRecords(companies, companies, { ignoreFields: ['modified', 'updatedAt'] })
      const zeroDiff =
        repeatDiff.added.length === 0 &&
        repeatDiff.removed.length === 0 &&
        repeatDiff.updated.length === 0
      results.push({
        name: 'NVentures Live Portfolio JSON',
        url: nventuresUrl,
        ok: companies.length > 0 && zeroDiff,
        httpStatus: nvRes.status,
        latencyMs: nvRes.latencyMs,
        parsedCount: companies.length,
        idempotentZeroDiff: zeroDiff,
        note: `companies=${companies.length}, repeat-diff=${zeroDiff ? '0' : 'NON-ZERO'}`,
      })
    } catch (err) {
      results.push({
        name: 'NVentures Live Portfolio JSON',
        url: nventuresUrl,
        ok: false,
        httpStatus: nvRes.status,
        latencyMs: nvRes.latencyMs,
        error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  return results
}

export async function runScenario3SecTimeTravel(opts: VerifySuiteOptions): Promise<ScenarioResult> {
  const start = performance.now()
  const checks: CheckResult[] = []
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Scenario3Fixture

  const db = new Database(':memory:')
  try {
    const store = new KnowledgeMiddlewareStore(db)

    // Register both sec_filing_signal & primary_portfolio_delta schemas
    store.schemas.registerSchema({
      schemaId: 'sec_filing_signal',
      name: 'SEC Filing Signals',
      primaryKey: 'accession_number',
      updatePolicy: 'upsert',
      jsonSchema: SEC_FILING_SCHEMA,
    })
    store.schemas.registerSchema({
      schemaId: 'primary_portfolio_delta',
      name: 'Primary VC Portfolio Deltas',
      primaryKey: 'portfolio_key',
      updatePolicy: 'versioned',
      jsonSchema: PORTFOLIO_DELTA_SCHEMA,
    })

    // 1. Chronological quarterly ingestion + supersede
    const q2 = store.beliefs.insert(fixture.beliefs.nvdaQ2)
    const superseded = store.beliefs.applySupersede({
      oldId: q2.id,
      next: fixture.beliefs.nvdaQ3,
      validAt: fixture.beliefs.nvdaQ3.validFrom ?? '2026-12-09T00:00:00Z',
    })
    const meta = store.beliefs.insert(fixture.beliefs.metaHyperion)
    const amzn = store.beliefs.insert(fixture.beliefs.amazonOpenAi)

    const allHaveSecProvenance = [q2, superseded.next, meta, amzn].every((b) => {
      const url = String(b.metadata.officialProvenanceUrl ?? b.metadata.provenanceUrl ?? '')
      return url.includes('sec.gov')
    })

    // 2. Current-state query -> ONLY $47.90B, excludes superseded $22.25B 100%, 0 internal UUID leaks
    const currentIntent = detectHistoryIntent(fixture.queries.currentEn)
    const currentRes = store.beliefs.queryGraphWithMetadata({
      namespace: 'capital_gradient_sec',
      entityId: 'cik:0001045810',
      query: fixture.queries.currentEn,
      nowIso: '2026-12-23T00:00:00Z',
    })
    const currentMd = store.beliefs.renderForInjection(currentRes.beliefs, {
      historyMode: currentRes.metadata.historyRoutingApplied,
    })
    const currentHasLatestOnly =
      currentRes.beliefs.length === 1 &&
      currentMd.includes('$47.90B') &&
      !currentMd.includes('$22.25B') &&
      !currentIntent.isHistorical &&
      !currentRes.metadata.historyRoutingApplied
    const currentNoUuidLeak =
      !UUID_RE.test(currentMd) &&
      !currentMd.includes('cik:0001045810') &&
      !currentMd.includes('internal-uuid')

    checks.push(
      makeCheck(
        'current_state_query_excludes_superseded_and_uuids',
        allHaveSecProvenance && currentHasLatestOnly && currentNoUuidLeak,
        `activeCount=${currentRes.beliefs.length}, has47.90B=${currentMd.includes('$47.90B')}, excludes22.25B=${!currentMd.includes('$22.25B')}, uuidLeak=${!currentNoUuidLeak}`,
        {
          historyRoutingApplied: currentRes.metadata.historyRoutingApplied,
          renderedChars: currentMd.length,
        },
      ),
    )

    // 3. Bilingual ZH + EN historical comparison queries -> auto-routed timeline with distinct event_date vs session_date & 0 UUID leaks
    const zhIntent = detectHistoryIntent(fixture.queries.historyZh)
    const enIntent = detectHistoryIntent(fixture.queries.historyEn)

    const zhRes = store.beliefs.queryGraphWithMetadata({
      namespace: 'capital_gradient_sec',
      entityId: 'cik:0001045810',
      query: fixture.queries.historyZh,
      nowIso: '2026-12-23T00:00:00Z',
    })
    const zhMd = store.beliefs.renderForInjection(zhRes.beliefs, {
      historyMode: zhRes.metadata.historyRoutingApplied,
    })

    const enRes = store.beliefs.queryGraphWithMetadata({
      namespace: 'capital_gradient_sec',
      entityId: 'cik:0001045810',
      query: fixture.queries.historyEn,
      nowIso: '2026-12-23T00:00:00Z',
    })
    const enMd = store.beliefs.renderForInjection(enRes.beliefs, {
      historyMode: enRes.metadata.historyRoutingApplied,
    })

    const checkTimeline = (md: string): boolean =>
      md.includes('$22.25B') &&
      md.includes('$47.90B') &&
      md.includes('superseded') &&
      md.includes('active') &&
      md.includes('→') &&
      md.includes('event: 2026-08-26, noted: 2026-08-27') &&
      md.includes('event: 2026-12-09, noted: 2026-12-10') &&
      !UUID_RE.test(md) &&
      !md.includes('internal-uuid')

    const zhOk = zhIntent.isHistorical && zhRes.metadata.historyRoutingApplied && checkTimeline(zhMd)
    const enOk = enIntent.isHistorical && enRes.metadata.historyRoutingApplied && checkTimeline(enMd)

    checks.push(
      makeCheck(
        'bilingual_history_intent_timeline_and_date_separation',
        zhOk && enOk,
        `ZH routed=${zhRes.metadata.historyRoutingApplied} (triggers=${zhIntent.matchedTriggers.join(',')}), EN routed=${enRes.metadata.historyRoutingApplied} (triggers=${enIntent.matchedTriggers.join(',')}), distinct event_date/session_date & 0 UUID leaks`,
        {
          zhTriggers: zhIntent.matchedTriggers,
          enTriggers: enIntent.matchedTriggers,
          zhBeliefCount: zhRes.beliefs.length,
          enBeliefCount: enRes.beliefs.length,
        },
      ),
    )

    // 4. VC Portfolio Pitfall Replay: NVentures + GV trailing `*` + M12 `modified` vs `event_date`
    const nvDiff = diffCatalogRecords(
      fixture.vcPortfolios.nventuresPrevious,
      fixture.vcPortfolios.nventuresCurrent,
      { ignoreFields: ['modified'] },
    )
    const nvOk =
      nvDiff.added.length === 1 &&
      (nvDiff.added[0] as Record<string, unknown>).companyName === 'Reflection AI' &&
      nvDiff.updated.length === 0 &&
      nvDiff.removed.length === 0

    const gvPrevNorm = fixture.vcPortfolios.gvPrevious.map((row) => ({
      companyName: normalizeGvCompanyName(row.rawName),
      websiteUrl: row.websiteUrl,
      sector: row.sector,
    }))
    const gvCurrNorm = fixture.vcPortfolios.gvCurrent.map((row) => ({
      companyName: normalizeGvCompanyName(row.rawName),
      websiteUrl: row.websiteUrl,
      sector: row.sector,
    }))
    const gvDiff = diffCatalogRecords(gvPrevNorm, gvCurrNorm)
    const gvOk =
      gvDiff.added.length === 0 &&
      gvDiff.removed.length === 0 &&
      gvDiff.updated.length === 0 &&
      gvDiff.unchangedCount === 3

    const m12Diff = diffCatalogRecords(
      fixture.vcPortfolios.m12Previous,
      fixture.vcPortfolios.m12Current,
      { ignoreFields: ['modified'] },
    )
    const m12Entry = fixture.vcPortfolios.m12Current[0]
    const m12DatesSeparated =
      typeof m12Entry.event_date === 'string' &&
      typeof m12Entry.modified === 'string' &&
      m12Entry.event_date !== m12Entry.modified.slice(0, 10)
    const m12Ok =
      m12Diff.added.length === 0 &&
      m12Diff.removed.length === 0 &&
      m12Diff.updated.length === 0 &&
      m12DatesSeparated

    // Persist verified NVentures addition into `primary_portfolio_delta` schema
    const addedNv = nvDiff.added[0] as Record<string, unknown>
    const portfolioWrite = store.schemas.writeRecords('primary_portfolio_delta', [
      {
        portfolio_key: `nventures:${String(addedNv.companyName).toLowerCase().replace(/\s+/g, '-')}`,
        fund: 'NVentures',
        company_name: String(addedNv.companyName),
        website_url: String(addedNv.websiteUrl),
        event_date: String(addedNv.event_date),
        modified: String(addedNv.modified),
      },
    ])

    checks.push(
      makeCheck(
        'vc_portfolio_pitfalls_nventures_gv_asterisk_m12_dates',
        nvOk && gvOk && m12Ok && portfolioWrite.inserted === 1,
        `NVentures added=${nvDiff.added.length} (0 false updates), GV trailing-* falseAdditions=${gvDiff.added.length}, M12 modified-jitter alerts=${m12Diff.updated.length} (event_date!=modified=${m12DatesSeparated})`,
        {
          nventuresAdded: nvDiff.added.length,
          gvFalseAdditions: gvDiff.added.length,
          m12FalseAlerts: m12Diff.updated.length,
        },
      ),
    )
  } finally {
    db.close()
  }

  const liveProbes = opts.live ? await runLiveProbes(opts.liveTimeoutMs ?? 15_000) : undefined
  const allPassed = checks.every((c) => c.passed)

  return {
    id: 'scenario-3-sec-timetravel',
    title: 'US Equities SEC Filings & Quarterly Time-Travel Replay',
    consumer: '自媒体 / Capital Gradient',
    status: allPassed ? 'PASS' : 'FAIL',
    durationMs: roundMs(performance.now() - start),
    checks,
    metrics: {
      totalChecks: checks.length,
      passedChecks: checks.filter((c) => c.passed).length,
    },
    ...(liveProbes ? { liveProbes } : {}),
  }
}

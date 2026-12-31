import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { mountMiddlewareRoutes } from '../http/middleware-routes.ts'
import {
  buildCheckSizeDisclosure,
  canonicalCompanyDisplay,
  CHINA_INVESTOR_SLUGS,
  collectPrimaryMarket,
  extractChineseFundingEvents,
  extractValuationFromText,
  INVESTOR_BY_SLUG,
  isNoisyFormD,
  loadCatalogSnapshotsDir,
  loadCuratedDeals,
  matchTrackedInvestorsInText,
  normalizeCompanyName,
  OVERSEAS_INVESTOR_SLUGS,
  parseHkexTitleSearchJson,
  parseLightspeedSanityPayload,
  parseRssOrAtomXml,
  parseSec13fXml,
  parseSecFormDXml,
  parseSecXbrlCompanyFacts,
  PRIMARY_MARKET_ENDPOINTS,
  PRIMARY_MARKET_INVESTORS,
  PRIMARY_MARKET_SCHEMAS,
  UNDISCLOSED_ZH,
} from './primary-market.ts'

// ── Deterministic Offline Fixtures ───────────────────────────────────────────────

const SEC_13F_XML_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
  <infoTable>
    <nameOfIssuer>COREWEAVE INC</nameOfIssuer>
    <titleOfClass>COM CL A</titleOfClass>
    <cusip>21873S108</cusip>
    <value>4113227313</value>
    <shrsOrPrnAmt>
      <sshPrnamt>47213353</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
  </infoTable>
  <infoTable>
    <nameOfIssuer>COHERENT CORP</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>19247G107</cusip>
    <value>2241510617</value>
    <shrsOrPrnAmt>
      <sshPrnamt>7788161</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
  </infoTable>
  <infoTable>
    <nameOfIssuer>COHERENT CORP</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>19247G107</cusip>
    <value>100000000</value>
    <shrsOrPrnAmt>
      <sshPrnamt>350000</sshPrnamt>
      <sshPrnamtType>SH</sshPrnamtType>
    </shrsOrPrnAmt>
  </infoTable>
</informationTable>`

const SEC_XBRL_FIXTURE = {
  facts: {
    'us-gaap': {
      EquitySecuritiesWithoutReadilyDeterminableFairValueAmount: {
        units: {
          USD: [
            { end: '2025-10-26', filed: '2025-11-20', form: '10-Q', val: 20_000_000_000 },
            { end: '2026-01-25', filed: '2026-02-26', form: '10-K', val: 25_000_000_000 },
            { end: '2026-04-26', filed: '2026-05-28', form: '10-Q', val: 38_000_000_000 },
            { end: '2026-07-26', filed: '2026-08-27', form: '10-Q', val: 48_000_000_000 },
            { end: '2026-10-25', filed: '2026-11-19', form: '10-Q', val: 60_000_000_000 },
          ],
        },
      },
      EquityMethodInvestments: {
        units: {
          USD: [
            { end: '2026-07-26', filed: '2026-08-27', form: '10-Q', val: 4_000_000_000 },
            { end: '2026-10-25', filed: '2026-11-19', form: '10-Q', val: 5_000_000_000 },
          ],
        },
      },
    },
  },
}

const FORM_D_AI_XML = `<?xml version="1.0"?>
<edgarSubmission>
  <primaryIssuer>
    <entityName>Cadenza AI, Inc.</entityName>
  </primaryIssuer>
  <offeringData>
    <industryGroup><industryGroupType>Other Technology</industryGroupType></industryGroup>
    <typesOfSecuritiesOffered><isEquityType>true</isEquityType></typesOfSecuritiesOffered>
    <offeringSalesAmounts>
      <totalOfferingAmount>45000000</totalOfferingAmount>
      <totalAmountSold>30000000</totalAmountSold>
    </offeringSalesAmounts>
    <investors><totalNumberAlreadyInvested>12</totalNumberAlreadyInvested></investors>
  </offeringData>
</edgarSubmission>`

const FORM_D_REAL_ESTATE_XML = `<?xml version="1.0"?>
<edgarSubmission>
  <primaryIssuer>
    <entityName>AIREX Portfolio 11 DST</entityName>
  </primaryIssuer>
  <offeringData>
    <industryGroup><industryGroupType>Commercial</industryGroupType></industryGroup>
    <offeringSalesAmounts>
      <totalOfferingAmount>85000000</totalOfferingAmount>
      <totalAmountSold>40000000</totalAmountSold>
    </offeringSalesAmounts>
  </offeringData>
</edgarSubmission>`

const CHINA_RSS_XML_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>量子位 QbitAI</title>
  <item>
    <title>具身智能新突破：灵波科技完成60亿元人民币A轮融资，蚂蚁集团领投、红杉中国跟投，投后估值200亿元</title>
    <link>https://www.qbitai.com/2026/12/robbyant-series-a.html</link>
    <pubDate>Tue, 29 Dec 2026 08:00:00 GMT</pubDate>
    <description>蚂蚁灵波（Robbyant）宣布完成60亿元A轮融资，由蚂蚁集团领投，红杉中国跟投，资金将用于具身智能人形机器人量产与世界模型研发。</description>
  </item>
  <item>
    <title>银河通用宣布完成11亿元B轮融资，美团龙珠与腾讯投资联合领投</title>
    <link>https://www.antgroup.com/en/news-media/press-releases/galbot-series-b</link>
    <pubDate>Mon, 28 Dec 2026 09:00:00 GMT</pubDate>
    <description>具身智能机器人厂商银河通用（Galbot）完成11亿元B轮融资，美团龙珠和腾讯投资联合领投。</description>
  </item>
  <item>
    <title>普通AI论文速览：无需关注的学术综述</title>
    <link>https://www.qbitai.com/2026/12/paper-only.html</link>
    <pubDate>Mon, 28 Dec 2026 07:00:00 GMT</pubDate>
    <description>本文介绍最新视觉Transformer架构细节。</description>
  </item>
</channel></rss>`

const HKEX_TENCENT_FIXTURE = {
  result: JSON.stringify([
    {
      DATE_TIME: '28/12/2026 19:30',
      TITLE: 'DISCLOSEABLE TRANSACTION - EQUITY INVESTMENT IN AI ROBOTICS TARGET',
      SHORT_TEXT: 'Discloseable Transaction',
      FILE_LINK: '/listedco/listconews/sehk/2026/1228/2026122809999.pdf',
    },
    {
      DATE_TIME: '18/12/2026 19:43',
      TITLE: 'Announcement - Board Meeting',
      SHORT_TEXT: 'Date of Board Meeting',
      FILE_LINK: '/listedco/listconews/sehk/2026/1218/2026121801473.pdf',
    },
  ]),
}

// ── Unit Tests ──────────────────────────────────────────────────────────────────

describe('primary-market registry & cross-lingual company normalizer', () => {
  it('registers all 24 canonical investors (14 overseas + 10 China) with bilingual aliases', () => {
    expect(OVERSEAS_INVESTOR_SLUGS.length).toBe(14)
    expect(CHINA_INVESTOR_SLUGS.length).toBe(10)
    expect(PRIMARY_MARKET_INVESTORS.length).toBe(24)

    const matched = matchTrackedInvestorsInText(
      '本轮由蚂蚁战投领投，红杉中国、美团龙珠、启明创投、高瓴创投及源码资本跟投',
      'china',
    )
    expect(matched.map((i) => i.slug)).toEqual(
      expect.arrayContaining(['ant_group', 'hongshan', 'meituan', 'qiming', 'hillhouse', 'source_code']),
    )
  })

  it('normalizes legal suffixes, punctuation, and cross-lingual aliases deterministically', () => {
    expect(normalizeCompanyName('OpenAI, Inc.')).toBe('openai')
    expect(normalizeCompanyName('Anthropic PBC')).toBe('anthropic')
    expect(normalizeCompanyName('Space Exploration Technologies Corp.')).toBe('spacex')
    expect(normalizeCompanyName('Physical Intelligence')).toBe('physical_intelligence')
    expect(normalizeCompanyName('π')).toBe('physical_intelligence')
    expect(normalizeCompanyName('Robbyant')).toBe('robbyant')
    expect(normalizeCompanyName('灵波科技')).toBe('robbyant')
    expect(normalizeCompanyName('蚂蚁灵波')).toBe('robbyant')
    expect(normalizeCompanyName('上海蚂蚁灵波科技有限公司')).toBe('robbyant')
    expect(normalizeCompanyName('宇树科技')).toBe('unitree')
    expect(normalizeCompanyName('Unitree Robotics')).toBe('unitree')
    expect(normalizeCompanyName('月之暗面')).toBe('moonshot_ai')
    expect(normalizeCompanyName('Kimi')).toBe('moonshot_ai')
    expect(normalizeCompanyName('智谱华章')).toBe('zhipu_ai')
    expect(normalizeCompanyName('银河通用机器人')).toBe('galbot')
    expect(normalizeCompanyName('智元机器人')).toBe('agibot')
    expect(canonicalCompanyDisplay('灵波科技')).toBe('Robbyant (灵波科技)')
    expect(canonicalCompanyDisplay('Anysphere Inc.')).toBe('Cursor')
  })
})

describe('SEC L1 parsers (13F-HR XML, XBRL companyfacts, Form D noise filter)', () => {
  it('parses SEC 13F-HR XML <infoTable> with exact USD scaling, aggregation & normalization', () => {
    const parsed = parseSec13fXml(SEC_13F_XML_FIXTURE, {
      investor: 'nvidia',
      investorName: 'NVIDIA（含 NVentures）',
      cik: '0001045810',
      form: '13F-HR',
      accession: '0001045810-26-000084',
      filingDate: '2026-11-16',
      reportDate: '2026-09-30',
      filingUrl: 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000084/information_table.xml',
    })
    expect(parsed.totalPositions).toBe(2)
    expect(parsed.holdings[0]!.companyNorm).toBe('coreweave')
    expect(parsed.holdings[0]!.valueUsdM).toBe(4113.23)
    expect(parsed.holdings[0]!.shares).toBe(47213353)
    // Duplicate CUSIP rows for COHERENT CORP aggregated cleanly
    expect(parsed.holdings[1]!.companyNorm).toBe('coherent')
    expect(parsed.holdings[1]!.valueUsdM).toBe(2341.51)
    expect(parsed.holdings[1]!.shares).toBe(8138161)

    // Pre-2023 filing scales $K -> USD
    const legacy = parseSec13fXml(
      `<informationTable><infoTable><nameOfIssuer>COREWEAVE INC</nameOfIssuer><cusip>21873S108</cusip><value>500000</value><shrsOrPrnAmt><sshPrnamt>1000</sshPrnamt></shrsOrPrnAmt></infoTable></informationTable>`,
      {
        investor: 'nvidia',
        investorName: 'NVIDIA',
        cik: '0001045810',
        form: '13F-HR',
        accession: 'acc-old',
        filingDate: '2022-11-14',
        reportDate: '2022-09-30',
        filingUrl: 'https://sec.gov/old.xml',
      },
    )
    expect(legacy.holdings[0]!.valueUsdM).toBe(500)
  })

  it('extracts SEC XBRL non-marketable equity balances with QoQ and YoY deltas', () => {
    const xbrl = parseSecXbrlCompanyFacts(SEC_XBRL_FIXTURE, {
      investor: 'nvidia',
      investorName: 'NVIDIA（含 NVentures）',
      cik: '0001045810',
    })
    const nm = xbrl.metrics.non_marketable!
    expect(nm.length).toBe(5)
    const latest = nm[nm.length - 1]!
    expect(latest.end).toBe('2026-10-25')
    expect(latest.valUsdB).toBe(60)
    expect(latest.qoqDeltaUsdM).toBe(12000)
    expect(latest.qoqDeltaPct).toBe(25)
    expect(latest.yoyDeltaUsdM).toBe(40000)
    expect(latest.yoyDeltaPct).toBe(200)
  })

  it('parses AI/Tech Form D XML and strictly filters out real-estate / DST / REIT noise', () => {
    expect(isNoisyFormD('AIREX Portfolio 11 DST', 'Commercial')).toBe(true)
    expect(isNoisyFormD('Sunbelt Multifamily REIT LP', 'Real Estate')).toBe(true)
    expect(isNoisyFormD('Cadenza AI, Inc.', 'Other Technology')).toBe(false)

    const aiRec = parseSecFormDXml(FORM_D_AI_XML, {
      accession: '0002171025-26-000001',
      cik: '2171025',
      filingDate: '2026-12-28',
      filingUrl: 'https://www.sec.gov/Archives/edgar/data/2171025/000217102526000001/primary_doc.xml',
    })
    expect(aiRec).not.toBeNull()
    expect(aiRec!.companyNorm).toBe('cadenza_ai')
    expect(aiRec!.amountSoldUsd).toBe(30_000_000)
    expect(aiRec!.nInvestors).toBe(12)

    const noisyRec = parseSecFormDXml(FORM_D_REAL_ESTATE_XML, {
      accession: '0002129379-26-000002',
      cik: '2129379',
      filingDate: '2026-12-29',
      filingUrl: 'https://www.sec.gov/Archives/edgar/data/2129379/000212937926000002/primary_doc.xml',
    })
    expect(noisyRec).toBeNull()
  })
})

describe('Phase 2 China HKEXnews & RSS deterministic funding extractor', () => {
  it('filters HKEXnews announcements for equity investment / discloseable transactions', () => {
    const tencent = INVESTOR_BY_SLUG.get('tencent')!
    const items = parseHkexTitleSearchJson(HKEX_TENCENT_FIXTURE, tencent)
    expect(items.length).toBe(1)
    expect(items[0]!.publishedAt).toBe('2026-12-28')
    expect(items[0]!.url).toContain('https://www1.hkexnews.hk/listedco/')
  })

  it('extracts Ant Group / Robbyant 60亿 RMB Series A, converts to USD, tags L2/L3, and never invents undisclosed metrics', () => {
    const rssItems = parseRssOrAtomXml(CHINA_RSS_XML_FIXTURE, '量子位 QbitAI')
    expect(rssItems.length).toBe(3)

    const events = extractChineseFundingEvents(rssItems, '2026-12-31', 7.25)
    expect(events.length).toBe(2)

    const robbyant = events.find((e) => e.companyNorm === 'robbyant')!
    expect(robbyant).toBeDefined()
    expect(robbyant.company).toBe('Robbyant (灵波科技)')
    expect(robbyant.roundStageNorm).toBe('series_a')
    expect(robbyant.roundTotalOriginal).toBe('60亿元人民币')
    expect(robbyant.roundTotalUsdM).toBeCloseTo(6000 / 7.25, 1)
    expect(robbyant.postMoneyValUsdM).toBeCloseTo(20000 / 7.25, 1)
    expect(robbyant.sourceTier).toBe('L3')
    expect(robbyant.investors.map((i) => `${i.spec.slug}:${i.role}`)).toEqual(
      expect.arrayContaining(['ant_group:Lead', 'hongshan:Participant']),
    )

    const galbot = events.find((e) => e.companyNorm === 'galbot')!
    expect(galbot).toBeDefined()
    expect(galbot.sourceTier).toBe('L2') // official domain antgroup.com -> L2
    expect(galbot.investors.map((i) => `${i.spec.slug}:${i.role}`)).toEqual(
      expect.arrayContaining(['meituan:Co-Lead', 'tencent:Co-Lead']),
    )
  })
})

describe('snapshot loader, curated deals merger, co-investment graph & idempotent 4-schema sync', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'stream-pm-test-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function seedLocalFixtures() {
    const snapDir = join(tmpDir, 'monitors', 'catalog')
    const dealsDir = join(tmpDir, 'deals')
    const outPmDir = join(tmpDir, 'primary-market-out')
    const cockpitJson = join(tmpDir, 'cockpit-sec-latest.json')
    mkdirSync(snapDir, { recursive: true })
    mkdirSync(dealsDir, { recursive: true })

    // 1) Catalog snapshots (NVentures + a16z + GV with location noise)
    writeFileSync(
      join(snapDir, 'nventures_portfolio.json'),
      JSON.stringify({
        id: 'nventures_portfolio',
        url: 'https://www.nvidia.com/content/dam/en-zz/nvidiaweb/startups/nventures/portfolio/companies.json',
        capturedAt: '2026-12-25T16:10:56Z',
        records: [
          { companyName: 'Starcloud', industry: 'GPU Cloud', websiteUrl: 'https://starcloud.ai' },
          { companyName: 'OpenEvidence', industry: 'Healthcare', websiteUrl: 'https://openevidence.com' },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      join(snapDir, 'a16z_portfolio.json'),
      JSON.stringify({
        id: 'a16z_portfolio',
        url: 'https://a16z.com/portfolio/',
        capturedAt: '2026-12-30T00:40:00Z',
        records: [
          {
            id: '1',
            name: 'OpenEvidence',
            initial_a16z_date_funded: '2026-09-01',
            verticals: 'Bio + Health; Growth',
            external_url: 'https://openevidence.com',
            status: 'Active',
          },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      join(snapDir, 'gv_portfolio.json'),
      JSON.stringify({
        id: 'gv_portfolio',
        url: 'https://www.gv.com/portfolio/',
        capturedAt: '2026-12-26T13:49:23Z',
        records: [
          { name: 'Mountain View, California' },
          { name: 'San Francisco' },
          { name: 'Stripe' },
        ],
      }),
      'utf8',
    )

    // 2) Curated deals: Embo co-invested by BOTH nvidia and a16z in the SAME round, plus OpenAI exact check
    writeFileSync(
      join(dealsDir, 'nvidia.jsonl'),
      [
        JSON.stringify({
          deal_id: 'nvidia-embo-2026-11',
          investor: 'nvidia',
          vehicle: 'NVentures',
          company: 'Embo',
          round_date: '2026-11',
          round_stage: 'Seed',
          amount_total_usd_m: 110,
          investor_amount_usd_m: null,
          role: 'Participant',
          business_at_invest_time: '机器人世界模型实验室',
          sector_tags: ['robotics-physical-ai', 'foundation-model'],
          status: 'active',
          sources: [{ url: 'https://embo.com/introducing-embo', type: 'L1_company_pr', title: 'Embo Seed' }],
          confidence: 'L2',
          notes: '投后估值 23 亿美元',
        }),
        JSON.stringify({
          deal_id: 'nvidia-openai-2026-03',
          investor: 'nvidia',
          vehicle: 'Nvidia Corp',
          company: 'OpenAI Inc.',
          round_date: '2026-03',
          round_stage: 'Strategic',
          amount_total_usd_m: 122000,
          investor_amount_usd_m: 30000,
          role: 'Strategic Lead',
          business_at_invest_time: 'ChatGPT 与前沿推理大模型，ARR 突破 240 亿美元，部署 5 GW 算力',
          sector_tags: ['foundation-model'],
          status: 'active',
          sources: [{ url: 'https://openai.com/index/accelerating-the-next-phase-ai', type: 'L1_company_pr', title: 'OpenAI Close' }],
          confidence: 'L1',
          notes: '整轮承诺资本 1220 亿美元、投后估值 8520 亿美元',
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(dealsDir, 'a16z.jsonl'),
      JSON.stringify({
        deal_id: 'a16z-embo-2026-11',
        investor: 'a16z',
        vehicle: 'a16z Infra',
        company: 'Embo',
        round_date: '2026-11',
        round_stage: 'Seed',
        amount_total_usd_m: 110,
        investor_amount_usd_m: null,
        role: 'Lead',
        business_at_invest_time: '机器人世界模型实验室',
        sector_tags: ['robotics-physical-ai'],
        status: 'active',
        sources: [{ url: 'https://a16z.com/announcement/investing-in-embo/', type: 'L1_official_blog', title: 'a16z Embo' }],
        confidence: 'L1',
        notes: 'a16z 领投',
      }) + '\n',
      'utf8',
    )

    // 3) N-PORT fixture
    writeFileSync(
      cockpitJson,
      JSON.stringify({
        nport_unicorns: [
          {
            report_date: '2026-07-31',
            issuer_norm: 'OPENAI',
            fund_count: 8,
            total_value_usd_m: 1450.5,
            min_price_usd: 180,
            median_price_usd: 210.25,
            max_price_usd: 240,
            sample_titles: ['OpenAI Global LLC'],
          },
        ],
      }),
      'utf8',
    )

    return { snapDir, dealsDir, outPmDir, cockpitJson }
  }

  function makeMockFetch(failChinaRss = false): typeof globalThis.fetch {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === PRIMARY_MARKET_ENDPOINTS.lightspeedSanity) {
        return new Response(
          JSON.stringify({
            result: [
              {
                _id: 'ls-1',
                name: 'Anthropic PBC',
                slug: 'anthropic',
                website: 'https://anthropic.com',
                status: 'private',
                _updatedAt: '2026-12-21T00:00:00Z',
              },
              {
                _id: 'ls-2',
                name: 'Robbyant',
                slug: 'robbyant',
                website: 'https://robbyant.example',
                status: 'private',
                _updatedAt: '2026-12-29T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.startsWith(PRIMARY_MARKET_ENDPOINTS.secEftsSearch)) {
        return new Response(
          JSON.stringify({
            hits: {
              hits: [
                {
                  _source: {
                    adsh: '0002171025-26-000001',
                    ciks: ['0002171025'],
                    file_date: '2026-12-28',
                    display_names: ['Cadenza AI, Inc. (CIK 0002171025)'],
                  },
                },
                {
                  _source: {
                    adsh: '0002129379-26-000002',
                    ciks: ['0002129379'],
                    file_date: '2026-12-29',
                    display_names: ['AIREX Portfolio 11 DST (CIK 0002129379)'],
                  },
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/2171025/000217102526000001/primary_doc.xml')) {
        return new Response(FORM_D_AI_XML, { status: 200 })
      }
      if (url.includes('/2129379/000212937926000002/primary_doc.xml')) {
        return new Response(FORM_D_REAL_ESTATE_XML, { status: 200 })
      }
      if (url === PRIMARY_MARKET_ENDPOINTS.secSubmissions('0001045810')) {
        return new Response(
          JSON.stringify({
            filings: {
              recent: {
                form: ['13F-HR'],
                filingDate: ['2026-11-16'],
                reportDate: ['2026-09-30'],
                accessionNumber: ['0001045810-26-000084'],
              },
            },
          }),
          { status: 200 },
        )
      }
      if (url === PRIMARY_MARKET_ENDPOINTS.secArchiveIndex('1045810', '000104581026000084')) {
        return new Response(
          JSON.stringify({ directory: { item: [{ name: 'primary_doc.xml' }, { name: 'information_table.xml' }] } }),
          { status: 200 },
        )
      }
      if (url === PRIMARY_MARKET_ENDPOINTS.secArchiveFile('1045810', '000104581026000084', 'information_table.xml')) {
        return new Response(SEC_13F_XML_FIXTURE, { status: 200 })
      }
      if (url === PRIMARY_MARKET_ENDPOINTS.secCompanyFacts('0001045810')) {
        return new Response(JSON.stringify(SEC_XBRL_FIXTURE), { status: 200 })
      }
      if (url.includes('hkexnews.hk') && url.includes('stockId=7609')) {
        return new Response(JSON.stringify(HKEX_TENCENT_FIXTURE), { status: 200 })
      }
      if (url.includes('hkexnews.hk')) {
        return new Response(JSON.stringify({ result: '[]' }), { status: 200 })
      }
      if (url === 'https://www.qbitai.com/feed') {
        return failChinaRss
          ? new Response('upstream unavailable', { status: 503 })
          : new Response(CHINA_RSS_XML_FIXTURE, { status: 200 })
      }
      if (url.includes('tmtpost') || url.includes('cyzone') || url.includes('ifanr')) {
        return failChinaRss
          ? new Response('upstream unavailable', { status: 503 })
          : new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 })
      }
      if (url.includes('nvidianews') || url.includes('a16z.news') || url.includes('sequoiacap') || url.includes('microsoft') || url.includes('about.fb.com')) {
        return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof globalThis.fetch
  }

  it('merges multi-investor deals into 1 round with strict checkSizeDisclosure separation and filters GV noise', () => {
    const { snapDir, dealsDir } = seedLocalFixtures()
    const snap = loadCatalogSnapshotsDir(snapDir, '2026-12-31')
    expect(snap.holdings.some((h) => h.companyNorm === 'stripe')).toBe(true)
    // GV location noise must be stripped
    expect(snap.holdings.some((h) => h.company.includes('Mountain View'))).toBe(false)

    const deals = loadCuratedDeals(dealsDir, [], '2026-12-31')
    const emboRound = deals.rounds.find((r) => r.recordKey === 'embo:2026-11:seed')!
    expect(emboRound).toBeDefined()
    expect(emboRound.participants.length).toBe(2)
    expect(emboRound.postMoneyValUsdM).toBe(2300)
    for (const p of emboRound.participants) {
      expect(p.checkSizeUsdM).toBeNull()
      expect(p.checkSizeDisclosure).toBe('round_total_only')
      expect(p.checkSizeLabel).toContain('单笔未公开')
      expect(p.entryValuationUsdM).toBe(2300)
    }

    const openaiRound = deals.rounds.find((r) => r.recordKey === 'openai:2026-03:strategic')!
    expect(openaiRound.participants[0]!.checkSizeDisclosure).toBe('disclosed_exact')
    expect(openaiRound.participants[0]!.checkSizeUsdM).toBe(30000)
    expect(openaiRound.postMoneyValUsdM).toBe(852000)

    expect(extractValuationFromText('投前估值 100 亿美元').preMoneyValUsdM).toBe(10000)
    expect(buildCheckSizeDisclosure({ role: 'Lead' }).checkSizeDisclosure).toBe('undisclosed')
    expect(
      parseLightspeedSanityPayload(
        { result: [{ name: 'Anthropic', status: 'private', _updatedAt: '2026-12-20T00:00:00Z' }] },
        '2026-12-31',
        'https://lsvp.example',
      ).length,
    ).toBe(1)
  })

  it('upserts all 4 schemas idempotently to SQLite (2nd run inserted=0, identical counts) and exports backwards-compatible summary.json', async () => {
    const { snapDir, dealsDir, outPmDir, cockpitJson } = seedLocalFixtures()
    const db = new Database(':memory:')
    const knowledge = new KnowledgeMiddlewareStore(db)
    const mockFetch = makeMockFetch(false)

    try {
      const first = await collectPrimaryMarket({
        now: '2026-12-31T06:00:00Z',
        asOfDate: '2026-12-31',
        snapshotsDir: snapDir,
        dealsDir,
        cockpitJsonPath: cockpitJson,
        outPrimaryMarketDir: outPmDir,
        outSnapshotPath: join(tmpDir, 'primary-market-latest.json'),
        store: knowledge.schemas,
        fetchImpl: mockFetch,
        maxRetries: 0,
        retryDelayMs: 0,
        secDelayMs: 0,
      })

      expect(first.ok).toBe(true)
      expect(first.sync?.ok).toBe(true)
      for (const spec of PRIMARY_MARKET_SCHEMAS) {
        expect(first.sync?.schemas[spec.schemaId]?.ok).toBe(true)
        expect(first.sync?.ingested[spec.schemaId]!.inserted).toBeGreaterThan(0)
      }

      // Cross-region co-investment edge verified: Robbyant held by lightspeed (overseas) + ant_group (china) + hongshan (china)
      const robbyantHolding = first.records.portfolioHoldings.find(
        (h) => h.recordKey === 'ant_group:robbyant',
      )!
      expect(robbyantHolding).toBeDefined()
      expect(robbyantHolding.coInvestors).toEqual(expect.arrayContaining(['hongshan', 'lightspeed']))

      // Backflow summary.json has all 10 legacy keys + 5 new 4D sections + explicit "未公开披露" for missing metrics
      const summaryPath = join(outPmDir, 'snapshots', 'summary.json')
      expect(existsSync(summaryPath)).toBe(true)
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
      for (const legacyKey of [
        'generated_at',
        'investor_count',
        'total_curated_deals',
        'total_official_portfolios',
        'global_sector_counts',
        'sec_books',
        'investors',
        'cross_investor_consensus',
        'official_overlap_nvidia_a16z',
        'diff_latest',
      ]) {
        expect(summary).toHaveProperty(legacyKey)
      }
      expect(summary.co_investment_graph.top_shared_companies.some((c: { companyNorm: string }) => c.companyNorm === 'robbyant')).toBe(true)
      expect(summary.company_metrics_summary.robbyant.valuation).toContain('$')
      expect(summary.company_metrics_summary.robbyant.revenue).toBe(UNDISCLOSED_ZH)
      expect(summary.company_metrics_summary.robbyant.shipments).toBe(UNDISCLOSED_ZH)
      expect(summary.sec_13f_xbrl_summary.form_d_latest_date).toBe('2026-12-28')
      expect(summary.domestic_cvc_summary.hkex_announcements_count).toBe(1)

      // 2nd run immediately -> ZERO inserts, ZERO updates, identical row counts across ALL 4 schemas!
      const second = await collectPrimaryMarket({
        now: '2026-12-31T06:05:00Z',
        asOfDate: '2026-12-31',
        snapshotsDir: snapDir,
        dealsDir,
        cockpitJsonPath: cockpitJson,
        store: knowledge.schemas,
        fetchImpl: mockFetch,
        maxRetries: 0,
        retryDelayMs: 0,
        secDelayMs: 0,
      })

      expect(second.sync?.ok).toBe(true)
      for (const spec of PRIMARY_MARKET_SCHEMAS) {
        const s1 = first.sync!.ingested[spec.schemaId]!
        const s2 = second.sync!.ingested[spec.schemaId]!
        expect(s2.inserted).toBe(0)
        expect(s2.updated).toBe(0)
        expect(s2.unchanged).toBe(s1.count)
        expect(knowledge.schemas.queryRecords(spec.schemaId, { limit: 1000 }).length).toBe(s1.count)
      }
    } finally {
      db.close()
    }
  })

  it('upserts all 4 schemas idempotently over Hono HTTP API and degrades gracefully on partial source failure', async () => {
    const { snapDir, dealsDir, cockpitJson } = seedLocalFixtures()
    const db = new Database(':memory:')
    const knowledge = new KnowledgeMiddlewareStore(db)
    const app = new Hono()
    mountMiddlewareRoutes(app, { knowledge })
    const honoFetch: typeof globalThis.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init)
      return app.fetch(req)
    }

    try {
      // Simulate China RSS 503 outage -> partial status, HTTP sync still 100% ok
      const run1 = await collectPrimaryMarket({
        now: '2026-12-31T06:00:00Z',
        asOfDate: '2026-12-31',
        snapshotsDir: snapDir,
        dealsDir,
        cockpitJsonPath: cockpitJson,
        baseUrl: 'http://127.0.0.1:8900',
        fetchImpl: makeMockFetch(true),
        streamFetchImpl: honoFetch,
        maxRetries: 0,
        retryDelayMs: 0,
        secDelayMs: 0,
      })

      expect(run1.ok).toBe(true)
      expect(run1.status).toBe('partial')
      expect(run1.sync?.target).toBe('http')
      expect(run1.sync?.ok).toBe(true)

      const run2 = await collectPrimaryMarket({
        now: '2026-12-31T06:10:00Z',
        asOfDate: '2026-12-31',
        snapshotsDir: snapDir,
        dealsDir,
        cockpitJsonPath: cockpitJson,
        baseUrl: 'http://127.0.0.1:8900',
        fetchImpl: makeMockFetch(true),
        streamFetchImpl: honoFetch,
        maxRetries: 0,
        retryDelayMs: 0,
        secDelayMs: 0,
      })

      expect(run2.sync?.ok).toBe(true)
      for (const spec of PRIMARY_MARKET_SCHEMAS) {
        const s1 = run1.sync!.ingested[spec.schemaId]!
        const s2 = run2.sync!.ingested[spec.schemaId]!
        expect(s2.inserted).toBe(0)
        expect(s2.updated).toBe(0)
        expect(s2.unchanged).toBe(s1.count)
      }
    } finally {
      db.close()
    }
  })
})

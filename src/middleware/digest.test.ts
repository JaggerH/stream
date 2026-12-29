import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountMiddlewareRoutes } from '../http/middleware-routes.ts'
import { parseCliArgs } from '../install/cli.ts'
import { runDigestCommand } from '../install/middleware-cli.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { detectCrossDayContradictions } from './contradiction.ts'
import {
  buildDailyDigest,
  buildGuaranteedSummary,
  renderDailyDigestMarkdown,
} from './digest.ts'
import {
  PRIMARY_EVENT_CARDS_JSON_SCHEMA,
  PRIMARY_EVENT_CARDS_SCHEMA_ID,
} from './enrich.ts'

describe('daily >=95% compression digest + firstSeenAt lead-time ledger', () => {
  let dir: string
  let db: Database.Database
  let store: KnowledgeMiddlewareStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-digest-'))
    db = new Database(join(dir, 'knowledge.db'))
    store = new KnowledgeMiddlewareStore(db)
    store.schemas.registerSchema({
      schemaId: 'intel_events',
      name: 'Intel Events',
      primaryKey: 'clusterId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })
    store.schemas.registerSchema({
      schemaId: PRIMARY_EVENT_CARDS_SCHEMA_ID,
      name: 'Primary Event Cards',
      primaryKey: 'cardId',
      updatePolicy: 'upsert',
      jsonSchema: PRIMARY_EVENT_CARDS_JSON_SCHEMA,
    })
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('achieves >=95% compression (200 raw -> 8 selected = 0.96), preserves earliest firstSeenAt on consolidation, and includes blindspot + contradictions', async () => {
    const nowIso = '2026-05-05T12:00:00.000Z'

    // Seed 195 distinct routine intel_events + 2 overlapping events + 1 blindspot + 1 pricing + 1 primary card = 200 raw
    const records: Array<Record<string, unknown>> = []
    for (let i = 1; i <= 195; i += 1) {
      records.push({
        clusterId: `evt-routine-${i}`,
        title: `Vendor${i} Publishes Quarterly Firmware${i} Telemetry${i} Bulletin`,
        summary: `Routine bulletin ${i}`,
        primaryUrl: `https://vendor${i}.example.com/item/${i}`,
        primarySourceId: `src-${i % 10}`,
        signalCount: 1,
        echoCount: 1,
        sources: [`src-${i % 10}`],
        bridgingMultiplier: 1,
        isBlindspot: false,
        credibilityTier: 3,
        campTag: i % 2 === 0 ? 'market_news' : 'builder',
        firstSeenAt: `2026-05-05T0${i % 9}:15:00.000Z`,
        observedAt: '2026-05-05T10:00:00.000Z',
      })
    }

    // 2 overlapping events that MUST consolidate and preserve the earliest firstSeenAt (01:05:00Z)
    records.push(
      {
        clusterId: 'evt-overlap-late',
        title: 'Helios Silicon Releases Optical Interconnect Switch Architecture',
        summary: 'Later secondary coverage.',
        primaryUrl: 'https://relay.example.com/helios-switch',
        primarySourceId: 'src-relay',
        signalCount: 2,
        echoCount: 2,
        sources: ['src-relay'],
        bridgingMultiplier: 1.2,
        isBlindspot: false,
        credibilityTier: 2,
        campTag: 'market_news',
        firstSeenAt: '2026-05-05T08:30:00.000Z',
        observedAt: '2026-05-05T09:00:00.000Z',
      },
      {
        clusterId: 'evt-overlap-early',
        title: 'Helios Silicon Releases Optical Interconnect Switch Architecture Benchmark',
        summary: 'Primary release announcement with full latency specs.',
        primaryUrl: 'https://helios.example.com/blog/optical-switch',
        primarySourceId: 'helios-official',
        signalCount: 3,
        echoCount: 4,
        sources: ['helios-official'],
        bridgingMultiplier: 1.5,
        isBlindspot: false,
        credibilityTier: 1,
        campTag: 'frontier_labs',
        firstSeenAt: '2026-05-05T01:05:00.000Z',
        observedAt: '2026-05-05T08:00:00.000Z',
      },
      // 1 dedicated L4 blindspot event
      {
        clusterId: 'evt-blindspot-1',
        title: 'Transformer Grid Lead Times Double Across Midwest Substations',
        summary: 'Only reported by energy infrastructure camp.',
        primaryUrl: 'https://grid.example.com/substations-lead-time',
        primarySourceId: 'grid-watch',
        signalCount: 2,
        echoCount: 3,
        sources: ['grid-watch'],
        bridgingMultiplier: 1,
        isBlindspot: true,
        credibilityTier: 1,
        campTag: 'energy_infra',
        firstSeenAt: '2026-05-05T03:00:00.000Z',
        observedAt: '2026-05-05T09:30:00.000Z',
      },
      // 1 pricing change event (high composite priority)
      {
        clusterId: 'evt-pricing-1',
        title: 'Frontier Cloud Announces 40% API Token Pricing Cut For Reasoning Tier',
        summary: 'New API rates take effect immediately.',
        primaryUrl: 'https://cloud.example.com/pricing-cut',
        primarySourceId: 'cloud-official',
        signalCount: 4,
        echoCount: 5,
        sources: ['cloud-official'],
        bridgingMultiplier: 1.4,
        isBlindspot: false,
        credibilityTier: 1,
        campTag: 'frontier_labs',
        firstSeenAt: '2026-05-05T02:00:00.000Z',
        observedAt: '2026-05-05T11:00:00.000Z',
      },
    )

    store.schemas.writeRecords('intel_events', records, { observedAt: '2026-05-05T10:00:00.000Z' })

    // Add 1 primary_event_card -> total raw = 199 + 1 = 200
    store.schemas.writeRecords(
      PRIMARY_EVENT_CARDS_SCHEMA_ID,
      [
        {
          cardId: 'pec:1',
          investor: 'Apex Ventures',
          company: 'CryoCool Photonics',
          roundAndAmount: 'Series B $150M',
          instrumentType: 'equity',
          plainSummaryZh: '研发液冷与光互连一体化机柜，解决高密度算力散热瓶颈。',
          supplyChainLayer: 'power_cooling',
          firstSeenAt: '2026-05-05T00:30:00.000Z',
          sourceMonitorId: 'mon-apex',
          companyUrl: 'https://cryocool.example.com',
          evidence: 'Series B $150M led by Apex Ventures',
        },
      ],
      { observedAt: '2026-05-05T11:30:00.000Z' },
    )

    // Add a real L3 contradiction inside the 24h window
    store.beliefs.insert({
      id: 'b-old-1',
      entityId: 'entity:vector-db',
      entityName: 'vectordb.example.com',
      claimText: 'VectorDB confirms self-hosted community edition stays free forever.',
      recordedAt: '2026-05-03T10:00:00.000Z',
    })
    const newBelief = store.beliefs.insert({
      id: 'b-new-1',
      entityId: 'entity:vector-db',
      entityName: 'vectordb.example.com',
      claimText: 'VectorDB cancels free self-hosted community edition and requires paid enterprise license.',
      recordedAt: '2026-05-05T10:00:00.000Z',
    })
    await detectCrossDayContradictions(store, [newBelief])

    const digest = buildDailyDigest(store, { hours: 24, limit: 8, nowIso })
    expect(digest.stats.rawEventCount).toBe(200)
    expect(digest.stats.consolidatedEventCount).toBe(199)
    expect(digest.stats.selectedCount).toBe(8)
    expect(digest.stats.compressionRatio).toBe(0.96)
    expect(digest.stats.compressionRatio).toBeGreaterThanOrEqual(0.95)
    expect(digest.stats.earliestFirstSeenAt).toBe('2026-05-05T00:30:00.000Z')

    // Primary card + pricing change + consolidated Helios event must rank at the top
    const consolidatedHelios = digest.cards.find((c) => c.title.includes('Helios Silicon'))
    expect(consolidatedHelios).toBeDefined()
    expect(consolidatedHelios!.firstSeenAt).toBe('2026-05-05T01:05:00.000Z')
    expect(consolidatedHelios!.echoCount).toBe(6)
    expect(consolidatedHelios!.signalCount).toBe(5)
    expect(consolidatedHelios!.campTags.sort()).toEqual(['frontier_labs', 'market_news'])

    expect(digest.blindspotCard).not.toBeNull()
    expect(digest.blindspotCard!.id).toBe('evt-blindspot-1')
    expect(digest.contradictions).toHaveLength(1)
    expect(digest.contradictions[0]!.priorBeliefId).toBe('b-old-1')

    const md = renderDailyDigestMarkdown(digest)
    expect(md).toContain('# Daily Intelligence Digest (24h)')
    expect(md).toContain('96.0%')
    expect(md).toContain('firstSeenAt: 2026-05-05T01:05:00.000Z')
    expect(md).toContain('## L4 Blindspot')
    expect(md).toContain('## L3 Contradictions')
    expect(md).toContain('vectordb.example.com')

    // Verify HTTP route GET /api/v1/digest/daily (JSON + Markdown)
    const app = new Hono()
    mountMiddlewareRoutes(app, { knowledge: store, dataDir: dir })

    const jsonRes = await app.request('/api/v1/digest/daily?hours=24&limit=8')
    expect(jsonRes.status).toBe(200)
    const jsonBody = (await jsonRes.json()) as { ok: boolean; data: { stats: { windowHours: number } } }
    expect(jsonBody.ok).toBe(true)
    expect(jsonBody.data.stats.windowHours).toBe(24)

    const mdRes = await app.request('/api/v1/digest/daily?hours=24&limit=8&format=markdown')
    expect(mdRes.status).toBe(200)
    expect(mdRes.headers.get('content-type')).toContain('text/markdown')
    expect(await mdRes.text()).toContain('# Daily Intelligence Digest (24h)')

    // Verify CLI parsing + execution (`stream digest`)
    const parsed = parseCliArgs(['digest', '--data-dir', dir, '--hours', '24', '--limit', '8', '--format', 'markdown'])
    expect(parsed.error).toBeUndefined()
    expect(parsed.command?.kind).toBe('digest')
    const out: string[] = []
    const code = await runDigestCommand(parsed.command as Extract<NonNullable<typeof parsed.command>, { kind: 'digest' }>, {
      dataDir: dir,
      nowIso,
      io: { stdout: (l) => out.push(l), stderr: () => {} },
    })
    expect(code).toBe(0)
    expect(out.join('\n')).toContain('# Daily Intelligence Digest (24h)')
    expect(out.join('\n')).toContain('96.0%')
  })

  it('filters out ancient backfills (>14d publishedAt), excludes quarterly n_port from Top 8 & blindspotCard, and guarantees non-empty summaries', () => {
    const nowIso = '2026-05-10T12:00:00.000Z'
    store.schemas.registerSchema({
      schemaId: 'primary_sec_filings',
      name: 'Primary SEC Filings',
      primaryKey: 'filingId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })

    // 1. Ancient 2022 blog backfill freshly upserted today -> MUST be rejected!
    // 2. Fresh intel event with empty summary "" -> MUST stay and receive guaranteed non-empty summary!
    store.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'evt-ancient-2022',
          title: '2022 Legacy Blog Archive Post',
          summary: 'Ancient post backfilled today.',
          primaryUrl: 'https://archive.example.com/2022-post',
          primaryDomain: 'archive.example.com',
          primarySourceId: 'src-archive',
          signalCount: 5,
          echoCount: 5,
          credibilityTier: 1,
          publishedAt: '2022-03-15T10:00:00.000Z',
          firstSeenAt: '2026-05-10T09:00:00.000Z',
          observedAt: '2026-05-10T10:00:00.000Z',
        },
        {
          clusterId: 'evt-fresh-empty-summary',
          title: 'Solaris Photonic Chip Ships Volume Samples',
          summary: '',
          primaryUrl: 'https://solaris.example.com/news/samples',
          primaryDomain: 'solaris.example.com',
          primarySourceId: 'src-solaris',
          signalCount: 2,
          echoCount: 2,
          credibilityTier: 1,
          campTag: 'hardware_lab',
          isBlindspot: true,
          publishedAt: '2026-05-10T06:00:00.000Z',
          firstSeenAt: '2026-05-10T06:30:00.000Z',
          observedAt: '2026-05-10T10:00:00.000Z',
        },
      ],
      { observedAt: '2026-05-10T10:00:00.000Z' },
    )

    // 3. Quarterly N-PORT filing (must NOT appear in Top 8 or blindspotCard) + Fresh Form D with empty summary (MAY appear with synthesized summary)
    store.schemas.writeRecords(
      'primary_sec_filings',
      [
        {
          filingId: 'nport-stale-1',
          filingType: 'n_port',
          company: 'Quarterly Mark Corp',
          reportDate: '2026-03-31',
          filingDate: '2026-05-09',
          summary: '',
          firstSeenAt: '2026-05-10T08:00:00.000Z',
        },
        {
          filingId: 'formd-fresh-1',
          filingType: 'form_d',
          form: 'Form D',
          company: 'Zephyr Grid Storage',
          amount: '$120M',
          filingDate: '2026-05-09T14:00:00.000Z',
          summary: '',
          url: 'https://www.sec.gov/Archives/edgar/data/999/formd.xml',
          firstSeenAt: '2026-05-10T07:00:00.000Z',
        },
      ],
      { observedAt: '2026-05-10T10:00:00.000Z' },
    )

    const digest = buildDailyDigest(store, { hours: 24, limit: 8, nowIso })
    const titles = digest.cards.map((c) => c.title)
    expect(titles.some((t) => t.includes('2022 Legacy Blog Archive'))).toBe(false)
    expect(titles.some((t) => t.includes('Quarterly Mark Corp'))).toBe(false)
    expect(titles.some((t) => t.includes('Solaris Photonic Chip'))).toBe(true)
    expect(titles.some((t) => t.includes('Zephyr Grid Storage'))).toBe(true)

    for (const card of digest.cards) {
      expect(card.summary.trim().length).toBeGreaterThan(0)
    }
    expect(digest.blindspotCard).not.toBeNull()
    expect(digest.blindspotCard!.id).toBe('evt-fresh-empty-summary')
    expect(digest.blindspotCard!.summary.trim().length).toBeGreaterThan(0)
  })

  it('M5.2 Fix 1: hard-filters off-topic generalist essays out of Top 8 when on-track candidates exist', () => {
    const nowIso = '2026-12-29T12:00:00.000Z'

    const offTopicEssays = [
      {
        clusterId: 'off-1',
        title: 'Cutting the digital cord: why families are taking weekend retreats',
        summary: 'A personal essay about disconnecting from smartphones during summer vacations.',
        primaryUrl: 'https://general.example.com/digital-cord',
        primaryDomain: 'general.example.com',
        primarySourceId: 'ws-media',
        campTag: 'wall_street_media',
        credibilityTier: 1,
        signalCount: 8,
        echoCount: 8,
        publishedAt: '2026-12-29T11:00:00.000Z',
        firstSeenAt: '2026-12-29T11:00:00.000Z',
        observedAt: '2026-12-29T11:30:00.000Z',
      },
      {
        clusterId: 'off-2',
        title: 'Cuban drones spotted near coastal fishing villages',
        summary: 'Local maritime patrol observers report recreational drone flights near the harbor.',
        primaryUrl: 'https://general.example.com/cuban-drones',
        primaryDomain: 'general.example.com',
        primarySourceId: 'ws-media',
        campTag: 'wall_street_media',
        credibilityTier: 1,
        signalCount: 7,
        echoCount: 7,
        publishedAt: '2026-12-29T11:05:00.000Z',
        firstSeenAt: '2026-12-29T11:05:00.000Z',
        observedAt: '2026-12-29T11:35:00.000Z',
      },
      {
        clusterId: 'off-3',
        title: "'Metropolis' movie classic returns to art-house theaters",
        summary: 'Film historians celebrate the restored silent cinema masterpiece with live orchestra.',
        primaryUrl: 'https://critic.example.com/metropolis-classic',
        primaryDomain: 'critic.example.com',
        primarySourceId: 'critic-feed',
        campTag: 'skeptical_critic',
        credibilityTier: 1,
        signalCount: 6,
        echoCount: 6,
        publishedAt: '2026-12-29T11:10:00.000Z',
        firstSeenAt: '2026-12-29T11:10:00.000Z',
        observedAt: '2026-12-29T11:40:00.000Z',
      },
      {
        clusterId: 'off-4',
        title: 'Is talking to yourself madness? Psychologists weigh in',
        summary: 'Behavioral researchers explain why self-directed speech can help everyday focus.',
        primaryUrl: 'https://magazine.example.com/talking-to-yourself',
        primaryDomain: 'magazine.example.com',
        primarySourceId: 'untagged-mag',
        credibilityTier: 1,
        signalCount: 6,
        echoCount: 6,
        publishedAt: '2026-12-29T11:15:00.000Z',
        firstSeenAt: '2026-12-29T11:15:00.000Z',
        observedAt: '2026-12-29T11:45:00.000Z',
      },
    ]

    const onTrackHeadlines = [
      'Semiconductor Foundry Expands 2nm Wafer Lithography Capacity For GPUs',
      'Hyperscaler Raises Datacenter Capex Guidance To $95B For Liquid Cooling',
      'Open-Source Reasoning Model Cuts Inference Token Pricing By Half',
      'Photonic Interconnect Startup Closes $140M Series B Venture Round',
      'HBM4 Memory Supply Tightens Across Cloud Accelerator Clusters',
      'Nuclear Utility Signs 500MW Substation Power Agreement For Compute Campus',
      'Autonomous Robotics Lab Unveils Tactile Warehouse Manipulation Policy',
      'Compiler Kernel Runtime Delivers 2.4x Faster Quantized LLM Decoding',
    ]
    const onTrackStories = onTrackHeadlines.map((title, idx) => ({
      clusterId: `on-${idx + 1}`,
      title,
      summary: `Substantive industry briefing covering ${title.toLowerCase()} with verified supply-chain and capital metrics.`,
      primaryUrl: `https://semi${idx + 1}.example.com/story-${idx + 1}`,
      primaryDomain: `semi${idx + 1}.example.com`,
      primarySourceId: `semi-${idx + 1}`,
      campTag: idx % 2 === 0 ? 'supply_chain' : 'wall_street_media',
      credibilityTier: 2,
      signalCount: 1,
      echoCount: 1,
      publishedAt: '2026-12-29T09:00:00.000Z',
      firstSeenAt: '2026-12-29T09:00:00.000Z',
      observedAt: '2026-12-29T10:00:00.000Z',
    }))

    store.schemas.writeRecords('intel_events', [...offTopicEssays, ...onTrackStories], {
      observedAt: '2026-12-29T11:45:00.000Z',
    })

    const digest = buildDailyDigest(store, { hours: 24, limit: 8, nowIso })
    expect(digest.cards).toHaveLength(8)
    expect(digest.cards.every((c) => c.onTrack)).toBe(true)
    expect(digest.cards.every((c) => c.relevanceScore > 0)).toBe(true)
    const titles = digest.cards.map((c) => c.title).join(' | ')
    expect(titles).not.toContain('Cutting the digital cord')
    expect(titles).not.toContain('Cuban drones')
    expect(titles).not.toContain('Metropolis')
    expect(titles).not.toContain('talking to yourself')
  })

  it('M5.2 Fix 2: retroactively enriches bare SEC titles/summaries and excludes routine Form 4/6-K from blindspotCard', () => {
    const nowIso = '2026-12-29T12:00:00.000Z'

    store.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'sec-form4-bare',
          title: '4 - Statement of changes in beneficial ownership of securities',
          summary: '0001046179-26-000886 2026-12-28 https://www.sec.gov/Archives/edgar/data/1046179/000104617926000886/0001046179-26-000886-index.htm',
          primaryUrl: 'https://www.sec.gov/Archives/edgar/data/1046179/000104617926000886/0001046179-26-000886-index.htm',
          primaryDomain: 'sec.gov',
          sourceLabel: 'ACME SEMICONDUCTOR CORP (0001046179) (Filer)',
          primarySourceId: 'sec-edgar-acme',
          campTag: 'regulator_sec',
          credibilityTier: 1,
          isBlindspot: true,
          signalCount: 5,
          echoCount: 5,
          publishedAt: '2026-12-28T20:00:00.000Z',
          firstSeenAt: '2026-12-29T08:00:00.000Z',
          observedAt: '2026-12-29T11:00:00.000Z',
        },
        {
          clusterId: 'sec-6k-bare',
          title: '6-K - Report of foreign issuer',
          summary: 'Acc-no: 0001046179-26-000887 https://www.sec.gov/Archives/edgar/data/1046179/000104617926000887/index.htm',
          primaryUrl: 'https://www.sec.gov/Archives/edgar/data/1046179/000104617926000887/index.htm',
          primaryDomain: 'sec.gov',
          primarySourceId: 'sec-edgar-cik',
          campTag: 'regulator_sec',
          credibilityTier: 1,
          isBlindspot: true,
          signalCount: 4,
          echoCount: 4,
          publishedAt: '2026-12-28T21:00:00.000Z',
          firstSeenAt: '2026-12-29T08:30:00.000Z',
          observedAt: '2026-12-29T11:05:00.000Z',
        },
        {
          clusterId: 'real-blindspot-8k',
          title: 'GridPower Corp Announces $2B Datacenter Nuclear PPA In Form 8-K',
          summary: 'GridPower Corp disclosed a twenty-year dedicated nuclear power purchase agreement supplying 600MW to hyperscale AI clusters.',
          primaryUrl: 'https://gridpower.example.com/releases/nuclear-ppa',
          primaryDomain: 'gridpower.example.com',
          primarySourceId: 'energy-wire',
          campTag: 'energy_infra',
          credibilityTier: 1,
          isBlindspot: true,
          signalCount: 2,
          echoCount: 2,
          publishedAt: '2026-12-29T06:00:00.000Z',
          firstSeenAt: '2026-12-29T06:30:00.000Z',
          observedAt: '2026-12-29T10:30:00.000Z',
        },
      ],
      { observedAt: '2026-12-29T11:05:00.000Z' },
    )

    const digest = buildDailyDigest(store, { hours: 24, limit: 8, nowIso })
    const form4Card = digest.cards.find((c) => c.id === 'sec-form4-bare')!
    expect(form4Card).toBeDefined()
    expect(form4Card.title).toBe('[ACME SEMICONDUCTOR CORP] 4 - Statement of changes in beneficial ownership of securities')
    expect(form4Card.summary).not.toContain('https://www.sec.gov/Archives/')
    expect(form4Card.summary.length).toBeGreaterThanOrEqual(35)

    const sixKCard = digest.cards.find((c) => c.id === 'sec-6k-bare')!
    expect(sixKCard).toBeDefined()
    expect(sixKCard.title).toContain('[SEC CIK 1046179]')
    expect(sixKCard.summary).not.toContain('https://www.sec.gov/Archives/')

    // blindspotCard MUST skip routine Form 4 and Form 6-K and select the substantive GridPower 8-K event
    expect(digest.blindspotCard).not.toBeNull()
    expect(digest.blindspotCard!.id).toBe('real-blindspot-8k')
  })

  it('M5.2 Fix 3: prevents over-merging unrelated articles sharing generic tokens (AI/Taiwan/2026) and rejects stub summaries like Credit: DIGITIMES', () => {
    const nowIso = '2026-12-29T12:00:00.000Z'

    // Direct unit check on buildGuaranteedSummary rejecting 17-char photo credit stub
    const fixedStub = buildGuaranteedSummary(
      { summary: 'Credit: DIGITIMES', publishedAt: '2026-12-29T08:00:00.000Z' },
      {
        title: 'Foundry Consortium Unveils Gel-State Battery Packaging Line',
        primaryDomain: 'supply.example.com',
        sourceSchema: 'intel_events',
      },
    )
    expect(fixedStub).not.toMatch(/^Credit:/i)
    expect(fixedStub.length).toBeGreaterThanOrEqual(35)

    store.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'unrelated-1',
          title: 'Foxconn unveils gel-state battery technology in Taiwan AI push 2026',
          summary: 'Credit: DIGITIMES',
          primaryUrl: 'https://supply.example.com/news/gel-state-battery',
          primaryDomain: 'supply.example.com',
          entity: 'supply.example.com',
          primarySourceId: 'supply-feed',
          campTag: 'supply_chain',
          credibilityTier: 2,
          signalCount: 1,
          echoCount: 1,
          publishedAt: '2026-12-29T08:00:00.000Z',
          firstSeenAt: '2026-12-29T08:00:00.000Z',
          observedAt: '2026-12-29T10:00:00.000Z',
        },
        {
          clusterId: 'unrelated-2',
          title: 'Taiwan tech firms see record AI listings in 2026 capital markets',
          summary: 'Photo: Archive',
          primaryUrl: 'https://supply.example.com/news/record-ai-listings',
          primaryDomain: 'supply.example.com',
          entity: 'supply.example.com',
          primarySourceId: 'supply-feed',
          campTag: 'supply_chain',
          credibilityTier: 2,
          signalCount: 1,
          echoCount: 1,
          publishedAt: '2026-12-29T08:30:00.000Z',
          firstSeenAt: '2026-12-29T08:30:00.000Z',
          observedAt: '2026-12-29T10:15:00.000Z',
        },
      ],
      { observedAt: '2026-12-29T10:15:00.000Z' },
    )

    const digest = buildDailyDigest(store, { hours: 24, limit: 8, nowIso })
    // Must stay 2 distinct consolidated events, NEVER collapsed into a mega-cluster!
    expect(digest.stats.rawEventCount).toBe(2)
    expect(digest.stats.consolidatedEventCount).toBe(2)
    expect(digest.cards).toHaveLength(2)
    for (const card of digest.cards) {
      expect(card.mergedCount).toBe(1)
      expect(card.summary.length).toBeGreaterThanOrEqual(35)
      expect(card.summary).not.toMatch(/^(?:Credit|Photo):/i)
    }
  })
})

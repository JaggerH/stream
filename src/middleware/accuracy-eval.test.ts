import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountMiddlewareRoutes } from '../http/middleware-routes.ts'
import { parseCliArgs } from '../install/cli.ts'
import { runEvalAccuracyCommand } from '../install/middleware-cli.ts'
import { ItemStore } from '../item-store.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { UserStore } from '../store/user-store.ts'
import type { StreamItem } from '../types.ts'
import {
  ACCURACY_RUBRIC_VERSION,
  evaluateAccuracy,
  renderAccuracyEvalMarkdown,
} from './accuracy-eval.ts'
import { detectCrossDayContradictions } from './contradiction.ts'
import { PRIMARY_EVENT_CARDS_JSON_SCHEMA, PRIMARY_EVENT_CARDS_SCHEMA_ID } from './enrich.ts'

function makeItem(overrides: Partial<StreamItem> & { id: string; stream_id: string; title: string }): StreamItem {
  return {
    source_type: 'rsshub-bridge',
    source_route: '/feed',
    fetched_at: '2026-05-10T10:00:00.000Z',
    timestamp: '2026-05-10T09:30:00.000Z',
    raw: {},
    ...overrides,
  }
}

describe('Accuracy Rubric v1.1 Evaluator (evaluateAccuracy + HTTP + CLI)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-accuracy-eval-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('scores >= 95/100 (PASS) on a clean, high-signal production-like dataDir and serves HTTP + CLI in json & markdown', async () => {
    const nowIso = '2026-05-10T12:00:00.000Z'

    // 1. Clean cache.db with zero duplicate items
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        makeItem({
          id: 'c-1',
          stream_id: 'feed-a',
          title: 'Helios Silicon Releases Optical Switch',
          url: 'https://helios.example.com/optical-switch',
          fetched_at: '2026-05-10T08:00:00.000Z',
        }),
        makeItem({
          id: 'c-2',
          stream_id: 'feed-b',
          title: 'Aurora Labs Launches Open Inference Runtime',
          url: 'https://aurora.example.com/runtime',
          fetched_at: '2026-05-10T09:00:00.000Z',
        }),
        makeItem({
          id: 'c-3',
          stream_id: 'feed-c',
          title: 'NorthGrid Substation Expansion Approved',
          url: 'https://grid.example.com/expansion',
          fetched_at: '2026-05-10T10:00:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    // 2. Clean stream.db with healthy public feeds
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    userStore.putStream({
      id: 'feed-a',
      label: 'Optical Tech Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://helios.example.com/rss.xml' } }] as never,
      options: { campTag: 'ai_lab' } as never,
    })
    userStore.putChannel({
      id: 'default-timeline',
      label: 'Timeline',
      present: 'timeline',
      stream_ids: ['feed-a'],
      options: {},
    })
    userStore.close()

    // 3. Healthy source-health.json
    writeFileSync(
      join(dir, 'source-health.json'),
      JSON.stringify({
        'feed-a': { state: 'healthy', lastOutcome: 'ok', consecutiveError: 0 },
        'feed-b': { state: 'healthy', lastOutcome: 'ok', consecutiveError: 0 },
        'feed-c': { state: 'healthy', lastOutcome: 'ok', consecutiveError: 0 },
      }),
      'utf8',
    )

    // 4. Populate knowledge.db with L2 folded events, L4 bridged + blindspot, L3 contradictions, consolidated N-PORT
    const db = new Database(join(dir, 'knowledge.db'))
    const store = new KnowledgeMiddlewareStore(db, { allowPrivateHosts: true })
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
    store.schemas.registerSchema({
      schemaId: 'primary_sec_filings',
      name: 'Primary SEC Filings',
      primaryKey: 'filingId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })

    store.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'evt-1',
          title: 'Helios Silicon Releases Optical Switch',
          summary: 'Optical switch cuts datacenter interconnect power by 35%.',
          primaryUrl: 'https://helios.example.com/optical-switch',
          primarySourceId: 'feed-a',
          sources: ['feed-a', 'feed-wsj'],
          campTags: ['ai_lab', 'wall_street_media'],
          signalCount: 2,
          echoCount: 2,
          mergeMethod: 'llm_semantic',
          bridgingStatus: 'cross_camp_consensus',
          bridgingMultiplier: 1.15,
          isBlindspot: false,
          credibilityTier: 1,
          publishedAt: '2026-05-10T07:30:00.000Z',
          firstSeenAt: '2026-05-10T08:00:00.000Z',
          observedAt: '2026-05-10T10:00:00.000Z',
        },
        {
          clusterId: 'evt-2',
          title: 'Aurora Labs Launches Open Inference Runtime',
          summary: 'Open runtime achieves 2x throughput on quantized models.',
          primaryUrl: 'https://aurora.example.com/runtime',
          primarySourceId: 'feed-b',
          sources: ['feed-b', 'feed-critic'],
          campTags: ['ai_lab', 'skeptical_critic'],
          signalCount: 2,
          echoCount: 2,
          mergeMethod: 'lexical_merge',
          bridgingStatus: 'bridging_pair_consensus',
          bridgingMultiplier: 1.35,
          isBlindspot: false,
          credibilityTier: 1,
          publishedAt: '2026-05-10T08:30:00.000Z',
          firstSeenAt: '2026-05-10T09:00:00.000Z',
          observedAt: '2026-05-10T10:30:00.000Z',
        },
        {
          clusterId: 'evt-3',
          title: 'NorthGrid Substation Transformer Lead Times Double',
          summary: 'Single-camp regulatory warning on utility substation transformer shortages.',
          primaryUrl: 'https://grid.example.com/expansion',
          primarySourceId: 'feed-c',
          sources: ['feed-c', 'feed-c2'],
          campTags: ['regulator_sec'],
          signalCount: 2,
          echoCount: 2,
          mergeMethod: 'canonical_url',
          bridgingStatus: 'echo_chamber',
          bridgingMultiplier: 0.65,
          isBlindspot: true,
          credibilityTier: 1,
          publishedAt: '2026-05-10T09:30:00.000Z',
          firstSeenAt: '2026-05-10T10:00:00.000Z',
          observedAt: '2026-05-10T11:00:00.000Z',
        },
      ],
      { observedAt: '2026-05-10T11:00:00.000Z' },
    )

    // Multi-quarter N-PORT for 1 company -> consolidates into 1 clean row in primaryCapitalTable
    store.schemas.writeRecords(
      'primary_sec_filings',
      [
        {
          filingId: 'nport-q1',
          filingType: 'n_port',
          issuer_norm: 'Photonics Systems',
          reportDate: '2026-01-31',
          filingDate: '2026-03-15',
          totalValueUsd: 70_000_000,
          pricePerShare: 289.0,
          nFunds: 4,
        },
        {
          filingId: 'nport-q2',
          filingType: 'n_port',
          issuer_norm: 'Photonics Systems',
          reportDate: '2026-04-30',
          filingDate: '2026-05-05',
          totalValueUsd: 87_800_000,
          pricePerShare: 355.5,
          nFunds: 6,
        },
      ],
      { observedAt: '2026-05-06T00:00:00.000Z' },
    )

    // Two real cross-day L3 contradictions
    store.beliefs.insert({
      id: 'b-old-a',
      entityId: 'entity:vector-engine',
      entityName: 'Vector Engine',
      claimText: 'Vector Engine confirms free developer tier remains open permanently.',
      recordedAt: '2026-05-04T09:00:00.000Z',
    })
    const newA = store.beliefs.insert({
      id: 'b-new-a',
      entityId: 'entity:vector-engine',
      entityName: 'Vector Engine',
      claimText: 'Vector Engine cancels free developer tier and mandates paid enterprise subscription.',
      recordedAt: '2026-05-09T09:00:00.000Z',
    })
    store.beliefs.insert({
      id: 'b-old-b',
      entityId: 'entity:nova-cloud',
      entityName: 'Nova Cloud',
      claimText: 'Nova Cloud Pro API subscription pricing set at $20 per month.',
      recordedAt: '2026-05-05T09:00:00.000Z',
    })
    const newB = store.beliefs.insert({
      id: 'b-new-b',
      entityId: 'entity:nova-cloud',
      entityName: 'Nova Cloud',
      claimText: 'Nova Cloud Pro API subscription pricing raised to $45 per month.',
      recordedAt: '2026-05-09T11:00:00.000Z',
    })
    await detectCrossDayContradictions(store, [newA, newB])

    const report = evaluateAccuracy({
      knowledge: store,
      dataDir: dir,
      hours: 24,
      nowIso,
    })

    expect(report.rubricVersion).toBe(ACCURACY_RUBRIC_VERSION)
    expect(report.passed).toBe(true)
    expect(report.totalScore).toBeGreaterThanOrEqual(95)
    expect(report.dimensions.zeroDuplicates.score).toBe(20)
    expect(report.dimensions.freshnessAndIncrement.score).toBe(20)
    expect(report.dimensions.trackPrecision.score).toBe(20)
    expect(report.dimensions.intelligenceDistillation.score).toBe(25)
    expect(report.dimensions.engineeringHygiene.score).toBe(15)
    expect(report.metrics.capitalTableRows).toBe(1)
    expect(report.metrics.capitalTableDuplicateCompanies).toBe(0)
    expect(report.metrics.l2FoldedEvents7d).toBe(3)
    expect(report.metrics.l4BridgedEvents7d).toBe(2)
    expect(report.metrics.l4FreshBlindspots7d).toBe(1)
    expect(report.metrics.l3Contradictions14d).toBe(2)
    expect(report.metrics.exportSensitiveLeaks).toBe(0)

    const md = renderAccuracyEvalMarkdown(report)
    expect(md).toContain('# Stream Accuracy Evaluation (Rubric v1.1)')
    expect(md).toContain('**PASS**')
    expect(md).toContain('100.0 / 100')

    // Verify HTTP route GET /api/v1/eval/accuracy (JSON + Markdown)
    const app = new Hono()
    mountMiddlewareRoutes(app, { knowledge: store, dataDir: dir })

    const jsonRes = await app.request(
      `/api/v1/eval/accuracy?hours=24&format=json&nowIso=${encodeURIComponent(nowIso)}`,
    )
    expect(jsonRes.status).toBe(200)
    const jsonBody = (await jsonRes.json()) as { ok: boolean; data: { rubricVersion: string; totalScore: number } }
    expect(jsonBody.ok).toBe(true)
    expect(jsonBody.data.rubricVersion).toBe('1.1')
    expect(jsonBody.data.totalScore).toBeGreaterThanOrEqual(85)

    const mdRes = await app.request(
      `/api/v1/eval/accuracy?hours=24&format=markdown&nowIso=${encodeURIComponent(nowIso)}`,
    )
    expect(mdRes.status).toBe(200)
    expect(mdRes.headers.get('content-type')).toContain('text/markdown')
    expect(await mdRes.text()).toContain('# Stream Accuracy Evaluation (Rubric v1.1)')

    db.close()

    // Verify CLI parsing + execution (`stream eval-accuracy`)
    const parsed = parseCliArgs(['eval-accuracy', '--data-dir', dir, '--hours', '24', '--format', 'markdown'])
    expect(parsed.error).toBeUndefined()
    expect(parsed.command?.kind).toBe('eval-accuracy')

    const lines: string[] = []
    const code = await runEvalAccuracyCommand(
      parsed.command as Extract<NonNullable<typeof parsed.command>, { kind: 'eval-accuracy' }>,
      {
        dataDir: dir,
        nowIso,
        io: { stdout: (l) => lines.push(l), stderr: () => {} },
      },
    )
    expect(code).toBe(0)
    expect(lines.join('\n')).toContain('# Stream Accuracy Evaluation (Rubric v1.1)')
    expect(lines.join('\n')).toContain('**PASS**')
  })

  it('penalizes high duplicate ratio, degraded sources, and missing L2/L3/L4 intelligence with top 3 error attributions', () => {
    const nowIso = '2026-05-10T12:00:00.000Z'

    // Seed cache.db with 90% duplicate podcast episodes (mimicking the baseline 88.4% bug)
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    const dupItems: StreamItem[] = []
    for (let tick = 0; tick < 10; tick += 1) {
      for (let ep = 1; ep <= 5; ep += 1) {
        dupItems.push(
          makeItem({
            id: `dup-${tick}-${ep}`,
            stream_id: 'podcast-next-data',
            title: `Episode ${ep}: Weekly Tech Talk`,
            url: `https://podcast.example.com/ep/${ep}`,
            fetched_at: `2026-05-10T0${tick}:00:00.000Z`,
            raw: {
              guid: `ep-${ep}#deadbeef${tick}0`,
              record_key: `ep-${ep}`,
            },
          }),
        )
      }
    }
    itemStore.addMany(dupItems, 'post')
    itemStore.close()

    // Degraded source health
    writeFileSync(
      join(dir, 'source-health.json'),
      JSON.stringify({
        'src-1': { state: 'error', lastOutcome: 'error' },
        'src-2': { state: 'dead', lastOutcome: 'error' },
        'src-3': { state: 'healthy', lastOutcome: 'ok' },
      }),
      'utf8',
    )

    // Minimal knowledge.db with 0 folded events, 0 bridged, 0 blindspots, 0 contradictions
    const db = new Database(join(dir, 'knowledge.db'))
    const store = new KnowledgeMiddlewareStore(db)
    store.schemas.registerSchema({
      schemaId: 'intel_events',
      name: 'Intel Events',
      primaryKey: 'clusterId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })
    store.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'singleton-1',
          title: 'Lone Unfolded News Item',
          summary: 'Single source note.',
          primarySourceId: 'src-3',
          signalCount: 1,
          echoCount: 1,
          sources: ['src-3'],
          mergeMethod: 'singleton',
          bridgingStatus: 'insufficient_samples',
          bridgingMultiplier: 1,
          isBlindspot: false,
          publishedAt: '2026-05-10T08:00:00.000Z',
          firstSeenAt: '2026-05-10T08:00:00.000Z',
          observedAt: '2026-05-10T08:00:00.000Z',
        },
      ],
      { observedAt: '2026-05-10T08:00:00.000Z' },
    )

    const report = evaluateAccuracy({
      knowledge: store,
      dataDir: dir,
      hours: 24,
      nowIso,
    })
    db.close()

    expect(report.passed).toBe(false)
    expect(report.totalScore).toBeLessThan(65)
    expect(report.metrics.cacheDuplicateRatio).toBeGreaterThanOrEqual(0.85)
    expect(report.dimensions.zeroDuplicates.score).toBeLessThanOrEqual(4)
    expect(report.dimensions.intelligenceDistillation.score).toBe(0)
    expect(report.topAttributions.length).toBe(3)
    expect(report.topAttributions[0]!.dimension).toBe('intelligenceDistillation')
    expect(report.topAttributions[1]!.dimension).toBe('zeroDuplicates')
  })

  it('Rubric v1.1 anti-inflation: drops trackPrecision <= 10/20 when 4/8 Top 8 cards are off-topic generalist essays and caps empty primaryCapitalTable', () => {
    const nowIso = '2026-12-29T12:00:00.000Z'
    const db = new Database(join(dir, 'knowledge.db'))
    const store = new KnowledgeMiddlewareStore(db)
    store.schemas.registerSchema({
      schemaId: 'intel_events',
      name: 'Intel Events',
      primaryKey: 'clusterId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })

    // Seed ONLY 4 on-track + 4 off-topic generalist essays (with 0 primaryCapitalTable rows)
    store.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'on-1',
          title: 'Foundry Expands 2nm Wafer Capacity For AI Accelerators',
          summary: 'Leading semiconductor foundry announces new 2nm wafer line for next-generation GPU accelerators.',
          primarySourceId: 'sc-1',
          campTag: 'supply_chain',
          publishedAt: '2026-12-29T08:00:00.000Z',
          firstSeenAt: '2026-12-29T08:00:00.000Z',
          observedAt: '2026-12-29T10:00:00.000Z',
        },
        {
          clusterId: 'on-2',
          title: 'Hyperscaler Raises Datacenter Capex Guidance To $90B',
          summary: 'Cloud infrastructure provider increases annual capital expenditure forecast for liquid-cooled clusters.',
          primarySourceId: 'ws-1',
          campTag: 'wall_street_media',
          publishedAt: '2026-12-29T08:10:00.000Z',
          firstSeenAt: '2026-12-29T08:10:00.000Z',
          observedAt: '2026-12-29T10:10:00.000Z',
        },
        {
          clusterId: 'on-3',
          title: 'Open-Source Reasoning Model Cuts Inference Token Pricing',
          summary: 'New open-weights LLM reduces API inference latency and token pricing by half across benchmarks.',
          primarySourceId: 'lab-1',
          campTag: 'ai_lab',
          publishedAt: '2026-12-29T08:20:00.000Z',
          firstSeenAt: '2026-12-29T08:20:00.000Z',
          observedAt: '2026-12-29T10:20:00.000Z',
        },
        {
          clusterId: 'on-4',
          title: 'Robotics Startup Closes $180M Series B For Warehouse Automation',
          summary: 'Venture-backed robotics firm secures Series B equity round to scale autonomous manipulation systems.',
          primarySourceId: 'vc-1',
          campTag: 'primary_vc',
          publishedAt: '2026-12-29T08:30:00.000Z',
          firstSeenAt: '2026-12-29T08:30:00.000Z',
          observedAt: '2026-12-29T10:30:00.000Z',
        },
        {
          clusterId: 'off-1',
          title: 'Cutting the digital cord during family beach holidays',
          summary: 'A personal lifestyle column exploring weekend smartphone breaks with children at the shore.',
          primarySourceId: 'ws-2',
          campTag: 'wall_street_media',
          publishedAt: '2026-12-29T08:40:00.000Z',
          firstSeenAt: '2026-12-29T08:40:00.000Z',
          observedAt: '2026-12-29T10:40:00.000Z',
        },
        {
          clusterId: 'off-2',
          title: 'Cuban drones seen hovering over coastal fishing boats',
          summary: 'Local harbor observers note hobby quadcopters flying near weekend fishing charters.',
          primarySourceId: 'ws-3',
          campTag: 'wall_street_media',
          publishedAt: '2026-12-29T08:50:00.000Z',
          firstSeenAt: '2026-12-29T08:50:00.000Z',
          observedAt: '2026-12-29T10:50:00.000Z',
        },
        {
          clusterId: 'off-3',
          title: "'Metropolis' movie classic returns for centennial screening",
          summary: 'Cinema historians present a newly restored silent film print accompanied by a live symphony.',
          primarySourceId: 'critic-1',
          campTag: 'skeptical_critic',
          publishedAt: '2026-12-29T09:00:00.000Z',
          firstSeenAt: '2026-12-29T09:00:00.000Z',
          observedAt: '2026-12-29T11:00:00.000Z',
        },
        {
          clusterId: 'off-4',
          title: 'Is talking to yourself madness? Psychologists explain the habit',
          summary: 'Behavioral psychologists discuss why narrating daily chores aloud can reduce everyday stress.',
          primarySourceId: 'general-1',
          publishedAt: '2026-12-29T09:10:00.000Z',
          firstSeenAt: '2026-12-29T09:10:00.000Z',
          observedAt: '2026-12-29T11:10:00.000Z',
        },
      ],
      { observedAt: '2026-12-29T11:10:00.000Z' },
    )

    const report = evaluateAccuracy({
      knowledge: store,
      dataDir: dir,
      hours: 24,
      nowIso,
    })
    db.close()

    expect(report.rubricVersion).toBe('1.1')
    expect(report.metrics.digestOnTrackCards).toBe(4)
    expect(report.metrics.digestOffTrackCards).toBe(4)
    expect(report.metrics.capitalTableRows).toBe(0)
    expect(report.dimensions.trackPrecision.score).toBeLessThanOrEqual(10)
    expect(report.dimensions.trackPrecision.issues.some((i) => i.includes('off-topic'))).toBe(true)
    expect(report.dimensions.trackPrecision.issues.some((i) => i.includes('primaryCapitalTable'))).toBe(true)
  })

  it('Rubric v1.1 freshnessAndIncrement rejects Credit: DIGITIMES 17-char stub summaries, raw EDGAR URLs, and routine Form 4 blindspots', () => {
    const nowIso = '2026-12-29T12:00:00.000Z'
    const report = evaluateAccuracy({
      dataDir: dir,
      hours: 24,
      nowIso,
      digestOverride: {
        stats: {
          rawEventCount: 3,
          consolidatedEventCount: 3,
          selectedCount: 2,
          compressionRatio: 0.3333,
          windowHours: 24,
          generatedAt: nowIso,
          earliestFirstSeenAt: '2026-12-29T08:00:00.000Z',
        },
        cards: [
          {
            id: 'stub-1',
            title: 'Foundry Expands AI Wafer Packaging Line',
            summary: 'Credit: DIGITIMES',
            sourceSchema: 'intel_events',
            primarySourceId: 'supply-feed',
            sources: ['supply-feed'],
            campTags: ['supply_chain'],
            bridgingMultiplier: 1,
            isBlindspot: false,
            isPricingChange: false,
            onTrack: true,
            relevanceScore: 0.9,
            signalCount: 1,
            echoCount: 1,
            mergedCount: 1,
            score: 30,
            firstSeenAt: '2026-12-29T08:00:00.000Z',
            publishedAt: '2026-12-29T08:00:00.000Z',
            observedAt: '2026-12-29T10:00:00.000Z',
          },
          {
            id: 'edgar-url-1',
            title: '6-K - Report of foreign issuer',
            summary: '0001046179-26-000886 2026-12-28 https://www.sec.gov/Archives/edgar/data/1046179/index.htm',
            sourceSchema: 'intel_events',
            primarySourceId: 'sec-feed',
            sources: ['sec-feed'],
            campTags: ['regulator_sec'],
            bridgingMultiplier: 1,
            isBlindspot: false,
            isPricingChange: false,
            onTrack: true,
            relevanceScore: 0.85,
            signalCount: 1,
            echoCount: 1,
            mergedCount: 1,
            score: 25,
            firstSeenAt: '2026-12-29T09:00:00.000Z',
            publishedAt: '2026-12-29T09:00:00.000Z',
            observedAt: '2026-12-29T10:30:00.000Z',
          },
        ],
        blindspotCard: {
          id: 'bs-form4',
          title: '4 - Statement of changes in beneficial ownership of securities',
          summary: '0001046179-26-000889 https://www.sec.gov/Archives/edgar/data/1046179/form4.htm',
          sourceSchema: 'intel_events',
          primarySourceId: 'sec-feed',
          sources: ['sec-feed'],
          campTags: ['regulator_sec'],
          bridgingMultiplier: 1,
          isBlindspot: true,
          isPricingChange: false,
          onTrack: true,
          relevanceScore: 0.8,
          signalCount: 1,
          echoCount: 1,
          mergedCount: 1,
          score: 20,
          firstSeenAt: '2026-12-29T09:15:00.000Z',
          publishedAt: '2026-12-29T09:15:00.000Z',
          observedAt: '2026-12-29T10:45:00.000Z',
        },
        contradictions: [],
      },
    })

    expect(report.metrics.digestStubSummaryCards).toBe(3)
    expect(report.metrics.blindspotInvalid).toBe(true)
    expect(report.dimensions.freshnessAndIncrement.score).toBeLessThanOrEqual(9)
    expect(
      report.dimensions.freshnessAndIncrement.issues.some((i) => i.includes('substantive summary')),
    ).toBe(true)
    expect(
      report.dimensions.freshnessAndIncrement.issues.some((i) => i.includes('blindspotCard')),
    ).toBe(true)
  })
})

import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountMiddlewareRoutes } from '../http/middleware-routes.ts'
import { ItemStore } from '../item-store.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { UserStore } from '../store/user-store.ts'
import type { StreamItem } from '../types.ts'
import { runMiddlewareCycle } from './cycle.ts'
import type { SafeFetchResponseFn } from './diff/poller.ts'

function makeStreamItem(overrides: Partial<StreamItem> & { id: string; stream_id: string; title: string }): StreamItem {
  return {
    source_type: 'rsshub-bridge',
    source_route: '/feed',
    fetched_at: '2026-05-01T10:00:00.000Z',
    timestamp: '2026-05-01T09:30:00.000Z',
    raw: {},
    ...overrides,
  }
}

describe('runMiddlewareCycle (Harvest -> L2-L5)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-cycle-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('scans stream.db + cache.db, folds duplicates, resolves provenance, persists L3 & L5, and exposes sources/health', async () => {
    // Seed stream.db (streams metadata)
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    userStore.putStream({
      id: 'stream-sec-edgar',
      label: 'SEC EDGAR Filings',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [],
      options: { campTag: 'institutional' } as never,
    })
    userStore.putStream({
      id: 'stream-tech-news',
      label: 'Tech News Digest',
      strategy: 'fanout',
      cadence_seconds: 1800,
      members: [],
      options: { campTag: 'market_news' } as never,
    })
    userStore.close()

    // Seed cache.db with 3 items: 2 covering the same SEC 10-Q filing (canonical URL dup -> folded), 1 OpenAI launch
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        makeStreamItem({
          id: 'item-sec-1',
          stream_id: 'stream-sec-edgar',
          source_id: 'feed-url',
          title: 'Example Corp Files Q1 Form 10-Q With SEC',
          url: 'https://www.sec.gov/Archives/edgar/data/0001045810/000104581026000001/filing.htm',
          body_text: 'Quarterly report Form 10-Q filed with the Securities and Exchange Commission.',
          fetched_at: '2026-05-01T10:00:00.000Z',
          timestamp: '2026-05-01T09:30:00.000Z',
        }),
        makeStreamItem({
          id: 'item-sec-2',
          stream_id: 'stream-tech-news',
          source_id: 'feed-url',
          title: 'Coverage: Example Corp Files Q1 Form 10-Q With SEC',
          url: 'https://www.sec.gov/Archives/edgar/data/0001045810/000104581026000001/filing.htm?utm_source=digest',
          body_text: 'Market recap linking directly to the SEC 10-Q filing.',
          fetched_at: '2026-05-01T10:05:00.000Z',
          timestamp: '2026-05-01T09:45:00.000Z',
        }),
        makeStreamItem({
          id: 'item-ai-1',
          stream_id: 'stream-tech-news',
          source_id: 'openai-official',
          title: 'OpenAI Releases New Reasoning Benchmark',
          url: 'https://openai.com/index/new-reasoning-benchmark/',
          body_text: 'Official announcement detailing the reasoning benchmark evaluation suite.',
          fetched_at: '2026-05-01T10:10:00.000Z',
          timestamp: '2026-05-01T10:00:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    // Register a webhook subscriber before running the cycle
    const preDb = new Database(join(dir, 'knowledge.db'))
    const preKnowledge = new KnowledgeMiddlewareStore(preDb, { allowPrivateHosts: true })
    preKnowledge.webhooks.store.createSubscription({
      name: 'cycle-consumer',
      webhookUrl: 'https://hooks.example.com/cycle',
      filter: { eventTypes: ['signals.batch'] },
    })
    preDb.close()

    const webhookCalls: string[] = []
    const webhookFetch = vi.fn(async (url: string) => {
      webhookCalls.push(url)
      return { status: 200, ok: true, text: async () => 'accepted' }
    })

    const fetchResponse: SafeFetchResponseFn = async (url) => {
      if (url.endsWith('.json')) {
        return new Response(JSON.stringify([{ id: 'm1', name: 'Model One' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('<html><body><article><p>Release notes v1.0 are now published.</p></article></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }

    const report = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      dispatchWebhooks: true,
      allowPrivateHosts: true,
      fetchResponse,
      webhookFetch,
      monitorsConfig: {
        catalogMonitors: [
          { id: 'models', url: 'https://api.example.com/models.json', schemaId: 'catalog_models', idField: 'id' },
        ],
        pageMonitors: [
          { id: 'changelog', url: 'https://docs.example.com/changelog', schemaId: 'page_changelog' },
        ],
        bridgingPolicy: {
          declaredCamps: ['institutional', 'market_news'],
          minTotalSamples: 2,
          minPerCampSamples: 1,
        },
      },
      now: () => '2026-05-01T11:00:00.000Z',
    })

    expect(report.scannedItems).toBe(3)
    expect(report.rawItemCount).toBe(3)
    expect(report.clustersFormed).toBe(2)
    expect(report.clusterCount).toBe(2)
    expect(report.foldedItems).toBe(1)
    expect(report.foldedCount).toBe(1)
    expect(report.foldRate).toBeCloseTo(1 / 3, 3)
    expect(report.clusterMethod).toBe('deterministic')
    expect(report.provenanceResolved).toBe(2)
    expect(report.recordsWritten).toBe(2)
    expect(report.beliefsWritten).toBe(2)
    expect(report.l5SourcesUpdated).toBeGreaterThanOrEqual(3)
    expect(report.catalogMonitors).toHaveLength(1)
    expect(report.catalogMonitors[0]!.status).toBe('baseline_initialized')
    expect(report.pageMonitors).toHaveLength(1)
    expect(report.pageMonitors[0]!.status).toBe('baseline_initialized')
    expect(report.webhooksDispatched).toBe(1)
    expect(report.watermarkUpdated).toBe(true)
    expect(webhookCalls).toEqual(['https://hooks.example.com/cycle'])

    // Verify L3 records, L3 beliefs, and GET /api/v1/sources/health
    const db = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db)
    const events = knowledge.schemas.queryRecords('intel_events')
    expect(events).toHaveLength(2)
    expect(events.some((e) => e.data.matchedDomain === 'sec.gov')).toBe(true)
    expect(events.some((e) => e.data.matchedDomain === 'openai.com')).toBe(true)

    const beliefs = knowledge.beliefs.queryGraph({ namespace: 'default' })
    expect(beliefs).toHaveLength(2)

    const app = new Hono()
    mountMiddlewareRoutes(app, { knowledge })
    const healthRes = await app.request('/api/v1/sources/health')
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as { ok: boolean; data: { sources: Array<{ sourceId: string }> } }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.data.sources.length).toBeGreaterThanOrEqual(3)
    const healthIds = healthJson.data.sources.map((s) => s.sourceId)
    expect(healthIds).toContain('stream-sec-edgar')
    expect(healthIds).toContain('openai-official')
    db.close()

    // Second consecutive cycle without new items respects watermark -> 0 scanned items
    const report2 = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      now: () => '2026-05-01T11:10:00.000Z',
    })
    expect(report2.scannedItems).toBe(0)
    expect(report2.clustersFormed).toBe(0)
  })

  it('uses LLM semantic clustering when llmConfig is provided and gracefully falls back on error', async () => {
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        makeStreamItem({
          id: 'i1',
          stream_id: 'src-en',
          title: 'OpenWrt 25.12.7 Released With Security Fixes',
          url: 'https://openwrt.org/releases/25.12.7',
          body_text: 'Official OpenWrt 25.12.7 release notes.',
          fetched_at: '2026-05-02T10:00:00.000Z',
        }),
        makeStreamItem({
          id: 'i2',
          stream_id: 'src-zh',
          title: 'OpenWrt 25.12.7 正式发布并修复安全漏洞',
          url: 'https://news.example.com/openwrt-25-12-7',
          body_text: '中文报道 OpenWrt 25.12.7 发布及安全修复。',
          fetched_at: '2026-05-02T10:05:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    const llmFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ groups: [[0, 1]] }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const report = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      llmConfig: {
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'test-key',
        model: 'test-model',
        fetchImpl: llmFetch as unknown as typeof fetch,
      },
      now: () => '2026-05-02T11:00:00.000Z',
    })

    expect(report.clusterMethod).toBe('llm')
    expect(report.scannedItems).toBe(2)
    expect(report.clustersFormed).toBe(1)
    expect(report.foldedItems).toBe(1)
    expect(report.foldRate).toBe(0.5)
    expect(llmFetch).toHaveBeenCalledTimes(1)
  })

  it('enforces strict channel isolation (--channel by id or label) and isolates watermarks per channel/namespace', async () => {
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    userStore.putStream({
      id: 'feed-url-main-ai',
      label: 'AI Main Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [],
      options: {},
    })
    userStore.putStream({
      id: 'feed-url-dev-eng',
      label: 'Engineering Blog',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [],
      options: {},
    })
    userStore.putStream({
      id: 'feed-url-crypto-sec',
      label: 'Chain Security Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [],
      options: {},
    })
    userStore.putChannel({
      id: 'default-timeline',
      label: 'Main Timeline',
      present: 'timeline',
      stream_ids: ['feed-url-main-ai'],
      options: {},
    })
    userStore.putChannel({
      id: 'dev-engineering',
      label: 'Dev Engineering',
      present: 'timeline',
      stream_ids: ['feed-url-dev-eng'],
      options: {},
    })
    userStore.putChannel({
      id: 'crypto-security',
      label: 'Crypto Security',
      present: 'timeline',
      stream_ids: ['feed-url-crypto-sec'],
      options: {},
    })
    userStore.close()

    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        makeStreamItem({
          id: 'main-1',
          stream_id: 'feed-url-main-ai',
          source_id: 'feed-url',
          title: 'OpenAI Announces Next-Gen Inference Engine',
          url: 'https://openai.com/index/inference-engine',
          body_text: 'Official inference announcement.',
          fetched_at: '2026-05-03T10:00:00.000Z',
        }),
        makeStreamItem({
          id: 'dev-1',
          stream_id: 'feed-url-dev-eng',
          source_id: 'feed-url',
          title: 'Sandbox Runtime Internal Architecture Notes',
          url: 'https://dev.example.org/sandbox-notes',
          body_text: 'Engineering deep dive.',
          fetched_at: '2026-05-03T10:01:00.000Z',
        }),
        makeStreamItem({
          id: 'sec-1',
          stream_id: 'feed-url-crypto-sec',
          source_id: 'feed-url',
          title: 'Bridge Contract Exploit Postmortem',
          url: 'https://alerts.example.org/bridge-exploit',
          body_text: 'On-chain incident report.',
          fetched_at: '2026-05-03T10:02:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    // 1. Run cycle scoped ONLY to default-timeline
    const mainReport = await runMiddlewareCycle({
      dataDir: dir,
      channels: ['default-timeline'],
      namespace: 'ai-main',
      sinceHours: 24,
      now: () => '2026-05-03T11:00:00.000Z',
    })
    expect(mainReport.scannedItems).toBe(1)
    expect(mainReport.clustersFormed).toBe(1)

    const db1 = new Database(join(dir, 'knowledge.db'))
    const k1 = new KnowledgeMiddlewareStore(db1)
    const events1 = k1.schemas.queryRecords('intel_events')
    expect(events1).toHaveLength(1)
    expect(events1[0]!.data.primarySourceId).toBe('feed-url-main-ai')
    expect(events1[0]!.data.title).toContain('Inference Engine')
    db1.close()

    // 2. Re-running default-timeline respects its own watermark -> 0 items
    const mainAgain = await runMiddlewareCycle({
      dataDir: dir,
      channels: ['default-timeline'],
      namespace: 'ai-main',
      sinceHours: 24,
      now: () => '2026-05-03T11:05:00.000Z',
    })
    expect(mainAgain.scannedItems).toBe(0)

    // 3. Running a DIFFERENT channel (matched by label!) has an independent watermark and scans its own item
    const devReport = await runMiddlewareCycle({
      dataDir: dir,
      channels: ['Dev Engineering'],
      namespace: 'dev-eng',
      sinceHours: 24,
      now: () => '2026-05-03T11:06:00.000Z',
    })
    expect(devReport.scannedItems).toBe(1)
    expect(devReport.clustersFormed).toBe(1)
  })

  it('maps sourceMeta + domain fallback to campTag/credibilityTier, activates L4 bridging & blindspots, and preserves firstSeenAt', async () => {
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    const sharedEventUrl = 'https://openai.com/index/frontier-eval-2026'
    const blindspotUrl = 'https://anthropic.com/news/internal-safety-framework'

    itemStore.addMany(
      [
        // Event A: covered across 4 camps (6 signals total -> qualifies for L4 cross_camp_consensus)
        makeStreamItem({
          id: 'ev-a-1',
          stream_id: 'feed-url-openai',
          source_id: 'feed-url',
          title: 'Frontier Evaluation Suite Released',
          url: sharedEventUrl,
          body_text: 'Official lab benchmark publication.',
          fetched_at: '2026-05-04T08:00:00.000Z',
          timestamp: '2026-05-04T07:50:00.000Z',
        }),
        makeStreamItem({
          id: 'ev-a-2',
          stream_id: 'feed-url-deepmind',
          source_id: 'feed-url',
          title: 'Frontier Evaluation Suite Benchmarks Review',
          url: `${sharedEventUrl}?utm_source=lab`,
          body_text: 'Peer AI lab review of the evaluation suite.',
          fetched_at: '2026-05-04T08:15:00.000Z',
          timestamp: '2026-05-04T08:10:00.000Z',
        }),
        makeStreamItem({
          id: 'ev-a-3',
          stream_id: 'feed-url-ws-journal',
          source_id: 'feed-url',
          title: 'Wall Street Reaction to Frontier Evaluation Suite',
          url: `${sharedEventUrl}?ref=wsj`,
          body_text: 'Market analysis of frontier eval results.',
          fetched_at: '2026-05-04T08:30:00.000Z',
          timestamp: '2026-05-04T08:25:00.000Z',
        }),
        makeStreamItem({
          id: 'ev-a-4',
          stream_id: 'feed-url-fin-times',
          source_id: 'feed-url',
          title: 'Investors Weigh Frontier Evaluation Suite',
          url: `${sharedEventUrl}?utm_medium=ft`,
          body_text: 'Institutional investor coverage.',
          fetched_at: '2026-05-04T08:40:00.000Z',
          timestamp: '2026-05-04T08:35:00.000Z',
        }),
        makeStreamItem({
          id: 'ev-a-5',
          stream_id: 'feed-url-critic-1',
          source_id: 'feed-url',
          title: 'Skeptical Critique of Frontier Evaluation Methodology',
          url: `${sharedEventUrl}?utm_campaign=critic`,
          body_text: 'Independent critic examining benchmark flaws.',
          fetched_at: '2026-05-04T08:50:00.000Z',
          timestamp: '2026-05-04T08:45:00.000Z',
        }),
        makeStreamItem({
          id: 'ev-a-6',
          stream_id: 'feed-url-critic-2',
          source_id: 'feed-url',
          title: 'Why Frontier Benchmarks Overstate Reasoning',
          url: `${sharedEventUrl}?fbclid=xyz`,
          body_text: 'Second independent critique.',
          fetched_at: '2026-05-04T09:00:00.000Z',
          timestamp: '2026-05-04T08:55:00.000Z',
        }),

        // Event B: discussed ONLY by ai_lab (2 signals, 0 from wall_street_media/skeptical_critic/regulator_sec -> blindspot!)
        makeStreamItem({
          id: 'ev-b-1',
          stream_id: 'feed-url-openai',
          source_id: 'feed-url',
          title: 'Lab Internal Alignment Protocol Update',
          url: blindspotUrl,
          body_text: 'First lab post on internal alignment protocol.',
          fetched_at: '2026-05-04T09:10:00.000Z',
          timestamp: '2026-05-04T09:05:00.000Z',
        }),
        makeStreamItem({
          id: 'ev-b-2',
          stream_id: 'feed-url-deepmind',
          source_id: 'feed-url',
          title: 'Companion Note on Lab Internal Alignment Protocol Update',
          url: `${blindspotUrl}?utm_source=companion`,
          body_text: 'Second lab post on internal alignment protocol.',
          fetched_at: '2026-05-04T09:20:00.000Z',
          timestamp: '2026-05-04T09:15:00.000Z',
        }),

        // Event C: unmatched streamId -> resolved via `domains` fallback (sec.gov -> regulator_sec, tier 1)
        makeStreamItem({
          id: 'ev-c-1',
          stream_id: 'feed-url-unlisted-filing',
          source_id: 'feed-url',
          title: 'Quarterly 10-Q Risk Factor Filing',
          url: 'https://www.sec.gov/Archives/edgar/data/0001234567/filing.htm',
          body_text: 'SEC quarterly regulatory disclosure.',
          fetched_at: '2026-05-04T09:30:00.000Z',
          timestamp: '2026-05-04T09:25:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    const report = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      sourceMeta: {
        'feed-url-openai': { campTag: 'ai_lab', credibilityTier: 1, role: 'official' },
        'feed-url-deepmind': { campTag: 'ai_lab', credibilityTier: 1, role: 'official' },
        'feed-url-ws-journal': { campTag: 'wall_street_media', credibilityTier: 2 },
        'feed-url-fin-times': { campTag: 'wall_street_media', credibilityTier: 2 },
        'feed-url-critic-1': { campTag: 'skeptical_critic', credibilityTier: 2 },
        'feed-url-critic-2': { campTag: 'skeptical_critic', credibilityTier: 3 },
      },
      domains: {
        'sec.gov': { campTag: 'regulator_sec', credibilityTier: 1 },
      },
      now: () => '2026-05-04T10:00:00.000Z',
    })

    expect(report.scannedItems).toBe(9)
    expect(report.clustersFormed).toBe(3)
    expect(report.blindspotsDetected).toBeGreaterThan(0)

    const db = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db)

    // 1. knowledge_beliefs.camp_tag is 100% non-null!
    const beliefs = knowledge.beliefs.queryGraph({ namespace: 'default' })
    expect(beliefs).toHaveLength(3)
    for (const b of beliefs) {
      expect(b.campTag).toBeTruthy()
    }
    expect(beliefs.map((b) => b.campTag).sort()).toEqual(['ai_lab', 'ai_lab', 'regulator_sec'])

    // 2. intel_events carries campTag, credibilityTier, bridgingStatus, isBlindspot, firstSeenAt, penetratedFromAggregator
    const events = knowledge.schemas.queryRecords('intel_events')
    expect(events).toHaveLength(3)

    const multiCampEvent = events.find((e) => e.data.primaryUrl === sharedEventUrl)!
    expect(multiCampEvent).toBeDefined()
    expect(multiCampEvent.data.campTag).toBe('ai_lab')
    expect(multiCampEvent.data.credibilityTier).toBe(1)
    expect(multiCampEvent.data.bridgingStatus).toBe('cross_camp_consensus')
    expect(multiCampEvent.data.bridgingStatus).not.toBe('neutral_undeclared')
    expect(multiCampEvent.data.isBlindspot).toBe(false)
    expect(multiCampEvent.data.firstSeenAt).toBe('2026-05-04T08:00:00.000Z')
    expect(multiCampEvent.data.penetratedFromAggregator).toBe(false)

    const blindspotEvent = events.find((e) => e.data.primaryUrl === blindspotUrl)!
    expect(blindspotEvent).toBeDefined()
    expect(blindspotEvent.data.isBlindspot).toBe(true)
    expect(blindspotEvent.data.campTag).toBe('ai_lab')
    expect(blindspotEvent.data.firstSeenAt).toBe('2026-05-04T09:10:00.000Z')

    const secEvent = events.find((e) => e.data.matchedDomain === 'sec.gov')!
    expect(secEvent).toBeDefined()
    expect(secEvent.data.campTag).toBe('regulator_sec')
    expect(secEvent.data.credibilityTier).toBe(1)
    expect(secEvent.data.firstSeenAt).toBe('2026-05-04T09:30:00.000Z')
    db.close()

    // 3. Re-ingesting a later echo of the same cluster preserves the original earlier firstSeenAt!
    const itemStore2 = new ItemStore(join(dir, 'cache.db'))
    itemStore2.addMany(
      [
        makeStreamItem({
          id: 'ev-c-2',
          stream_id: 'feed-url-unlisted-filing',
          source_id: 'feed-url',
          title: 'Quarterly 10-Q Risk Factor Filing (Later Mirror)',
          url: 'https://www.sec.gov/Archives/edgar/data/0001234567/filing.htm?utm_source=mirror',
          body_text: 'Mirror copy captured later.',
          fetched_at: '2026-05-04T10:30:00.000Z',
          timestamp: '2026-05-04T09:25:00.000Z',
        }),
      ],
      'post',
    )
    itemStore2.close()

    await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      domains: { 'sec.gov': { campTag: 'regulator_sec', credibilityTier: 1 } },
      now: () => '2026-05-04T11:00:00.000Z',
    })

    const db2 = new Database(join(dir, 'knowledge.db'))
    const k2 = new KnowledgeMiddlewareStore(db2)
    const secEventAfter = k2.schemas.queryRecords('intel_events').find((e) => e.data.matchedDomain === 'sec.gov')!
    expect(secEventAfter.data.firstSeenAt).toBe('2026-05-04T09:30:00.000Z')
    db2.close()
  })

  it('penetrates outbound primary links from body_html, raw.description, raw.comments, and aggregator streams (penetratedFromAggregator = true)', async () => {
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    userStore.putStream({
      id: 'feed-url-hn-frontpage',
      label: 'HN Frontpage',
      strategy: 'fanout',
      cadence_seconds: 1800,
      members: [{ plugin: 'feed', source: '@streamapp/feed/feed-url', params: { url: 'https://hnrss.org/frontpage' } }],
      options: {},
    })
    userStore.close()

    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        // Case 1: Reddit discussion URL whose primary link lives inside body_html <a href="...">
        makeStreamItem({
          id: 'agg-reddit-1',
          stream_id: 'feed-url-reddit-ml',
          source_id: 'feed-url',
          title: 'Anthropic Publishes Interpretability Paper',
          url: 'https://www.reddit.com/r/MachineLearning/comments/abc123/anthropic_paper/',
          body_html:
            '<table><tr><td><a href="https://anthropic.com/research/interpretability-2026">[link]</a></td><td><a href="https://www.reddit.com/r/MachineLearning/comments/abc123/">[comments]</a></td></tr></table>',
          body_text: '[link] [comments]',
          fetched_at: '2026-05-05T09:00:00.000Z',
        }),
        // Case 2: hnrss.org aggregator stream with external article link + <comments> discussion thread
        makeStreamItem({
          id: 'agg-hn-1',
          stream_id: 'feed-url-hn-frontpage',
          source_id: 'feed-url',
          title: 'SQLite Performance Deep Dive',
          url: 'https://sqlite.org/articles/wal-deep-dive.html',
          body_html: '<p>Discussion thread: <a href="https://discussion.example/item?id=998877">Comments</a></p>',
          body_text: 'Discussion thread: Comments',
          raw: {
            comments: 'https://discussion.example/item?id=998877',
            description: '<p>Points: 310</p>',
          },
          fetched_at: '2026-05-05T09:10:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    const report = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      sourceMeta: {
        'feed-url-reddit-ml': { campTag: 'community', credibilityTier: 3, role: 'aggregator' },
        'feed-url-hn-frontpage': { campTag: 'engineering_community', credibilityTier: 3, role: 'aggregator' },
      },
      now: () => '2026-05-05T10:00:00.000Z',
    })

    expect(report.scannedItems).toBe(2)
    expect(report.clustersFormed).toBe(2)
    expect(report.provenanceResolved).toBe(2)

    const db = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db)
    const events = knowledge.schemas.queryRecords('intel_events')
    expect(events).toHaveLength(2)

    const redditEvent = events.find((e) => e.data.primaryDomain === 'anthropic.com')!
    expect(redditEvent).toBeDefined()
    expect(redditEvent.data.penetratedFromAggregator).toBe(true)
    expect(redditEvent.data.primaryUrl).toBe('https://anthropic.com/research/interpretability-2026')
    expect(redditEvent.data.matchedDomain).toBe('anthropic.com')

    const hnEvent = events.find((e) => e.data.primaryDomain === 'sqlite.org')!
    expect(hnEvent).toBeDefined()
    expect(hnEvent.data.penetratedFromAggregator).toBe(true)
    expect(hnEvent.data.primaryUrl).toBe('https://sqlite.org/articles/wal-deep-dive.html')
    expect(hnEvent.data.matchedDomain).toBe('sqlite.org')
    db.close()
  })

  it('folds stories across separate 30m cycles via trailing 48h L2 lookup, upgrades L4 bridging to cross_camp_consensus, and detects 48h pool blindspots', async () => {
    const sourceMeta = {
      'feed-lab': { campTag: 'ai_lab', credibilityTier: 1 as const, role: 'official' },
      'feed-wsj': { campTag: 'wall_street_media', credibilityTier: 2 as const },
      'feed-reg': { campTag: 'regulator_sec', credibilityTier: 1 as const },
    }

    // Cycle 1 (10:00): Outlet 1 (ai_lab) publishes Story A + Regulator (regulator_sec, T1) publishes Story B
    const itemStore1 = new ItemStore(join(dir, 'cache.db'))
    itemStore1.addMany(
      [
        makeStreamItem({
          id: 'cross-c1-1',
          stream_id: 'feed-lab',
          source_id: 'feed-url',
          title: 'Orion Labs Launches Photonic Matrix Accelerator Architecture',
          url: 'https://orion.example.com/blog/photonic-matrix-accelerator',
          body_text: 'Official launch of the Photonic Matrix Accelerator.',
          fetched_at: '2026-05-06T09:50:00.000Z',
          timestamp: '2026-05-06T09:45:00.000Z',
        }),
        makeStreamItem({
          id: 'cross-c1-2',
          stream_id: 'feed-reg',
          source_id: 'feed-url',
          title: 'Grid Regulator Mandates Substation Transformer Reserve Standards',
          url: 'https://regulator.example.gov/notices/substation-reserve',
          body_text: 'New mandatory reserve standards for high-voltage substations.',
          fetched_at: '2026-05-06T09:55:00.000Z',
          timestamp: '2026-05-06T09:50:00.000Z',
        }),
      ],
      'post',
    )
    itemStore1.close()

    const r1 = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      sourceMeta,
      now: () => '2026-05-06T10:00:00.000Z',
    })
    expect(r1.clustersFormed).toBe(2)
    expect(r1.blindspotsDetected).toBeGreaterThanOrEqual(1)

    // Cycle 2 (10:45): Outlet 2 (wall_street_media) covers the exact same Story A from a DIFFERENT URL
    const itemStore2 = new ItemStore(join(dir, 'cache.db'))
    itemStore2.addMany(
      [
        makeStreamItem({
          id: 'cross-c2-1',
          stream_id: 'feed-wsj',
          source_id: 'feed-url',
          title: 'Wall Street Reacts as Orion Labs Launches Photonic Matrix Accelerator Architecture',
          url: 'https://markets.example.com/articles/orion-photonic-matrix-launch',
          body_text: 'Market analysis of Orion Labs Photonic Matrix Accelerator launch.',
          fetched_at: '2026-05-06T10:40:00.000Z',
          timestamp: '2026-05-06T10:35:00.000Z',
        }),
      ],
      'post',
    )
    itemStore2.close()

    const r2 = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      sourceMeta,
      now: () => '2026-05-06T10:45:00.000Z',
    })
    expect(r2.scannedItems).toBe(1)
    expect(r2.foldedItems).toBe(1)
    // Story B from Cycle 1 stays in the active 48h pool as an unresolved Tier-1 blindspot
    expect(r2.blindspotsDetected).toBeGreaterThanOrEqual(1)

    const db = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db)
    const events = knowledge.schemas.queryRecords('intel_events')
    // Folded into Cycle 1's cluster rather than creating a duplicate singleton!
    expect(events).toHaveLength(2)

    const orionEvent = events.find((e) => String(e.data.title).includes('Orion Labs'))!
    expect(orionEvent).toBeDefined()
    expect(orionEvent.data.signalCount).toBe(2)
    expect(orionEvent.data.mergeMethod).toBe('lexical_merge')
    expect((orionEvent.data.sources as string[]).sort()).toEqual(['feed-lab', 'feed-wsj'])
    expect((orionEvent.data.campTags as string[]).sort()).toEqual(['ai_lab', 'wall_street_media'])
    expect(orionEvent.data.bridgingStatus).toBe('cross_camp_consensus')
    expect(orionEvent.data.bridgingMultiplier).toBe(1.15)
    expect(orionEvent.data.isBlindspot).toBe(false)
    expect(orionEvent.data.firstSeenAt).toBe('2026-05-06T09:50:00.000Z')
    db.close()
  })

  it('M5.2 Fix 4: folds cross-camp stories from two distinct publishers with generic source_id "feed:feed-url" and persists L4 bridged status (both live and legacy 48h backfill)', async () => {
    const sourceMeta = {
      'stream-supply-wire': { campTag: 'supply_chain', credibilityTier: 2 as const },
      'stream-market-wire': { campTag: 'wall_street_media', credibilityTier: 2 as const },
      'stream-sec-edgar': { campTag: 'regulator_sec', credibilityTier: 1 as const },
    }

    // 1. Live cross-camp story where BOTH RSS items carry generic plugin `source_id: 'feed:feed-url'`
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        makeStreamItem({
          id: 'mega-sc-1',
          stream_id: 'stream-supply-wire',
          source_id: 'feed:feed-url',
          title: 'Singapore charges Megaspeed over Nvidia chip transfers',
          url: 'https://supply.example.com/articles/singapore-megaspeed-nvidia-chips',
          body_text: 'Supply chain report on Singapore charging Megaspeed over restricted Nvidia AI chip transfers.',
          fetched_at: '2026-12-29T08:00:00.000Z',
          timestamp: '2026-12-29T07:50:00.000Z',
        }),
        makeStreamItem({
          id: 'mega-ws-1',
          stream_id: 'stream-market-wire',
          source_id: 'feed:feed-url',
          title: 'Singapore charges Megaspeed executives over Nvidia AI chip transfers',
          url: 'https://markets.example.com/world/singapore-charges-megaspeed-nvidia-transfers',
          body_text: 'Financial wire coverage of Singapore prosecutors charging Megaspeed over Nvidia chip transfers.',
          fetched_at: '2026-12-29T08:20:00.000Z',
          timestamp: '2026-12-29T08:15:00.000Z',
        }),
        // Unrelated articles sharing generic tokens ("AI", "Taiwan", "2026") MUST NOT over-merge!
        makeStreamItem({
          id: 'unrel-1',
          stream_id: 'stream-supply-wire',
          source_id: 'feed:feed-url',
          title: 'Foxconn unveils gel-state battery technology in Taiwan AI push 2026',
          url: 'https://supply.example.com/articles/foxconn-gel-battery',
          body_text: 'Hardware manufacturer demonstrates gel-state battery architecture for electric vehicles.',
          fetched_at: '2026-12-29T08:30:00.000Z',
        }),
        makeStreamItem({
          id: 'unrel-2',
          stream_id: 'stream-supply-wire',
          source_id: 'feed:feed-url',
          title: 'Taiwan tech firms see record AI listings in 2026 capital markets',
          url: 'https://supply.example.com/articles/taiwan-record-listings',
          body_text: 'Equities exchange reports record volume of semiconductor and AI listings in 2026.',
          fetched_at: '2026-12-29T08:35:00.000Z',
        }),
        // Routine Form 4 SEC filing MUST NOT be promoted to Tier-1 blindspot
        makeStreamItem({
          id: 'sec-f4-1',
          stream_id: 'stream-sec-edgar',
          source_id: 'feed:feed-url',
          title: '[ACME SEMICONDUCTOR CORP] 4 - Statement of changes in beneficial ownership of securities',
          url: 'https://www.sec.gov/Archives/edgar/data/1046179/000104617926000886/index.htm',
          body_text: 'ACME SEMICONDUCTOR CORP submitted SEC Form 4 on 2026-12-29.',
          fetched_at: '2026-12-29T08:40:00.000Z',
        }),
      ],
      'post',
    )
    itemStore.close()

    await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      sourceMeta,
      now: () => '2026-12-29T09:00:00.000Z',
    })

    const db1 = new Database(join(dir, 'knowledge.db'))
    const k1 = new KnowledgeMiddlewareStore(db1)
    const events1 = k1.schemas.queryRecords('intel_events')

    // 5 raw items -> 4 events (Megaspeed folded into 1; Foxconn & Taiwan listings stay 2 separate events; Form 4 = 1)
    expect(events1).toHaveLength(4)

    const megaspeed = events1.find((e) => String(e.data.title).includes('Megaspeed'))!
    expect(megaspeed).toBeDefined()
    expect(megaspeed.data.signalCount).toBe(2)
    expect((megaspeed.data.campTags as string[]).sort()).toEqual(['supply_chain', 'wall_street_media'])
    expect((megaspeed.data.sources as string[]).sort()).toEqual(['stream-market-wire', 'stream-supply-wire'])
    expect(megaspeed.data.bridgingStatus).toBe('cross_camp_consensus')
    expect(megaspeed.data.bridgingMultiplier).toBeGreaterThan(1)
    expect(megaspeed.data.isBridged).toBe(true)

    const form4 = events1.find((e) => String(e.data.title).includes('beneficial ownership'))!
    expect(form4).toBeDefined()
    expect(form4.data.isBlindspot).toBe(false)

    // 2. Legacy 48h backfill re-fold: inject two previously-separate legacy rows with `sources: ['feed:feed-url']`
    // and distinct `primaryDomain`s across 2 camps -> next cycle folds them and upgrades bridgingStatus!
    k1.schemas.writeRecords(
      'intel_events',
      [
        {
          clusterId: 'legacy-cluster-a',
          title: 'Helios Photonics Signs Subsea Optical Cable Contract With Consortium',
          summary: 'Supply chain report on Helios Photonics subsea optical cable agreement.',
          primaryUrl: 'https://optics.example.com/helios-subsea-contract',
          primaryDomain: 'optics.example.com',
          primarySourceId: 'feed:feed-url',
          sources: ['feed:feed-url'],
          campTag: 'supply_chain',
          campTags: ['supply_chain'],
          signalCount: 1,
          echoCount: 1,
          bridgingStatus: 'insufficient_samples',
          bridgingMultiplier: 1,
          firstSeenAt: '2026-12-29T06:00:00.000Z',
          publishedAt: '2026-12-29T06:00:00.000Z',
          observedAt: '2026-12-29T06:30:00.000Z',
        },
        {
          clusterId: 'legacy-cluster-b',
          title: 'Helios Photonics Signs Subsea Optical Cable Contract For Transpacific Link',
          summary: 'Market wire report on Helios Photonics subsea optical cable contract.',
          primaryUrl: 'https://finance.example.com/helios-subsea-optical-contract',
          primaryDomain: 'finance.example.com',
          primarySourceId: 'feed:feed-url',
          sources: ['feed:feed-url'],
          campTag: 'wall_street_media',
          campTags: ['wall_street_media'],
          signalCount: 1,
          echoCount: 1,
          bridgingStatus: 'insufficient_samples',
          bridgingMultiplier: 1,
          firstSeenAt: '2026-12-29T07:00:00.000Z',
          publishedAt: '2026-12-29T07:00:00.000Z',
          observedAt: '2026-12-29T07:30:00.000Z',
        },
      ],
      { observedAt: '2026-12-29T07:30:00.000Z' },
    )
    db1.close()

    await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      sourceMeta,
      now: () => '2026-12-29T09:30:00.000Z',
    })

    const db2 = new Database(join(dir, 'knowledge.db'))
    const k2 = new KnowledgeMiddlewareStore(db2)
    const heliosRows = k2.schemas
      .queryRecords('intel_events')
      .filter((e) => String(e.data.title).includes('Helios Photonics'))
    expect(heliosRows).toHaveLength(1)
    expect((heliosRows[0]!.data.campTags as string[]).sort()).toEqual(['supply_chain', 'wall_street_media'])
    expect(heliosRows[0]!.data.bridgingStatus).toBe('cross_camp_consensus')
    expect(heliosRows[0]!.data.bridgingMultiplier).toBeGreaterThan(1)
    expect(heliosRows[0]!.data.isBridged).toBe(true)
    expect(heliosRows[0]!.data.firstSeenAt).toBe('2026-12-29T06:00:00.000Z')
    db2.close()
  })
})

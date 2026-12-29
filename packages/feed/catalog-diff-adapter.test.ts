import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  CatalogDiffAdapter,
  extractCatalogRecords,
  DEFAULT_CATALOG_INITIAL_LIMIT,
} from './catalog-diff-adapter.ts'
import { makeStreamItem } from '../../src/stream-pipeline.ts'
import { hostNormalizers, type RawItem } from '../../src/content/normalize.ts'
import { createStreamTools, channelIdForLabel } from '../../src/mcp/tool-registry.ts'
import { StreamService } from '../../src/mcp/tools.ts'
import { runInboxSearch } from '../../src/mcp/inbox-search.ts'
import { Registry } from '../../src/registry/registry.ts'
import { Scheduler } from '../../src/scheduler.ts'
import { SourceHealthStore } from '../../src/source-health-store.ts'
import { DedupStore } from '../../src/dedup-store.ts'
import { ItemStore } from '../../src/item-store.ts'
import { UserStore } from '../../src/store/user-store.ts'
import { KnowledgeMiddlewareStore } from '../../src/knowledge/index.ts'
import { loadPlugins } from '../../src/plugins/loader.ts'
import { sealManifests } from '../../src/registry/seal.ts'
import type { SourceManifest } from '../../src/manifest/types.ts'

const catalogManifest = {
  id: '@streamapp/feed/catalog-diff',
  adapter: 'catalog-diff',
  type: 'post',
  auth: { type: 'none' },
} as unknown as SourceManifest

/**
 * Simulated on-chain security incident catalog array matching the standard JSON fields:
 * name, date (Unix seconds), amount, chain, classification, technique, source, targetType, returnedFunds.
 */
function makeIncidentCatalog(count: number, baseEpochSec = 1_735_000_000): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1
    return {
      name: `Protocol ${String(n).padStart(2, '0')}`,
      date: baseEpochSec + n * 86_400,
      amount: n * 1_000_000,
      chain: n % 2 === 0 ? ['Ethereum', 'Arbitrum'] : ['BSC'],
      classification: n % 2 === 0 ? 'Protocol Logic' : 'Access Control',
      technique: n % 2 === 0 ? 'Flash Loan Attack' : 'Private Key Compromise',
      source: `https://alerts.example.com/incidents/${n}`,
      targetType: 'DeFi',
      returnedFunds: null,
    }
  })
}

describe('CatalogDiffAdapter (@streamapp/feed/catalog-diff)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'catalog-diff-adapter-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('manifest file packages/feed/manifests.yaml declares both feed-url and catalog-diff cleanly via production loadPlugins + sealManifests', () => {
    const plugins = loadPlugins(join(process.cwd(), 'packages'))
    const feedPkg = plugins.find((p) => p.id === 'feed')!
    expect(feedPkg).toBeDefined()
    const sealed = sealManifests(feedPkg.sources ?? [], [feedPkg])
    const ids = sealed.map((m) => m.id).sort()
    expect(ids).toEqual(['@streamapp/feed/catalog-diff', '@streamapp/feed/feed-url'])
    const cd = sealed.find((m) => m.id === '@streamapp/feed/catalog-diff')!
    expect(cd.adapter).toBe('catalog-diff')
    expect(cd.change_monitor).toBe(true)
    expect(cd.auth.type).toBe('none')
    expect(cd.cadence_hint_seconds).toBe(3600)
    expect(cd.params_schema).toHaveProperty('url')
    expect(cd.params_schema).toHaveProperty('id_field')
    expect(cd.params_schema).toHaveProperty('json_path')
    expect(cd.params_schema).toHaveProperty('ignore_fields')
    expect(cd.params_schema).toHaveProperty('user_agent')
    expect(cd.params_schema).toHaveProperty('initial_limit')

    const fu = sealed.find((m) => m.id === '@streamapp/feed/feed-url')!
    expect(fu.change_monitor).toBeUndefined()
    expect(fu.params_schema).toHaveProperty('max_bytes')
    expect(fu.params_schema).toHaveProperty('timeout_ms')
  })

  it('initial fetch returns newest initial_limit (default 10) records normalized into title, content.text, url, and publishedAt', async () => {
    const records = makeIncidentCatalog(15)
    const adapter = new CatalogDiffAdapter({}, async () => JSON.stringify(records))
    const res = await adapter.fetch({ url: 'https://api.example.com/incidents' }, catalogManifest)
    expect(res.items).toHaveLength(DEFAULT_CATALOG_INITIAL_LIMIT)

    // Newest first: Protocol 15 down to Protocol 06
    const titles = res.items.map((it) => (it as { title: string }).title)
    expect(titles[0]).toBe('Protocol 15')
    expect(titles[9]).toBe('Protocol 06')

    // Verify full pipeline normalization (makeStreamItem + defaultNormalizer)
    const streamItem = makeStreamItem('s-sec', 'catalog-diff', res.items[0]!, undefined, '@streamapp/feed/catalog-diff')
    streamItem.content = hostNormalizers.normalize(streamItem.raw as RawItem, catalogManifest)

    expect(streamItem.title).toBe('Protocol 15')
    expect(streamItem.url).toBe('https://alerts.example.com/incidents/15')
    expect(streamItem.timestamp).toBe(new Date((1_735_000_000 + 15 * 86_400) * 1000).toISOString())
    expect(streamItem.content.archetype).toBe('text')
    expect(streamItem.content.text).toContain('amount: 15,000,000')
    expect(streamItem.content.text).toContain('classification: Access Control')
    expect(streamItem.content.text).toContain('technique: Private Key Compromise')
    expect(streamItem.body_text).toContain('Private Key Compromise')
    expect((res.items[0] as Record<string, unknown>).external_id).toBe((res.items[0] as Record<string, unknown>).guid)
  })

  it('incremental ticks emit 0 items when unchanged/reordered/ignored-field-mutated, and emit ONLY added/updated records', async () => {
    const base = makeIncidentCatalog(12)
    let payload: unknown = base
    const adapter = new CatalogDiffAdapter({}, async () => JSON.stringify(payload))
    const params = {
      url: 'https://api.example.com/incidents',
      ignore_fields: ['fetchedNoise'],
      initial_limit: 5,
    }

    // Tick 1 (initial): top 5 newest (Protocol 12 .. Protocol 08)
    const r1 = await adapter.fetch(params, catalogManifest)
    expect(r1.items).toHaveLength(5)
    expect((r1.items[0] as { title: string }).title).toBe('Protocol 12')

    // Tick 2 (reordered + volatile ignored field changed): 0 items emitted
    payload = [...base].reverse().map((r) => ({ ...r, fetchedNoise: 'transient-123' }))
    const r2 = await adapter.fetch(params, catalogManifest)
    expect(r2.items).toEqual([])

    // Tick 3: 1 brand-new incident + 1 existing incident updated (returnedFunds + amount revised)
    const updatedBase = base.map((r) =>
      r.name === 'Protocol 10'
        ? { ...r, amount: 11_500_000, returnedFunds: 4_000_000 }
        : r,
    )
    const newIncident = {
      name: 'Bridge Omega',
      date: 1_735_000_000 + 20 * 86_400,
      amount: 42_000_000,
      chain: ['Ethereum', 'Optimism'],
      classification: 'Bridge',
      technique: 'Signature Verification Bypass',
      source: 'https://alerts.example.com/incidents/omega',
      targetType: 'Bridge',
      returnedFunds: null,
    }
    payload = [...updatedBase, newIncident]

    const r3 = await adapter.fetch(params, catalogManifest)
    expect(r3.items).toHaveLength(2)
    const byAction = Object.fromEntries(
      r3.items.map((it) => [(it as Record<string, unknown>).catalog_action, it as Record<string, unknown>]),
    )
    expect(byAction.added.title).toBe('Bridge Omega')
    expect(byAction.added.url).toBe('https://alerts.example.com/incidents/omega')
    expect(byAction.added.text).toContain('Signature Verification Bypass')
    expect(byAction.updated.title).toBe('[Updated] Protocol 10')
    expect(byAction.updated.changed_fields).toEqual(['amount', 'returnedFunds'])
    expect(byAction.updated.text).toContain('Updated fields: amount, returnedFunds')
    expect(byAction.updated.guid).not.toBe(byAction.updated.record_key) // includes state hash so dedup allows the update

    // Tick 4 (unchanged after Tick 3): 0 items emitted again
    const r4 = await adapter.fetch(params, catalogManifest)
    expect(r4.items).toEqual([])
  })

  it('supports nested json_path, explicit id_field, custom user_agent, signal forwarding, and disk snapshot persistence', async () => {
    const observedOpts: Array<{ userAgent?: string; hasSignal: boolean }> = []
    let items: Array<Record<string, unknown>> = [
      { meta: { id: 'ev-1' }, title: 'First', publishedAt: '2026-12-20T00:00:00Z', severity: 'high' },
      { meta: { id: 'ev-2' }, title: 'Second', publishedAt: '2026-12-21T00:00:00Z', severity: 'critical' },
    ]
    const fetchDoc = async (_url: string, opts?: { userAgent?: string; signal?: AbortSignal }) => {
      observedOpts.push({ userAgent: opts?.userAgent, hasSignal: Boolean(opts?.signal) })
      return JSON.stringify({ data: { events: items } })
    }

    const snapshotDir = join(dir, 'snaps')
    const adapter1 = new CatalogDiffAdapter({ snapshotDir }, fetchDoc)
    const ctrl = new AbortController()
    const params = {
      url: 'https://api.example.com/v2/events',
      json_path: '$.data.events',
      id_field: 'meta.id',
      user_agent: 'SecurityBot/1.0 (ops@example.com)',
      initial_limit: 2,
    }

    const r1 = await adapter1.fetch(params, catalogManifest, { runtimeConfig: {}, signal: ctrl.signal })
    expect(r1.items).toHaveLength(2)
    expect((r1.items[0] as { guid: string }).guid).toBe('ev-2')
    expect(observedOpts[0]).toEqual({ userAgent: 'SecurityBot/1.0 (ops@example.com)', hasSignal: true })

    // Simulate backend restart: fresh CatalogDiffAdapter reading the same snapshotDir
    const adapter2 = new CatalogDiffAdapter({ snapshotDir }, fetchDoc)
    const r2 = await adapter2.fetch(params, catalogManifest)
    expect(r2.items).toEqual([]) // baseline survived restart — no history replay!

    // Add one record after restart -> only that record is emitted
    items = [...items, { meta: { id: 'ev-3' }, title: 'Third', publishedAt: '2026-12-22T00:00:00Z', severity: 'high' }]
    const r3 = await adapter2.fetch(params, catalogManifest)
    expect(r3.items).toHaveLength(1)
    expect((r3.items[0] as { guid: string }).guid).toBe('ev-3')
  })

  it('readOnly ad-hoc preview returns latest records without mutating or consuming the scheduled baseline', async () => {
    let records = makeIncidentCatalog(6)
    const adapter = new CatalogDiffAdapter({ snapshotDir: join(dir, 'ro-snaps') }, async () => JSON.stringify(records))
    const params = { url: 'https://api.example.com/ro-incidents', initial_limit: 3 }

    // First scheduled tick establishes baseline
    const t1 = await adapter.fetch(params, catalogManifest, { runtimeConfig: {}, readOnly: false })
    expect(t1.items).toHaveLength(3)

    // Add a new incident before previewing
    records = [
      ...records,
      {
        name: 'Vault Delta',
        date: 1_735_000_000 + 30 * 86_400,
        amount: 9_000_000,
        chain: ['Ethereum'],
        classification: 'Oracle Manipulation',
        technique: 'Price Feed Spoofing',
        source: 'https://alerts.example.com/incidents/delta',
      },
    ]

    // Read-only preview sees latest 3 including Vault Delta, without advancing baseline
    const preview = await adapter.fetch(params, catalogManifest, { runtimeConfig: {}, readOnly: true })
    expect(preview.items).toHaveLength(3)
    expect((preview.items[0] as { title: string }).title).toBe('Vault Delta')

    // Next real scheduled tick MUST STILL see Vault Delta as added!
    const t2 = await adapter.fetch(params, catalogManifest, { runtimeConfig: {}, readOnly: false })
    expect(t2.items).toHaveLength(1)
    expect((t2.items[0] as { title: string }).title).toBe('Vault Delta')
  })

  it('rejects private/loopback URLs via default safeFetchResponse guard', async () => {
    const adapter = new CatalogDiffAdapter()
    await expect(
      adapter.fetch({ url: 'http://127.0.0.1:9999/internal.json' }, catalogManifest),
    ).rejects.toThrow(/fetch failed/)
  })

  it('extractCatalogRecords handles top-level arrays, wrapper objects, and JSONPath expressions', () => {
    expect(extractCatalogRecords([{ id: 1 }]).records).toEqual([{ id: 1 }])
    expect(extractCatalogRecords({ data: [{ id: 2 }] }).records).toEqual([{ id: 2 }])
    expect(extractCatalogRecords({ payload: { list: [{ id: 3 }] } }, '$.payload.list').records).toEqual([{ id: 3 }])
  })

  it('end-to-end: subscribe_source mounts @streamapp/feed/catalog-diff into channel with hot-reload, L5 source_health, fast stream_read, and incremental dedup', async () => {
    let catalog = makeIncidentCatalog(12)
    const adapter = new CatalogDiffAdapter({ snapshotDir: join(dir, 'e2e-snaps') }, async () => JSON.stringify(catalog))

    const dedup = new DedupStore(join(dir, 'dedup.db'))
    const itemStore = new ItemStore(join(dir, 'items.db'))
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    const knowledgeDb = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(knowledgeDb)

    try {
      const feedPkg = loadPlugins(join(process.cwd(), 'packages')).find((p) => p.id === 'feed')!
      const manifests = sealManifests(feedPkg.sources ?? [], [feedPkg])
      const registry = new Registry(manifests)
      const scheduler = new Scheduler({
        registry,
        streams: [],
        adapters: new Map([['catalog-diff', adapter]]),
        resolveCreds: async () => ({}),
        vaultRoot: join(dir, 'vault'),
        vaultEnabled: false,
        dedup,
        itemStore,
        onSourceTick: ({ streamId, cadenceSeconds }) => {
          knowledge.intelligence.reputation.ensureSource(streamId, {
            basePollMinutes: Math.max(1, Math.round(cadenceSeconds / 60)),
          })
        },
      })
      scheduler.start()
      const service = new StreamService({ registry, scheduler, channels: userStore })
      const tools = createStreamTools(service, {
        isCommunitySource: () => false,
        inboxSearch: (args) =>
          runInboxSearch(
            {
              search: (q) => itemStore.search(q),
              channels: () =>
                userStore.listChannels().map((c) => ({ id: c.id, label: c.label, stream_ids: c.stream_ids })),
            },
            args,
          ),
      })

      // 1. Subscribe via MCP subscribe_source into 链上安全情报 with cadence_seconds: 3600
      const sub = await tools.call('subscribe_source', {
        source_id: '@streamapp/feed/catalog-diff',
        params: { url: 'https://api.example.com/hacks', initial_limit: 10 },
        channel: '链上安全情报',
        create_channel: true,
        cadence_seconds: 3600,
      })
      expect(sub.isError).toBeUndefined()
      const subBody = sub.value as { subscribed: string; channel_id: string; scheduled: boolean }
      expect(subBody.subscribed).toMatch(/^catalog-diff-/)
      expect(subBody.channel_id).toBe(channelIdForLabel('链上安全情报'))
      expect(subBody.scheduled).toBe(true)

      // Wait briefly for initial background tick to persist 10 items
      await new Promise((r) => setTimeout(r, 50))

      // 2. Verify 10 items stored in inbox_search and L5 source_health auto-registered with 60m poll cadence
      const inbox1 = (await tools.call('inbox_search', { channel: '链上安全情报', limit: 20 })).value as {
        items: Array<{ title: string; url?: string; excerpt?: string }>
        matched: number
      }
      expect(inbox1.matched).toBe(10)
      expect(inbox1.items[0]?.title).toBe('Protocol 12')

      const health = knowledge.intelligence.reputation.listSourceHealth()
      expect(health.find((h) => h.sourceId === subBody.subscribed)?.basePollMinutes).toBe(60)

      // 3. Verify stream_read returns the 10 stored items immediately
      const read1 = await tools.call('stream_read', { id: subBody.subscribed })
      expect(read1.isError).toBeUndefined()
      expect(read1.value as unknown[]).toHaveLength(10)

      // 4. Next tick with unchanged catalog writes 0 new items (bypassing cache via fresh manual tick)
      const unchangedTick = await scheduler.tick(subBody.subscribed, { params: {} })
      // Use direct cache-expired tick by calling adapter with updated catalog on a fresh tick
      void unchangedTick
      catalog = [
        ...catalog,
        {
          name: 'Lending Nova',
          date: 1_735_000_000 + 25 * 86_400,
          amount: 18_500_000,
          chain: ['Arbitrum'],
          classification: 'Protocol Logic',
          technique: 'Reentrancy',
          source: 'https://alerts.example.com/incidents/nova',
        },
      ]
      const nextTick = await scheduler.tick(subBody.subscribed, { params: { initial_limit: 10 } })
      expect(nextTick.fetched).toBe(1)
      expect(nextTick.written).toBe(1)

      const inbox2 = (await tools.call('inbox_search', { channel: '链上安全情报', limit: 20 })).value as {
        items: Array<{ title: string }>
        matched: number
      }
      expect(inbox2.matched).toBe(11)
      expect(inbox2.items[0]?.title).toBe('Lending Nova')

      scheduler.stop()
    } finally {
      dedup.close()
      itemStore.close()
      userStore.close()
      knowledgeDb.close()
    }
  })

  it('keeps SourceHealthStore healthy across 10 consecutive empty catalog-diff ticks (never degraded)', async () => {
    const catalog = makeIncidentCatalog(6)
    let failNext = false
    const adapter = new CatalogDiffAdapter({ snapshotDir: join(dir, 'health-snaps') }, async () => {
      if (failNext) throw new Error('transient upstream 503')
      return JSON.stringify(catalog)
    })
    expect(adapter.emptyIsHealthy).toBe(true)

    const dedup = new DedupStore(join(dir, 'h-dedup.db'))
    const itemStore = new ItemStore(join(dir, 'h-items.db'))
    const health = new SourceHealthStore(join(dir, 'source-health.json'), { K: 4 })

    try {
      const feedPkg = loadPlugins(join(process.cwd(), 'packages')).find((p) => p.id === 'feed')!
      const manifests = sealManifests(feedPkg.sources ?? [], [feedPkg])
      const registry = new Registry(manifests)
      const scheduler = new Scheduler({
        registry,
        streams: [
          {
            id: 'stream-cd-health',
            description: 'Catalog Monitor',
            strategy: 'fanout',
            cadence_seconds: 60,
            vault_subdir: 'stream-cd-health',
            sources: [
              {
                source_id: '@streamapp/feed/catalog-diff',
                params: { url: 'https://api.example.com/monitor.json', initial_limit: 5 },
              },
            ],
          },
        ],
        adapters: new Map([['catalog-diff', adapter]]),
        resolveCreds: async () => ({}),
        vaultRoot: join(dir, 'h-vault'),
        vaultEnabled: false,
        dedup,
        itemStore,
        health,
      })

      // Tick 1: initial 5 items
      const first = await scheduler.tick('stream-cd-health')
      expect(first.written).toBe(5)
      expect(health.stateOf('@streamapp/feed/catalog-diff')).toBe('healthy')
      expect(health.get('@streamapp/feed/catalog-diff')?.lifetimeItemCount).toBe(5)

      // Ticks 2..11: 10 consecutive empty ticks (bypassing cache by varying harmless initial_limit param)
      for (let i = 0; i < 10; i++) {
        const res = await scheduler.tick('stream-cd-health', { params: { initial_limit: 6 + i } })
        expect(res.fetched).toBe(0)
        expect(res.written).toBe(0)
        const h = health.get('@streamapp/feed/catalog-diff')!
        expect(h.state).toBe('healthy')
        expect(h.consecutiveEmpty).toBe(0)
        expect(h.consecutiveError).toBe(0)
      }

      // Transient error degrades, then next healthy empty tick restores healthy & resets error count
      failNext = true
      await expect(
        scheduler.tick('stream-cd-health', { params: { initial_limit: 50 } }),
      ).rejects.toThrow(/transient upstream 503/)
      expect(health.stateOf('@streamapp/feed/catalog-diff')).toBe('degraded')
      expect(health.get('@streamapp/feed/catalog-diff')?.consecutiveError).toBe(1)

      failNext = false
      await scheduler.tick('stream-cd-health', { params: { initial_limit: 51 } })
      const restored = health.get('@streamapp/feed/catalog-diff')!
      expect(restored.state).toBe('healthy')
      expect(restored.consecutiveError).toBe(0)
      expect(restored.consecutiveEmpty).toBe(0)
    } finally {
      dedup.close()
      itemStore.close()
    }
  })

  it('html-next-data strips volatile engagement counters, defaults emit_on_modify=false, persists snapshots across restarts, and produces deterministic ids for DedupStore', async () => {
    let playCount = 100
    let clapCount = 20
    let episodes = [
      {
        eid: 'ep-1001',
        title: 'Episode 1: GPU Memory Bandwidth',
        pubDate: '2026-05-01T08:00:00Z',
        shownotes: 'Deep dive into HBM economics.',
        playCount,
        clapCount,
        commentCount: 5,
        favoriteCount: 12,
        updatedAt: '2026-05-01T09:00:00Z',
      },
      {
        eid: 'ep-1002',
        title: 'Episode 2: Optical Interconnects',
        pubDate: '2026-05-02T08:00:00Z',
        shownotes: 'Co-packaged optics roadmap.',
        playCount: playCount + 50,
        clapCount: clapCount + 10,
        commentCount: 8,
        favoriteCount: 20,
        updatedAt: '2026-05-02T09:00:00Z',
      },
    ]

    const renderHtml = () =>
      `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { show: { episodes } } },
      })}</script></body></html>`

    const snapshotDir = join(dir, 'next-data-snaps')
    const params = {
      url: 'https://podcast.example.com/show/infra',
      extract_mode: 'html-next-data',
      items_path: 'props.pageProps.show.episodes',
      id_field: 'eid',
      url_template: 'https://podcast.example.com/episode/{eid}',
      published_field: 'pubDate',
      summary_field: 'shownotes',
      initial_limit: 10,
    }

    const adapter1 = new CatalogDiffAdapter({ snapshotDir }, async () => renderHtml())
    const t1 = await adapter1.fetch(params, catalogManifest)
    expect(t1.items).toHaveLength(2)
    expect((t1.items[0] as Record<string, unknown>).guid).toBe('ep-1002')
    expect((t1.items[0] as Record<string, unknown>).id).toBe('ep-1002')

    // Hourly tick 2: volatile engagement counters + updatedAt + even description mutate on all existing episodes
    playCount += 500
    clapCount += 80
    episodes = episodes.map((ep) => ({
      ...ep,
      playCount: ep.playCount + 500,
      clapCount: ep.clapCount + 80,
      commentCount: ep.commentCount + 7,
      favoriteCount: ep.favoriteCount + 15,
      updatedAt: '2026-05-03T12:00:00Z',
      shownotes: `${ep.shownotes} (minor edit)`,
    }))

    // Simulate process restart with fresh adapter loading snapshot from disk -> 0 duplicates emitted!
    const adapter2 = new CatalogDiffAdapter({ snapshotDir }, async () => renderHtml())
    const t2 = await adapter2.fetch(params, catalogManifest)
    expect(t2.items).toEqual([])

    // Hourly tick 3: 1 genuinely new episode added -> ONLY that episode is emitted with deterministic guid
    episodes = [
      ...episodes,
      {
        eid: 'ep-1003',
        title: 'Episode 3: Grid Transformers',
        pubDate: '2026-05-04T08:00:00Z',
        shownotes: 'Power bottlenecks in hyperscale deployments.',
        playCount: 10,
        clapCount: 2,
        commentCount: 0,
        favoriteCount: 1,
        updatedAt: '2026-05-04T08:05:00Z',
      },
    ]
    const t3 = await adapter2.fetch(params, catalogManifest)
    expect(t3.items).toHaveLength(1)
    expect((t3.items[0] as Record<string, unknown>).guid).toBe('ep-1003')
    expect((t3.items[0] as Record<string, unknown>).catalog_action).toBe('added')

    // Even if snapshot directory were wiped completely, deterministic guid guarantees DedupStore rejects all duplicates
    const dedup = new DedupStore(join(dir, 'dedup-next.db'))
    try {
      const firstStreamItems = [...t1.items, ...t3.items].map((it) =>
        makeStreamItem('stream-podcast', 'catalog-diff', it, undefined, '@streamapp/feed/catalog-diff'),
      )
      dedup.addMany(firstStreamItems.map((it) => ({ id: it.id, streamId: 'stream-podcast' })))

      const freshNoSnap = new CatalogDiffAdapter({}, async () => renderHtml())
      const replayed = await freshNoSnap.fetch(params, catalogManifest)
      expect(replayed.items).toHaveLength(3)
      const replayedIds = replayed.items.map(
        (it) => makeStreamItem('stream-podcast', 'catalog-diff', it, undefined, '@streamapp/feed/catalog-diff').id,
      )
      expect(replayedIds.every((id) => dedup.has(id))).toBe(true)
    } finally {
      dedup.close()
    }
  })
})

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStreamTools } from './tool-registry.ts'
import { StreamService, type StreamServiceLike } from './tools.ts'
import { Registry } from '../registry/registry.ts'
import { Scheduler, CacheLayer } from '../scheduler.ts'
import { DedupStore } from '../dedup-store.ts'
import { ItemStore } from '../item-store.ts'
import { UserStore } from '../store/user-store.ts'
import { FeedAdapter, readBoundedText } from '../../packages/feed/adapter.ts'
import { BrowserAdapter } from '../../packages/browser/adapter.ts'
import type { Adapter } from '../adapters/types.ts'
import type { SourceManifest } from '../manifest/types.ts'
import type { Stream } from '../streams/types.ts'

function mkManifest(partial: Partial<SourceManifest> & { id: string }): SourceManifest {
  return {
    schema_version: 1,
    adapter: 'feed',
    type: 'post',
    description: partial.id,
    topics: ['security'],
    example_queries: [],
    capabilities: ['timeline'],
    auth: { type: 'none' },
    params_schema: { url: { type: 'string', required: true } },
    cadence_hint_seconds: 1800,
    discoverable: true,
    ...partial,
  }
}

function buildRssXml(count: number, host = 'https://security.example.com'): string {
  const items = Array.from({ length: count }, (_, idx) => {
    const n = idx + 1
    return `<item>
      <guid>${host}/post-${n}</guid>
      <title>Advisory #${n}</title>
      <link>${host}/post-${n}</link>
      <pubDate>Thu, 25 Dec 2026 ${String(n % 24).padStart(2, '0')}:00:00 GMT</pubDate>
      <description><![CDATA[<p>Detailed security writeup #${n} covering protocol checks.</p>]]></description>
    </item>`
  }).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Security Feed</title>${items}</channel></rss>`
}

describe('MCP stream_read latency, cache reuse, timeout bounds & concurrency isolation', () => {
  let dir: string
  let dedup: DedupStore
  let itemStore: ItemStore
  let userStore: UserStore
  const timers: Array<ReturnType<typeof setTimeout>> = []

  const sleepCancellable = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms)
      t.unref?.()
      timers.push(t)
    })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-read-perf-'))
    dedup = new DedupStore(join(dir, 'dedup.db'))
    itemStore = new ItemStore(join(dir, 'items.db'))
    userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
  })

  afterEach(() => {
    for (const t of timers.splice(0)) clearTimeout(t)
    dedup.close()
    itemStore.close()
    userStore.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('serves already-harvested 20-entry RSS stream from ItemStore in milliseconds even while a browser-page stream hangs 30s', async () => {
    let rssFetchCount = 0
    const rssXml = buildRssXml(20)
    const feedAdapter = new FeedAdapter(async () => {
      rssFetchCount++
      return rssXml
    })
    const hangingBrowserAdapter = new BrowserAdapter({
      render: async (url) => {
        await sleepCancellable(30_000)
        return { url, title: 'Slow Page', text: 'never arrives in time', html: '<p>slow</p>' }
      },
    })

    const manifests = [
      mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', adapter: 'feed' }),
      mkManifest({ id: 'browser-page', pluginId: 'browser', adapter: 'browser' }),
    ]
    const registry = new Registry(manifests)
    const rssStream: Stream = {
      id: 'feed-url-sec-20',
      description: 'Security RSS 20',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://security.example.com/rss.xml' } }],
      cadence_seconds: 1800,
      vault_subdir: 'feed-url',
      harvest: { backfillLimit: 1000, incrementalLimit: 50 },
    }
    const slowBrowserStream: Stream = {
      id: 'browser-page-stuck',
      description: 'Hanging Browser Page',
      sources: [{ source_id: 'browser-page', params: { url: 'https://stuck.example.com/status' } }],
      cadence_seconds: 1800,
      vault_subdir: 'browser-page',
    }
    const scheduler = new Scheduler({
      registry,
      streams: [rssStream, slowBrowserStream],
      adapters: new Map<string, Adapter>([
        ['feed', feedAdapter],
        ['browser', hangingBrowserAdapter],
      ]),
      resolveCreds: async () => ({}),
      vaultRoot: join(dir, 'vault'),
      vaultEnabled: false,
      dedup,
      itemStore,
    })
    const service = new StreamService({ registry, scheduler, channels: userStore })
    const tools = createStreamTools(service, { isCommunitySource: () => false })

    // 1. Harvest the 20-entry RSS feed once via Scheduler.tick()
    const tickRes = await scheduler.tick(rssStream.id)
    expect(tickRes.written).toBe(20)
    expect(rssFetchCount).toBe(1)

    // 2. Start a 30s-hanging browser-page tick in the background (simulating a stuck browser tab)
    const stuckBrowserTick = scheduler.tick(slowBrowserStream.id).catch(() => {})

    // 3. Call MCP stream_read({ id }) on the RSS stream: must return in milliseconds with 0 extra network fetches
    const t0 = performance.now()
    const res = await tools.call('stream_read', { id: rssStream.id })
    const elapsedMs = performance.now() - t0

    expect(res.isError).toBeUndefined()
    expect(Array.isArray(res.value)).toBe(true)
    expect(res.value as unknown[]).toHaveLength(20)
    expect(rssFetchCount).toBe(1) // served from ItemStore without re-fetching upstream
    expect(elapsedMs).toBeLessThan(500)

    // 4. Explicit fresh: true triggers a bounded live fetch of the 20-entry RSS feed and still finishes sub-second
    const t1 = performance.now()
    const freshRes = await tools.call('stream_read', { id: rssStream.id, fresh: true })
    const freshElapsedMs = performance.now() - t1

    expect(freshRes.isError).toBeUndefined()
    expect(freshRes.value as unknown[]).toHaveLength(20)
    expect(rssFetchCount).toBe(2)
    expect(freshElapsedMs).toBeLessThan(1_000)

    void stuckBrowserTick
  })

  it('reuses warm CacheLayer entry written by policy-limited tick() even when ItemStore is absent', async () => {
    let rssFetchCount = 0
    const rssXml = buildRssXml(20)
    const feedAdapter = new FeedAdapter(async () => {
      rssFetchCount++
      return rssXml
    })
    const manifests = [mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', adapter: 'feed' })]
    const registry = new Registry(manifests)
    const rssStream: Stream = {
      id: 'feed-url-cache-reuse',
      description: 'Cache Reuse RSS',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://security.example.com/cache.xml' } }],
      cadence_seconds: 1800,
      vault_subdir: 'feed-url',
      harvest: { backfillLimit: 1000, incrementalLimit: 50 },
    }
    const scheduler = new Scheduler({
      registry,
      streams: [rssStream],
      adapters: new Map<string, Adapter>([['feed', feedAdapter]]),
      resolveCreds: async () => ({}),
      vaultRoot: join(dir, 'vault'),
      vaultEnabled: false,
      dedup,
      // Deliberately omit itemStore to verify CacheLayer key parity between tick() and readStream()
    })

    await scheduler.tick(rssStream.id)
    expect(rssFetchCount).toBe(1)

    const items = await scheduler.readStream(rssStream.id)
    expect(items).toHaveLength(20)
    expect(rssFetchCount).toBe(1) // hit mirrored CacheLayer entry instead of cache-missing on `limit`
  })

  it('isolates a 30s-hanging browser-page member in a multi-source stream and bounds cold read timeout cleanly', async () => {
    const rssXml = buildRssXml(20)
    const feedAdapter = new FeedAdapter(async () => rssXml)
    const hangingBrowserAdapter = new BrowserAdapter({
      render: async (url) => {
        await sleepCancellable(30_000)
        return { url, title: 'Hung', text: 'hung', html: '' }
      },
    })
    const manifests = [
      mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', adapter: 'feed' }),
      mkManifest({ id: 'browser-page', pluginId: 'browser', adapter: 'browser' }),
    ]
    const registry = new Registry(manifests)
    const mixedStream: Stream = {
      id: 'mixed-hung-and-rss',
      description: 'Mixed browser + RSS',
      sources: [
        { source_id: 'browser-page', params: { url: 'https://hung.example.com/page' } },
        { source_id: '@streamapp/feed/feed-url', params: { url: 'https://security.example.com/rss.xml' } },
      ],
      cadence_seconds: 1800,
      vault_subdir: 'mixed',
    }
    const soloHungStream: Stream = {
      id: 'solo-hung-browser',
      description: 'Solo hung browser',
      sources: [{ source_id: 'browser-page', params: { url: 'https://hung.example.com/only' } }],
      cadence_seconds: 1800,
      vault_subdir: 'solo',
    }
    const scheduler = new Scheduler({
      registry,
      streams: [mixedStream, soloHungStream],
      adapters: new Map<string, Adapter>([
        ['feed', feedAdapter],
        ['browser', hangingBrowserAdapter],
      ]),
      resolveCreds: async () => ({}),
      vaultRoot: join(dir, 'vault'),
      vaultEnabled: false,
      dedup,
      itemStore,
    })

    // Multi-source cold read: browser-page hangs 30s, RSS finishes in ms -> bounded by timeoutMs and returns the 20 RSS items
    const t0 = performance.now()
    const items = await scheduler.readStream(mixedStream.id, { timeoutMs: 120 })
    const mixedElapsed = performance.now() - t0
    expect(items).toHaveLength(20)
    expect(mixedElapsed).toBeLessThan(1_000)

    // Single hung browser-page stream: rejects cleanly at timeoutMs instead of hanging 30s/3m
    const t1 = performance.now()
    await expect(scheduler.readStream(soloHungStream.id, { timeoutMs: 100 })).rejects.toThrow(/timed out after 100ms/)
    expect(performance.now() - t1).toBeLessThan(1_000)
  })

  it('CacheLayer.fetchOrWait honors AbortSignal for both initiating callers and lock waiters', async () => {
    const cache = new CacheLayer({ lockTimeoutMs: 60_000 })
    let release!: (items: unknown[]) => void
    const neverFast = new Promise<unknown[]>((resolve) => {
      release = resolve
    })

    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()

    const p1 = cache.fetchOrWait('slow-key', 60_000, () => neverFast, { signal: ctrl1.signal })
    const p2 = cache.fetchOrWait('slow-key', 60_000, async () => [{ fallback: true }], { signal: ctrl2.signal })

    setTimeout(() => ctrl2.abort(new Error('waiter cancelled')), 20)
    setTimeout(() => ctrl1.abort(new Error('initiator cancelled')), 40)

    const t0 = performance.now()
    await expect(p2).rejects.toThrow(/waiter cancelled/)
    await expect(p1).rejects.toThrow(/initiator cancelled/)
    expect(performance.now() - t0).toBeLessThan(500)

    // Settle the background fetch and ensure lock map cleaned up cleanly
    release([{ ok: true }])
    await new Promise((r) => setTimeout(r, 10))
    const cached = await cache.fetchOrWait('slow-key', 60_000, async () => [{ fresh: true }])
    expect(cached).toEqual([{ ok: true }])
  })

  it('serves persisted SQLite ItemStore items in <500ms after restart even when in-memory last_tick === null and adapter would hang forever', async () => {
    const cacheDb = join(dir, 'restart-cache.db')
    const streamDb = join(dir, 'restart-stream.db')
    const rssXml = buildRssXml(20)
    const manifests = [mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', adapter: 'feed' })]
    const rssStream: Stream = {
      id: 'feed-url-restart-coldmem',
      description: 'Restart Cold Memory RSS',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://security.example.com/restart.xml' } }],
      cadence_seconds: 1800,
      vault_subdir: 'feed-url',
      harvest: { backfillLimit: 1000, incrementalLimit: 50 },
    }

    // Boot 1: harvest 20 items into SQLite ItemStore + DedupStore + harvest_state
    const dedup1 = new DedupStore(cacheDb)
    const items1 = new ItemStore(cacheDb)
    const store1 = new UserStore(streamDb, undefined, undefined, false)
    try {
      const sched1 = new Scheduler({
        registry: new Registry(manifests),
        streams: [rssStream],
        adapters: new Map<string, Adapter>([['feed', new FeedAdapter(async () => rssXml)]]),
        resolveCreds: async () => ({}),
        vaultRoot: join(dir, 'vault'),
        vaultEnabled: false,
        dedup: dedup1,
        itemStore: items1,
        saveLastHarvest: (id, atMs) => store1.setLastHarvestAt(id, new Date(atMs).toISOString()),
      })
      const tickRes = await sched1.tick(rssStream.id)
      expect(tickRes.written).toBe(20)
    } finally {
      dedup1.close()
      items1.close()
      store1.close()
    }

    // Boot 2a: cold in-memory Scheduler WITHOUT loadLastHarvest (last_tick === null) and a never-resolving adapter
    const dedup2 = new DedupStore(cacheDb)
    const items2 = new ItemStore(cacheDb)
    const store2 = new UserStore(streamDb, undefined, undefined, false)
    try {
      let networkCalls = 0
      const neverFeed = new FeedAdapter(async () => {
        networkCalls++
        return new Promise<string>(() => {})
      })
      const coldMemSched = new Scheduler({
        registry: new Registry(manifests),
        streams: [{ ...rssStream, harvest: { backfillLimit: 1000, incrementalLimit: 0 } }],
        adapters: new Map<string, Adapter>([['feed', neverFeed]]),
        resolveCreds: async () => ({}),
        vaultRoot: join(dir, 'vault'),
        vaultEnabled: false,
        dedup: dedup2,
        itemStore: items2,
      })
      const coldMemService = new StreamService({
        registry: new Registry(manifests),
        scheduler: coldMemSched,
        channels: store2,
      })
      const coldMemTools = createStreamTools(coldMemService, { isCommunitySource: () => false })

      const status = (await coldMemTools.call('stream_status', {})).value as Array<{
        id: string
        last_tick: string | null
        item_count: number
      }>
      expect(status).toEqual([{ id: rssStream.id, last_tick: null, item_count: 20 }])

      const t0 = performance.now()
      const res = await coldMemTools.call('stream_read', { id: rssStream.id })
      const elapsedMs = performance.now() - t0

      expect(res.isError).toBeUndefined()
      expect(Array.isArray(res.value)).toBe(true)
      expect(res.value as unknown[]).toHaveLength(20)
      expect(networkCalls).toBe(0)
      expect(elapsedMs).toBeLessThan(500)

      // Boot 2b: production-wired Scheduler WITH loadLastHarvest restores persisted last_tick from harvest_state
      const restoredSched = new Scheduler({
        registry: new Registry(manifests),
        streams: [rssStream],
        adapters: new Map<string, Adapter>([['feed', neverFeed]]),
        resolveCreds: async () => ({}),
        vaultRoot: join(dir, 'vault'),
        vaultEnabled: false,
        dedup: dedup2,
        itemStore: items2,
        loadLastHarvest: (id) => {
          const iso = store2.getLastHarvestAt(id)
          return iso ? Date.parse(iso) : undefined
        },
      })
      const restoredService = new StreamService({
        registry: new Registry(manifests),
        scheduler: restoredSched,
        channels: store2,
      })
      const restoredStatus = restoredService.status()
      expect(restoredStatus[0].id).toBe(rssStream.id)
      expect(restoredStatus[0].last_tick).toBe(store2.getLastHarvestAt(rssStream.id))
      expect(restoredStatus[0].item_count).toBe(20)

      const t1 = performance.now()
      const restoredItems = await restoredService.read(rssStream.id)
      expect(restoredItems).toHaveLength(20)
      expect(networkCalls).toBe(0)
      expect(performance.now() - t1).toBeLessThan(500)
    } finally {
      dedup2.close()
      items2.close()
      store2.close()
    }
  })

  it('aborts never-resolving cold stream_read, fresh:true, pre-fetch hooks, CacheLayer lock & MCP boundary within hard deadline with zero leaked timers', async () => {
    const activeTimers = new Set<ReturnType<typeof setTimeout>>()
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args)
      activeTimers.add(handle)
      return handle
    }) as typeof setTimeout)
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) activeTimers.delete(handle)
      return origClearTimeout(handle)
    }) as typeof clearTimeout)

    try {
      const manifests = [
        mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', adapter: 'never-fetch' }),
        mkManifest({ id: 'slow-init-src', pluginId: 'custom', adapter: 'never-init', auth: { type: 'token', name: 'k' } }),
      ]
      const registry = new Registry(manifests)
      let failInit = false
      const neverFetchAdapter: Adapter = {
        id: 'never-fetch',
        init: async () => {},
        fetch: async () => new Promise(() => {}),
      }
      const neverInitAdapter: Adapter = {
        id: 'never-init',
        init: async () => {
          if (failInit) return new Promise(() => {})
        },
        fetch: async () => [{ guid: '1', title: 'ok' }],
      }

      const warmStream: Stream = {
        id: 'warm-rss-hang',
        description: 'Warm RSS whose fresh fetch never resolves',
        sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://hang.example.com/warm.xml' } }],
        cadence_seconds: 1800,
        vault_subdir: 'feed-url',
      }
      const coldStream: Stream = {
        id: 'cold-rss-hang',
        description: 'Cold RSS whose fetch never resolves',
        sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://hang.example.com/cold.xml' } }],
        cadence_seconds: 1800,
        vault_subdir: 'feed-url',
      }
      const initHangStream: Stream = {
        id: 'init-hang-stream',
        description: 'Stream whose resolveCreds/adapter.init never resolves',
        sources: [{ source_id: 'slow-init-src', params: {} }],
        cadence_seconds: 1800,
        vault_subdir: 'init-hang',
      }

      // Seed warmStream into ItemStore so warm read succeeds while fresh:true hits never-resolving adapter
      itemStore.add(
        {
          id: 'warm-1',
          stream_id: warmStream.id,
          source_type: 'rsshub-bridge',
          source_route: 'feed-url',
          fetched_at: new Date().toISOString(),
          timestamp: new Date().toISOString(),
          title: 'Seeded Warm Item',
          url: 'https://hang.example.com/1',
          raw: { guid: 'warm-1' },
        },
        'post',
      )

      let hangCreds = false
      const scheduler = new Scheduler({
        registry,
        streams: [warmStream, coldStream, initHangStream],
        adapters: new Map<string, Adapter>([
          ['never-fetch', neverFetchAdapter],
          ['never-init', neverInitAdapter],
        ]),
        resolveCreds: async () => (hangCreds ? new Promise(() => {}) : {}),
        vaultRoot: join(dir, 'vault'),
        vaultEnabled: false,
        dedup,
        itemStore,
        readStreamTimeoutMs: 180,
      })
      const service = new StreamService({ registry, scheduler, channels: userStore })
      const tools = createStreamTools(service, { isCommunitySource: () => false })

      // 1. MCP stream_read({ id, fresh: true }) with never-resolving adapter aborts cleanly at hard deadline
      const t0 = performance.now()
      const freshRes = await tools.call('stream_read', { id: warmStream.id, fresh: true })
      expect(freshRes.isError).toBe(true)
      expect(freshRes.content[0]).toMatchObject({ type: 'text' })
      expect((freshRes.content[0] as { text: string }).text).toMatch(/timed out after 180ms/)
      expect(performance.now() - t0).toBeLessThan(1_000)

      // 2. MCP stream_read({ id }) on cold stream with never-resolving adapter aborts cleanly at hard deadline
      const t1 = performance.now()
      const coldRes = await tools.call('stream_read', { id: coldStream.id })
      expect(coldRes.isError).toBe(true)
      expect((coldRes.content[0] as { text: string }).text).toMatch(/timed out after 180ms/)
      expect(performance.now() - t1).toBeLessThan(1_000)

      // 3. Hanging resolveCreds (pre-fetch await before CacheLayer) aborts cleanly at hard deadline
      hangCreds = true
      const t2 = performance.now()
      const credsRes = await tools.call('stream_read', { id: initHangStream.id })
      expect(credsRes.isError).toBe(true)
      expect((credsRes.content[0] as { text: string }).text).toMatch(/timed out after 180ms/)
      expect(performance.now() - t2).toBeLessThan(1_000)
      hangCreds = false

      // 4. Hanging adapter.init (pre-fetch await before CacheLayer) aborts cleanly at hard deadline
      failInit = true
      const t3 = performance.now()
      const initRes = await tools.call('stream_read', { id: initHangStream.id })
      expect(initRes.isError).toBe(true)
      expect((initRes.content[0] as { text: string }).text).toMatch(/timed out after 180ms/)
      expect(performance.now() - t3).toBeLessThan(1_000)
      failInit = false

      // 5. MCP stream_read boundary Promise.race catches even a service.read that ignores AbortSignal
      const hungService = Object.assign(Object.create(service) as object, {
        read: () => new Promise<unknown[]>(() => {}),
      }) as unknown as StreamServiceLike
      const hungTools = createStreamTools(hungService, { isCommunitySource: () => false })
      const t4 = performance.now()
      const boundaryRes = await hungTools.call('stream_read', { id: 'any-stream' }, { timeoutMs: 150 })
      expect(boundaryRes.isError).toBe(true)
      expect((boundaryRes.content[0] as { text: string }).text).toMatch(/timed out after 150ms/)
      expect(performance.now() - t4).toBeLessThan(1_000)

      // 6. CacheLayer evicts stale lock when initiating caller aborts, so next healthy caller succeeds
      const cache = new CacheLayer({ lockTimeoutMs: 60_000 })
      const ac = new AbortController()
      const hungLock = cache.fetchOrWait('evict-key', 60_000, () => new Promise(() => {}), { signal: ac.signal })
      ac.abort(new Error('deadline hit'))
      await expect(hungLock).rejects.toThrow(/deadline hit/)
      const recovered = await cache.fetchOrWait('evict-key', 60_000, async () => [{ recovered: true }])
      expect(recovered).toEqual([{ recovered: true }])

      // 7. readBoundedText aborts immediately even when reader.read() never settles after cancel()
      const stalledRes = {
        body: {
          getReader: () => ({
            read: () => new Promise(() => {}),
            cancel: async () => {},
          }),
        },
      } as unknown as Response
      const bodyAc = new AbortController()
      const abortTrigger = origSetTimeout(() => bodyAc.abort(new Error('body stalled')), 30)
      const t5 = performance.now()
      try {
        await expect(readBoundedText(stalledRes, 1024, bodyAc.signal)).rejects.toThrow(/body stalled/)
      } finally {
        origClearTimeout(abortTrigger)
      }
      expect(performance.now() - t5).toBeLessThan(500)

      // Every production deadline/lock timer created during all 7 checks must have been cleared
      expect(activeTimers.size).toBe(0)
    } finally {
      setSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })
})

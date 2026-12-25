import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createStreamTools, channelIdForLabel } from './tool-registry.ts'
import { StreamService } from './tools.ts'
import { runInboxSearch } from './inbox-search.ts'
import { Registry } from '../registry/registry.ts'
import { Scheduler } from '../scheduler.ts'
import { DedupStore } from '../dedup-store.ts'
import { ItemStore } from '../item-store.ts'
import { UserStore } from '../store/user-store.ts'
import { createHttpApp } from '../http/app.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import type { Adapter } from '../adapters/types.ts'
import type { SourceManifest } from '../manifest/types.ts'

function mkManifest(partial: Partial<SourceManifest> & { id: string }): SourceManifest {
  return {
    schema_version: 1,
    adapter: 'fake-feed',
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

describe('subscribe_source hot-reload, create_channel, HTTP CRUD & L5 source_health', () => {
  let dir: string
  let dedup: DedupStore
  let itemStore: ItemStore
  let userStore: UserStore
  let knowledgeDb: Database.Database
  let knowledge: KnowledgeMiddlewareStore
  let scheduler: Scheduler
  let service: StreamService
  let fetchCount: number

  beforeEach(() => {
    fetchCount = 0
    dir = mkdtempSync(join(tmpdir(), 'sub-hotreload-'))
    dedup = new DedupStore(join(dir, 'dedup.db'))
    itemStore = new ItemStore(join(dir, 'items.db'))
    userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    knowledgeDb = new Database(join(dir, 'knowledge.db'))
    knowledge = new KnowledgeMiddlewareStore(knowledgeDb)

    const manifests = [
      mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', description: 'generic RSS/Atom feed' }),
    ]
    const registry = new Registry(manifests)
    const adapter: Adapter = {
      id: 'fake-feed',
      init: async () => {},
      fetch: async (params) => {
        fetchCount++
        const url = String(params.url ?? '')
        return {
          title: `Feed for ${url}`,
          items: [
            {
              guid: `${url}#1`,
              title: `Alert from ${url}`,
              link: `${url}/post-1`,
              description: `<p>Security advisory body for ${url}</p>`,
              pubDate: '2026-12-25T10:00:00Z',
            },
          ],
        }
      },
    }

    scheduler = new Scheduler({
      registry,
      streams: [],
      adapters: new Map([['fake-feed', adapter]]),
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
    service = new StreamService({ registry, scheduler, channels: userStore })
  })

  afterEach(() => {
    scheduler.stop()
    dedup.close()
    itemStore.close()
    userStore.close()
    knowledgeDb.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const makeTools = () =>
    createStreamTools(service, {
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

  it('rejects subscribing into a live/embed channel (e.g. Monitoring) instead of creating an unscheduled ghost stream', async () => {
    userStore.putChannel({
      id: 'ch-monitoring',
      label: 'Monitoring',
      present: 'embed',
      stream_ids: [],
      options: { url: 'http://127.0.0.1:8123/live' },
    })
    const tools = makeTools()
    const res = await tools.call('subscribe_source', {
      source_id: '@streamapp/feed/feed-url',
      params: { url: 'https://feeds.example.com/intel-1.xml' },
      channel: 'Monitoring',
    })
    const body = res.value as { error?: string; available?: Array<{ id: string; present: string }> }
    expect(body.error).toContain('Monitoring')
    expect(body.error).toContain('embed')
    // Must not list non-collected channels in `available`
    expect(body.available?.every((c) => c.present === 'timeline' || c.present === 'audio' || c.present === 'video')).toBe(true)
    expect(body.available?.some((c) => c.id === 'ch-monitoring')).toBe(false)
    // Must NOT have persisted a ghost stream into stream.db
    expect(userStore.listStreams()).toHaveLength(0)
    expect(userStore.getChannel('ch-monitoring')?.stream_ids).toEqual([])
  })

  it('keeps default error when channel does not exist and create_channel is omitted, listing only collected channels', async () => {
    userStore.putChannel({
      id: 'ch-monitoring',
      label: 'Monitoring',
      present: 'embed',
      stream_ids: [],
      options: { url: 'http://127.0.0.1:8123/live' },
    })
    const tools = makeTools()
    const res = await tools.call('subscribe_source', {
      source_id: '@streamapp/feed/feed-url',
      params: { url: 'https://feeds.example.com/intel-2.xml' },
      channel: '链上安全情报',
    })
    const body = res.value as { error?: string; available?: Array<{ id: string; present: string }>; hint?: string }
    expect(body.error).toBe('没有叫「链上安全情报」的频道，没有订阅')
    expect(body.hint).toContain('create_channel')
    expect(body.available?.some((c) => c.id === 'ch-monitoring')).toBe(false)
    expect(body.available?.some((c) => c.id === 'default-timeline')).toBe(true)
    expect(userStore.listStreams()).toHaveLength(0)
  })

  it('create_channel: true idempotently creates the timeline channel, hot-loads into scheduler, ticks into inbox_search & L5 source_health, and unsubscribes cleanly', async () => {
    const tools = makeTools()
    const first = await tools.call('subscribe_source', {
      source_id: '@streamapp/feed/feed-url',
      params: { url: 'https://feeds.example.com/sec-a.xml' },
      channel: '链上安全情报',
      create_channel: true,
    })
    const b1 = first.value as { subscribed: string; channel: string; channel_id: string; channel_created?: boolean; scheduled?: boolean }
    expect(b1.subscribed).toMatch(/^feed-url-/)
    expect(b1.channel).toBe('链上安全情报')
    expect(b1.channel_id).toBe(channelIdForLabel('链上安全情报'))
    expect(b1.channel_created).toBe(true)
    expect(b1.scheduled).toBe(true)

    // Second feed into the same new channel reuses the channel idempotently (no duplicate channel)
    const second = await tools.call('subscribe_source', {
      source_id: '@streamapp/feed/feed-url',
      params: { url: 'https://feeds.example.com/sec-b.xml' },
      channel: '链上安全情报',
      create_channel: true,
    })
    const b2 = second.value as { subscribed: string; channel_id: string; channel_created?: boolean }
    expect(b2.channel_id).toBe(b1.channel_id)
    expect(b2.channel_created).toBeUndefined()
    expect(userStore.listChannels().filter((c) => c.label === '链上安全情报')).toHaveLength(1)

    // Immediately visible in stream_list(), stream_status(), and stream_read({ id }) WITHOUT restart
    const listed = (await tools.call('stream_list', {})).value as Array<{ id: string }>
    expect(listed.map((s) => s.id)).toEqual(expect.arrayContaining([b1.subscribed, b2.subscribed]))

    const status = (await tools.call('stream_status', {})).value as Array<{ id: string }>
    expect(status.map((s) => s.id)).toEqual(expect.arrayContaining([b1.subscribed, b2.subscribed]))

    const liveRead = await tools.call('stream_read', { id: b1.subscribed })
    expect(liveRead.isError).toBeUndefined()
    expect(Array.isArray(liveRead.value)).toBe(true)
    expect((liveRead.value as Array<{ title: string }>)[0]?.title).toContain('sec-a.xml')

    // Wait briefly for the immediate background initial tick to finish writing to ItemStore + L5 source_health
    await new Promise((r) => setTimeout(r, 40))
    const inbox = (await tools.call('inbox_search', { channel: '链上安全情报' })).value as {
      items: Array<{ stream_id: string; title: string }>
      matched: number
    }
    expect(inbox.matched).toBe(2)
    expect(inbox.items.map((it) => it.stream_id).sort()).toEqual([b1.subscribed, b2.subscribed].sort())

    // P2: active ticked streams automatically registered into L5 source_health
    const healthList = knowledge.intelligence.reputation.listSourceHealth()
    expect(healthList.map((h) => h.sourceId)).toEqual(expect.arrayContaining([b1.subscribed, b2.subscribed]))
    expect(healthList.find((h) => h.sourceId === b1.subscribed)?.basePollMinutes).toBe(30)

    // Hot-unload via stream_unsubscribe removes from both DB and running scheduler
    const unsub = (await tools.call('stream_unsubscribe', { id: b1.subscribed })).value as { existed: boolean }
    expect(unsub.existed).toBe(true)
    const listedAfter = (await tools.call('stream_list', {})).value as Array<{ id: string }>
    expect(listedAfter.map((s) => s.id)).not.toContain(b1.subscribed)
    const readAfter = await tools.call('stream_read', { id: b1.subscribed })
    expect(readAfter.isError).toBe(true)
    expect(fetchCount).toBeGreaterThanOrEqual(2)
  })

  it('stream_subscribe and HTTP POST/DELETE /api/streams hot-load and hot-unload in the running scheduler', async () => {
    const tools = makeTools()
    await tools.call('stream_subscribe', {
      id: 'manual-sec-stream',
      description: 'Manual Security Stream',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://feeds.example.com/manual.xml' } }],
      cadence_seconds: 900,
      vault_subdir: 'manual-sec',
    })
    expect(service.list().map((s) => s.id)).toContain('manual-sec-stream')
    expect(scheduler.has('manual-sec-stream')).toBe(true)

    const app = createHttpApp({
      service,
      channelStore: userStore,
      itemStore,
      health: async () => ({ cookies: { domains: [], updatedAt: null }, manifests: 1, streams: scheduler.list().length }),
    })
    const postRes = await app.request('/api/streams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'http-sec-stream',
        label: 'HTTP Security Stream',
        strategy: 'fanout',
        cadence_seconds: 900,
        members: [{ plugin: 'feed', source: '@streamapp/feed/feed-url', params: { url: 'https://feeds.example.com/http.xml' } }],
        options: { vault_subdir: 'http-sec' },
        channel_id: 'default-timeline',
      }),
    })
    expect(postRes.status).toBe(201)
    expect(service.list().map((s) => s.id)).toContain('http-sec-stream')
    expect(scheduler.has('http-sec-stream')).toBe(true)

    const delRes = await app.request('/api/streams/http-sec-stream', { method: 'DELETE' })
    expect(delRes.status).toBe(200)
    expect(service.list().map((s) => s.id)).not.toContain('http-sec-stream')
    expect(scheduler.has('http-sec-stream')).toBe(false)
  })
})

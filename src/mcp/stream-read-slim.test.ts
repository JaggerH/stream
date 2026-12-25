import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStreamTools } from './tool-registry.ts'
import { StreamService } from './tools.ts'
import {
  slimStreamReadItem,
  slimStreamReadItems,
  normalizeStreamReadLimit,
  STREAM_READ_CONTENT_TEXT_MAX_CHARS,
  STREAM_READ_DEFAULT_LIMIT,
  STREAM_READ_MAX_LIMIT,
} from './stream-read-slim.ts'
import { Registry } from '../registry/registry.ts'
import { Scheduler } from '../scheduler.ts'
import { DedupStore } from '../dedup-store.ts'
import { ItemStore, type StoredItem } from '../item-store.ts'
import { UserStore } from '../store/user-store.ts'
import { FeedAdapter } from '../../packages/feed/adapter.ts'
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

/** Build a deterministic realistic ~15.5 KB security article body (so 4x duplication ≈ 62 KB/item). */
function buildLargeArticle(index: number): { html: string; text: string } {
  const paragraphs = Array.from({ length: 85 }, (_, p) => {
    return `Section ${index}.${p + 1}: Audit finding analyzing smart contract invariant checks, oracle price bounds, reentrancy guards, and cross-chain message verification for protocol revision ${index}-${p + 1}.`
  })
  const text = paragraphs.join(' ')
  const html = paragraphs.map((p) => `<p>${p}</p>`).join('\n')
  return { html, text }
}

function buildHeavyRssXml(count: number, host = 'https://security.example.com'): string {
  const items = Array.from({ length: count }, (_, idx) => {
    const n = idx + 1
    const { html } = buildLargeArticle(n)
    return `<item>
      <guid>${host}/post-${n}</guid>
      <title>Advisory #${n}</title>
      <link>${host}/post-${n}</link>
      <author>SecTeam</author>
      <pubDate>Thu, 25 Dec 2026 ${String(n % 24).padStart(2, '0')}:00:00 GMT</pubDate>
      <description><![CDATA[${html}]]></description>
    </item>`
  }).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Heavy Security Feed</title>${items}</channel></rss>`
}

describe('MCP stream_read payload slimming, limit & include_full_body', () => {
  let dir: string
  let dedup: DedupStore
  let itemStore: ItemStore
  let userStore: UserStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-read-slim-'))
    dedup = new DedupStore(join(dir, 'dedup.db'))
    itemStore = new ItemStore(join(dir, 'items.db'))
    userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
  })

  afterEach(() => {
    dedup.close()
    itemStore.close()
    userStore.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('normalizes limit defaults and bounds (default 20, max 100)', () => {
    expect(normalizeStreamReadLimit(undefined)).toBe(STREAM_READ_DEFAULT_LIMIT)
    expect(normalizeStreamReadLimit(5)).toBe(5)
    expect(normalizeStreamReadLimit(250)).toBe(STREAM_READ_MAX_LIMIT)
  })

  it('slimStreamReadItem strips 4x duplicated blobs while preserving short structured raw fields and first 2000 chars', () => {
    const { html, text } = buildLargeArticle(1)
    const fullItem: StoredItem = {
      id: 'item-sec-01',
      stream_id: 'sec-stream',
      source_id: '@streamapp/feed/feed-url',
      source_type: 'rsshub-bridge',
      source_route: 'https://security.example.com/rss.xml',
      fetched_at: '2026-12-25T12:00:00.000Z',
      timestamp: '2026-12-25T10:00:00.000Z',
      title: 'Protocol X Post-Mortem',
      url: 'https://security.example.com/post-1',
      author: 'Researcher',
      body_html: html,
      body_text: text,
      content: {
        archetype: 'text',
        title: 'Protocol X Post-Mortem',
        text,
      },
      raw: {
        guid: 'https://security.example.com/post-1',
        link: 'https://security.example.com/post-1',
        title: 'Protocol X Post-Mortem',
        pubDate: 'Thu, 25 Dec 2026 10:00:00 GMT',
        author: 'Researcher',
        description: html,
        content: html,
        summary: text,
        html,
        text,
        amount: 18_500_000,
        chain: ['Ethereum', 'Arbitrum'],
        classification: 'Protocol Logic',
        technique: 'Flash Loan Attack',
      },
      type: 'post',
    }

    const rawBytes = Buffer.byteLength(JSON.stringify(fullItem), 'utf8')
    expect(rawBytes).toBeGreaterThan(60_000)

    const slim = slimStreamReadItem(fullItem) as Record<string, unknown>
    const slimBytes = Buffer.byteLength(JSON.stringify(slim), 'utf8')
    expect(slimBytes).toBeLessThan(3_000)

    expect(slim.id).toBe('item-sec-01')
    expect(slim.title).toBe('Protocol X Post-Mortem')
    expect(slim.url).toBe('https://security.example.com/post-1')
    expect(slim.body_html).toBeUndefined()
    expect(slim.body_html_omitted).toBe(true)
    expect(slim.body_text).toBeUndefined()
    expect(slim.content_truncated).toBe(true)
    expect(slim.full_length).toBe(text.length)

    const content = slim.content as { archetype: string; text: string }
    expect(content.archetype).toBe('text')
    expect(content.text).toHaveLength(STREAM_READ_CONTENT_TEXT_MAX_CHARS)
    expect(content.text).toBe(text.slice(0, STREAM_READ_CONTENT_TEXT_MAX_CHARS))

    const raw = slim.raw as Record<string, unknown>
    expect(raw.description).toBeUndefined()
    expect(raw.content).toBeUndefined()
    expect(raw.summary).toBeUndefined()
    expect(raw.html).toBeUndefined()
    expect(raw.text).toBeUndefined()
    expect(raw.amount).toBe(18_500_000)
    expect(raw.chain).toEqual(['Ethereum', 'Arbitrum'])
    expect(raw.classification).toBe('Protocol Logic')
    expect(raw.technique).toBe('Flash Loan Attack')
    expect(raw.guid).toBe('https://security.example.com/post-1')
    expect(raw.link).toBe('https://security.example.com/post-1')
    expect(raw.title).toBe('Protocol X Post-Mortem')
    expect(raw.pubDate).toBe('Thu, 25 Dec 2026 10:00:00 GMT')
    expect(raw.author).toBe('Researcher')

    // includeFullBody: true returns exact original object untouched
    expect(slimStreamReadItems([fullItem], { includeFullBody: true })).toEqual([fullItem])
  })

  it('slims a 20-item 60KB/item (~1.2MB) RSS stream below 50KB (>95% reduction), preserves structured fields & 2000-char text, and honors include_full_body and limit', async () => {
    const heavyXml = buildHeavyRssXml(25)
    const feedAdapter = new FeedAdapter(async () => heavyXml)
    const manifests = [
      mkManifest({ id: '@streamapp/feed/feed-url', pluginId: 'feed', adapter: 'feed' }),
    ]
    const registry = new Registry(manifests)
    const rssStream: Stream = {
      id: 'heavy-rss-25',
      description: 'Heavy Security RSS',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://security.example.com/heavy.xml' } }],
      cadence_seconds: 1800,
      vault_subdir: 'heavy-rss',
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
      itemStore,
    })

    const tick = await scheduler.tick(rssStream.id)
    expect(tick.written).toBe(25)

    // Also verify structured catalog-diff-style raw metadata survives intact in ItemStore -> stream_read
    const structuredItem: StoredItem = {
      id: 'hack-01',
      stream_id: 'structured-hacks',
      source_id: '@streamapp/feed/catalog-diff',
      source_type: 'rsshub-bridge',
      source_route: 'catalog-diff',
      fetched_at: '2026-12-25T12:00:00.000Z',
      timestamp: '2026-12-25T10:00:00.000Z',
      title: 'Protocol Alpha',
      url: 'https://alerts.example.com/incidents/1',
      body_text: 'amount: 12,000,000\nchain: Ethereum\nclassification: Access Control',
      content: {
        archetype: 'text',
        text: 'amount: 12,000,000\nchain: Ethereum\nclassification: Access Control',
      },
      raw: {
        guid: 'alpha-1',
        title: 'Protocol Alpha',
        url: 'https://alerts.example.com/incidents/1',
        amount: 12_000_000,
        chain: ['Ethereum'],
        classification: 'Access Control',
        technique: 'Private Key Compromise',
      },
      type: 'post',
    }
    itemStore.add(structuredItem, 'post')
    scheduler.add({
      id: 'structured-hacks',
      description: 'Structured Hacks',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://alerts.example.com/feed.xml' } }],
      cadence_seconds: 3600,
      vault_subdir: 'hacks',
    })

    const remembered: unknown[][] = []
    const service = new StreamService({ registry, scheduler, channels: userStore })
    const tools = createStreamTools(service, {
      isCommunitySource: () => false,
      rememberItems: (items) => {
        remembered.push(items)
      },
    })

    // 1. Full payload baseline via include_full_body: true (20 items by default)
    const fullRes = await tools.call('stream_read', { id: rssStream.id, include_full_body: true })
    expect(fullRes.isError).toBeUndefined()
    const fullItems = fullRes.value as StoredItem[]
    expect(fullItems).toHaveLength(20)
    const fullTextPayload = (fullRes.content[0] as { text: string }).text
    const fullPayloadBytes = Buffer.byteLength(fullTextPayload, 'utf8')
    expect(fullPayloadBytes).toBeGreaterThan(1_200_000)
    expect(fullItems[0].body_html!.length).toBeGreaterThan(10_000)
    expect(fullItems[0].body_text!.length).toBeGreaterThan(10_000)
    expect(fullItems[0].content!.text!.length).toBeGreaterThan(10_000)
    expect(((fullItems[0].raw as Record<string, unknown>).description as string).length).toBeGreaterThan(10_000)

    // 2. Default slimmed stream_read({ id }): 20 items, < 50 KB (> 95% reduction), preserves first 2000 chars
    const slimRes = await tools.call('stream_read', { id: rssStream.id })
    expect(slimRes.isError).toBeUndefined()
    const slimItems = slimRes.value as Array<Record<string, unknown>>
    expect(slimItems).toHaveLength(20)

    const slimTextPayload = (slimRes.content[0] as { text: string }).text
    const slimPayloadBytes = Buffer.byteLength(slimTextPayload, 'utf8')
    expect(slimPayloadBytes).toBeLessThan(50 * 1024)
    const reductionRatio = 1 - slimPayloadBytes / fullPayloadBytes
    expect(reductionRatio).toBeGreaterThan(0.95)

    // Verify first slimmed item retains id, title, url, first 2000 chars of content.text, truncation flags & short raw fields
    const firstSlim = slimItems[0]
    const firstFull = fullItems[0]
    expect(firstSlim.id).toBe(firstFull.id)
    expect(firstSlim.title).toBe(firstFull.title)
    expect(firstSlim.url).toBe(firstFull.url)
    expect(firstSlim.body_html).toBeUndefined()
    expect(firstSlim.body_html_omitted).toBe(true)
    expect(firstSlim.body_text).toBeUndefined()
    expect(firstSlim.content_truncated).toBe(true)
    expect(firstSlim.full_length).toBe(firstFull.content!.text!.length)
    expect((firstSlim.content as { text: string }).text).toBe(
      firstFull.content!.text!.slice(0, STREAM_READ_CONTENT_TEXT_MAX_CHARS),
    )
    const firstRaw = firstSlim.raw as Record<string, unknown>
    expect(firstRaw.description).toBeUndefined()
    expect(firstRaw.guid).toBe((firstFull.raw as Record<string, unknown>).guid)
    expect(firstRaw.link).toBe((firstFull.raw as Record<string, unknown>).link)
    expect(firstRaw.title).toBe((firstFull.raw as Record<string, unknown>).title)
    expect(firstRaw.pubDate).toBe((firstFull.raw as Record<string, unknown>).pubDate)
    expect(firstRaw.author).toBe('SecTeam')

    // Snapshot hand-over still remembers FULL items so extract({ item: id }) has complete body
    const lastRemembered = remembered[remembered.length - 1] as StoredItem[]
    expect(lastRemembered).toHaveLength(20)
    expect(lastRemembered[0].body_html!.length).toBeGreaterThan(10_000)

    // 3. Structured short raw fields (amount / chain / classification / technique) are preserved verbatim
    const structRes = await tools.call('stream_read', { id: 'structured-hacks' })
    expect(structRes.isError).toBeUndefined()
    const structItems = structRes.value as Array<Record<string, unknown>>
    expect(structItems).toHaveLength(1)
    expect(structItems[0].content_truncated).toBeUndefined()
    expect(structItems[0].raw).toMatchObject({
      amount: 12_000_000,
      chain: ['Ethereum'],
      classification: 'Access Control',
      technique: 'Private Key Compromise',
    })

    // 4. Explicit limit parameter caps returned items (both below and above default 20)
    const lim5 = await tools.call('stream_read', { id: rssStream.id, limit: 5 })
    expect(lim5.isError).toBeUndefined()
    expect(lim5.value as unknown[]).toHaveLength(5)

    const lim25 = await tools.call('stream_read', { id: rssStream.id, limit: 25 })
    expect(lim25.isError).toBeUndefined()
    expect(lim25.value as unknown[]).toHaveLength(25)

    // Direct source fetch also honors limit
    const directLim3 = await tools.call('stream_read', {
      id: '@streamapp/feed/feed-url',
      params: { url: 'https://security.example.com/heavy.xml' },
      limit: 3,
    })
    expect(directLim3.isError).toBeUndefined()
    expect(directLim3.value as unknown[]).toHaveLength(3)
  })
})

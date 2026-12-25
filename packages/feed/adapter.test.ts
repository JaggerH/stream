import { afterEach, describe, it, expect, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { FeedAdapter, readBoundedText } from './adapter.ts'
import { hostNormalizers } from '../../src/content/normalize.ts'
import { planExtract } from '../../shared/extract/plan.ts'
import { callerFetchGuardPolicy, configureCallerFetchGuard, CallerUrlBlockedError, withCallerFetchGuard } from '../../src/net/caller-fetch-guard.ts'
import type { SourceManifest } from '../../src/manifest/types.ts'

const manifest = { id: 'feed-url', adapter: 'feed' } as unknown as SourceManifest
const RSS = '<rss><channel><title>T</title><item><guid>g1</guid><title>a</title></item></channel></rss>'

afterEach(() => {
  configureCallerFetchGuard(null)
  vi.restoreAllMocks()
})

describe('FeedAdapter — shape', () => {
  it('fetch emits feed items with the feed\'s own guid, plus the channel title', async () => {
    const a = new FeedAdapter(async () => RSS)
    const r = await a.fetch({ url: 'https://example.com/feed' }, manifest)
    expect(r).toMatchObject({ title: 'T', items: [{ guid: 'g1', title: 'a' }] })
  })

  it('missing url param and non-feed documents are errors, not silent empties', async () => {
    const a = new FeedAdapter(async () => RSS)
    await expect(a.fetch({}, manifest)).rejects.toThrow(/url/)
    const bad = new FeedAdapter(async () => '<html><body>hi</body></html>')
    await expect(bad.fetch({ url: 'https://example.com/' }, manifest)).rejects.toThrow(/no RSS/)
  })

  it('forwards optional user_agent param to fetchDoc and keeps default when omitted', async () => {
    const calls: Array<{ url: string; userAgent?: string }> = []
    const a = new FeedAdapter(async (url, opts) => {
      calls.push({ url, userAgent: opts?.userAgent })
      return RSS
    })
    await a.fetch(
      { url: 'https://data.sec.gov/rss/10-k.xml', user_agent: 'ExampleIntel/1.0 (ops@example.com)' },
      manifest,
    )
    await a.fetch({ url: 'https://example.com/default.xml' }, manifest)
    expect(calls).toEqual([
      { url: 'https://data.sec.gov/rss/10-k.xml', userAgent: 'ExampleIntel/1.0 (ops@example.com)' },
      { url: 'https://example.com/default.xml', userAgent: undefined },
    ])
  })
})

describe('FeedAdapter — 内网拒绝（与 read_url 同一套守卫）', () => {
  // 缺省传输走 safeFetchResponse：私网地址在守卫关闭时也被主机名级闸拒绝（连请求都不发）。
  it.each([
    'http://127.0.0.1/feed.xml', // loopback
    'http://10.0.0.1/feed.xml', // private range
    'http://192.168.1.1/feed.xml', // private range
    'http://169.254.169.254/latest/meta-data/', // link-local / cloud metadata
    'http://[::1]/feed.xml', // IPv6 loopback
  ])('%s 被拒且不发请求', async (url) => {
    const spy = vi.spyOn(globalThis, 'fetch')
    const a = new FeedAdapter() // 缺省传输 = safeFetchResponse 那条真守卫
    await expect(a.fetch({ url }, manifest)).rejects.toThrow(/fetch failed/)
    expect(spy).not.toHaveBeenCalled()
  })

  // 守卫激活时（read_url 门的作用域里）走连接层逐跳判：拒绝原样冒泡为 CallerUrlBlockedError。
  it('guard active: private addresses reject with CallerUrlBlockedError', async () => {
    configureCallerFetchGuard(callerFetchGuardPolicy({ reject_private: true, allow: [] }))
    const a = new FeedAdapter()
    await expect(
      withCallerFetchGuard(() => a.fetch({ url: 'http://127.0.0.1:3425/feed.xml' }, manifest)),
    ).rejects.toBeInstanceOf(CallerUrlBlockedError)
  })
})

describe('FeedAdapter — 本地 feed 集成（采集→入库→新条目再采集）', () => {
  let server: Server
  let base = ''
  const entries: string[] = [
    '<item><guid>e1</guid><title>one</title><link>https://example.com/1</link></item>',
    '<item><guid>e2</guid><title>two</title><link>https://example.com/2</link></item>',
  ]

  const feedXml = () =>
    `<rss><channel><title>Local Feed</title>${entries.join('\n')}</channel></rss>`

  const start = async () =>
    new Promise<void>((resolve) => {
      server = createServer((_req, res) => {
        res.setHeader('content-type', 'application/rss+xml')
        res.end(feedXml())
      }).listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed.xml`
        resolve()
      })
    })

  it('first harvest N items; a new entry in the feed adds exactly that one', async () => {
    // 本地 feed 在回环地址上——用注入的 fetcher 打它（守卫对回环的拒绝已在上面的用例单独验）。
    const a = new FeedAdapter(async () => {
      const res = await fetch(base)
      return res.text()
    })
    await start()
    try {
      const { persistItems } = await import('../../src/stream-pipeline.ts')
      const { DedupStore } = await import('../../src/dedup-store.ts')
      const dedup = new DedupStore(':memory:')

      const first = await a.fetch({ url: base }, manifest)
      const w1 = await persistItems('feed-stream', base, (first as { items: unknown[] }).items, undefined, dedup)
      expect(w1).toEqual({ fetched: 2, written: 2 }) // 第一次：两条全进

      // feed 新增一条，其余不变：第二次采集只多这一条
      entries.push('<item><guid>e3</guid><title>three</title><link>https://example.com/3</link></item>')
      const second = await a.fetch({ url: base }, manifest)
      const w2 = await persistItems('feed-stream', base, (second as { items: unknown[] }).items, undefined, dedup)
      expect(w2).toEqual({ fetched: 3, written: 1 }) // 只多 e3

      // 内容没变的旧条目再采一遍：0 新（身份来自 feed 自己的 guid，不是 feed 地址）
      const third = await a.fetch({ url: base }, manifest)
      const w3 = await persistItems('feed-stream', base, (third as { items: unknown[] }).items, undefined, dedup)
      expect(w3).toEqual({ fetched: 3, written: 0 })
      dedup.close()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('FeedAdapter — podcast audio reaches the normalizer + extract plan', () => {
  // 真实播客 RSS 的形状（Substack / Transistor / Megaphone 都是这个骨架）：正文在 description，
  // 音频在 <enclosure type="audio/mpeg">，时长在 <itunes:duration>。
  const PODCAST = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel>
  <title>Acquired</title>
  <item>
    <title>Ep 1</title>
    <link>https://www.acquired.fm/episodes/1</link>
    <guid>ep-1</guid>
    <description><![CDATA[<p>Show notes for ep 1</p>]]></description>
    <enclosure url="https://media.transistor.fm/abc/ep1.mp3" type="audio/mpeg" length="12345678"/>
    <itunes:duration>1:23:45</itunes:duration>
  </item>
  <item>
    <title>Ep 2</title>
    <link>https://www.acquired.fm/episodes/2</link>
    <guid>ep-2</guid>
    <enclosure url="https://feeds.megaphone.fm/nopriors/ep2.mp3" type="audio/mpeg" length="9"/>
    <itunes:duration>45:10</itunes:duration>
  </item>
  <item>
    <title>Ep 3</title>
    <link>https://www.acquired.fm/episodes/3</link>
    <guid>ep-3</guid>
    <enclosure url="https://anchor.fm/s/123/podcast/play/456/ep3.m4a" type="audio/mp4"/>
    <itunes:duration>3600</itunes:duration>
  </item>
</channel>
</rss>`

  const ARTICLE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Blog</title>
  <item><title>A post</title><link>https://blog.example/post</link><guid>p1</guid>
    <description>Just a plain article body</description></item>
</channel></rss>`

  const feedManifest = { id: 'feed-url', adapter: 'feed' } as unknown as SourceManifest
  const caps = { stt: true, ocr: true, article: true }

  async function normalizeFirst(xml: string) {
    const a = new FeedAdapter(async () => xml)
    const r = (await a.fetch({ url: 'https://feeds.example/feed' }, feedManifest)) as { items: Array<Record<string, unknown>> }
    return hostNormalizers.normalize(r.items[0]!, feedManifest)
  }

  it('audio enclosure → archetype audio, playable track, exact duration_s', async () => {
    const content = await normalizeFirst(PODCAST)
    expect(content.archetype).toBe('audio')
    expect(content.media?.[0]).toMatchObject({
      kind: 'audio',
      url: 'https://media.transistor.fm/abc/ep1.mp3',
      duration_s: 5025, // 1:23:45
    })
    // Show notes are not dropped in favour of the audio track.
    expect(content.text).toContain('Show notes for ep 1')
  })

  it('MM:SS and plain-seconds durations parse to exact seconds', async () => {
    const a = new FeedAdapter(async () => PODCAST)
    const r = (await a.fetch({ url: 'https://feeds.example/feed' }, feedManifest)) as { items: Array<Record<string, unknown>> }
    const c2 = hostNormalizers.normalize(r.items[1]!, feedManifest)
    const c3 = hostNormalizers.normalize(r.items[2]!, feedManifest)
    expect((c2.media?.[0] as { duration_s?: number }).duration_s).toBe(2710) // 45:10
    expect((c3.media?.[0] as { duration_s?: number }).duration_s).toBe(3600) // plain seconds
  })

  it('extract routes the podcast item straight to the stt branch', async () => {
    const content = await normalizeFirst(PODCAST)
    expect(planExtract(content, caps)).toEqual({ ok: true, branch: 'stt' })
  })

  it('a plain article feed stays text and never plans stt', async () => {
    const content = await normalizeFirst(ARTICLE)
    expect(content.archetype).toBe('text')
    expect(content.media ?? []).toEqual([])
    const plan = planExtract(content, caps)
    expect(plan.ok).toBe(true)
    expect(plan).not.toMatchObject({ branch: 'stt' })
  })
})

describe('FeedAdapter — bounded latency, limit, signal & streaming caps', () => {
  it('respects params.limit and forwards both user_agent and ctx.signal to the fetcher', async () => {
    let receivedSignal: AbortSignal | undefined
    let receivedUserAgent: string | undefined
    const itemsXml = Array.from({ length: 20 }, (_, i) => `<item><guid>g-${i}</guid><title>Item ${i}</title></item>`).join('')
    const a = new FeedAdapter(async (_url, opts) => {
      receivedSignal = opts?.signal
      receivedUserAgent = opts?.userAgent
      return `<rss><channel><title>Many</title>${itemsXml}</channel></rss>`
    })
    const ctrl = new AbortController()
    const res = (await a.fetch(
      { url: 'https://feeds.example/many.xml', limit: 3, user_agent: 'CustomAgent/1.0 (ops@example.com)' },
      manifest,
      { runtimeConfig: {}, signal: ctrl.signal },
    )) as { items: unknown[] }
    expect(receivedSignal).toBe(ctrl.signal)
    expect(receivedUserAgent).toBe('CustomAgent/1.0 (ops@example.com)')
    expect(res.items).toHaveLength(3)
  })

  it('readBoundedText enforces maxBytes on chunked streams with no Content-Length and aborts cleanly on timeout', async () => {
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600))
        controller.enqueue(new Uint8Array(600))
        controller.close()
      },
    })
    await expect(readBoundedText(new Response(bigStream), 1000)).rejects.toThrow(/exceeded 1000 bytes/)

    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<rss>'))
        // deliberately never closes
      },
    })
    const t0 = performance.now()
    await expect(readBoundedText(new Response(stalled), 10_000, AbortSignal.timeout(80))).rejects.toBeTruthy()
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it('concurrent 7 RSS fetches: 1 slow/stalled feed fails within timeout budget without blocking the other 6', async () => {
    const adapter = new FeedAdapter(async (url, opts) => {
      if (url.includes('stalled')) {
        return await new Promise<string>((_resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout')), 120)
          opts?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
        })
      }
      return `<rss><channel><title>${url}</title><item><guid>${url}#1</guid><title>ok</title></item></channel></rss>`
    })
    const urls = [
      'https://feeds.example/1.xml',
      'https://feeds.example/2.xml',
      'https://feeds.example/3.xml',
      'https://feeds.example/stalled.xml',
      'https://feeds.example/5.xml',
      'https://feeds.example/6.xml',
      'https://feeds.example/7.xml',
    ]
    const t0 = performance.now()
    const settled = await Promise.allSettled(urls.map((url) => adapter.fetch({ url }, manifest)))
    const wallMs = performance.now() - t0
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(6)
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1)
    expect(wallMs).toBeLessThan(1000)
  })
})

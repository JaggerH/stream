import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ArticleCache,
  disposeTrafilaturaWorker,
  extractArticleFromHtml,
  getTrafilaturaWorkerStats,
  selectedArticleExtractor,
} from './extract.ts'

const articles = new ArticleCache()
import { ownedFetch } from '../http/owned-outbound.ts'

// safe-fetch（extractArticle 的取数器）现在走 ownedFetch —— 一条被内嵌 RSSHub rewriter 够不着的
// 通道。owned 在启动期快照原始 fetch，故意免疫运行时对 globalThis.fetch 的替换（vi.stubGlobal 与
// rewriter 是同一类东西），所以 mock 必须打在 ownedFetch 这个真实出站边界上，而非全局 fetch。
vi.mock('../http/owned-outbound.ts', () => ({
  ownedFetch: vi.fn(),
  owned: { httpGet: vi.fn(), httpsGet: vi.fn(), httpRequest: vi.fn(), httpsRequest: vi.fn() },
}))

function mockPage(html: string, contentType = 'text/html') {
  vi.mocked(ownedFetch).mockImplementation((url) =>
    Promise.resolve({
      ok: true,
      url: String(url),
      headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? contentType : null) },
      arrayBuffer: async () => new TextEncoder().encode(html).buffer,
    } as unknown as Response)
  )
}

afterEach(() => vi.clearAllMocks())

describe('articles.extract（实例缓存）', () => {
  it('extracts the main content and strips scripts/handlers', async () => {
    mockPage(`<!DOCTYPE html><html><head><title>Hello World</title>
      <meta property="og:image" content="https://example.com/cover.jpg"></head>
      <body><nav>nav junk</nav>
      <article><h1>Hello World</h1>
      <p>Real body paragraph one with enough words to be scored as content here.</p>
      <p>Second paragraph also with a fair number of words to keep the scorer happy.</p>
      <script>alert('xss')</script>
      <p onclick="evil()">handler para</p></article>
      <footer>footer junk</footer></body></html>`)

    const a = await articles.extract('https://example.com/unique-1')
    expect(a).not.toBeNull()
    expect(a!.title).toBe('Hello World')
    expect(a!.html).toBeTruthy()
    expect(a!.html).not.toMatch(/<script/i)
    expect(a!.html).not.toMatch(/onclick/i)
    expect(a!.html).toContain('Real body paragraph')
    expect(a!.domain).toBe('example.com')
  })

  it('returns null for a non-html response', async () => {
    mockPage('', 'application/json')
    expect(await articles.extract('https://example.com/unique-2')).toBeNull()
  })

  it('refuses private/loopback hosts (SSRF guard)', async () => {
    expect(await articles.extract('http://127.0.0.1/secret')).toBeNull()
    expect(await articles.extract('http://localhost:8080/x')).toBeNull()
  })
})

describe('一个实例一张缓存', () => {
  it('A 命中内存缓存不再出网；B 看不到 A 的缓存，各自出网', async () => {
    const a = new ArticleCache()
    const b = new ArticleCache()
    let hits = 0
    vi.mocked(ownedFetch).mockImplementation((url) => {
      hits++
      return Promise.resolve({
        ok: true,
        url: String(url),
        headers: { get: () => 'text/html' },
        arrayBuffer: async () => new TextEncoder().encode(
          '<html><head><title>T</title></head><body><article><p>正文内容正文内容正文内容</p></article></body></html>',
        ).buffer,
      } as unknown as Response)
    })
    await a.extract('https://one.example/page')
    await a.extract('https://one.example/page')   // A 第二次：内存缓存命中，不出网
    await b.extract('https://one.example/page')   // B 没有这份缓存：再出网一次
    expect(hits).toBe(2)
  })
})

// 页面元数据里的发布时间（`Article.published`）——JSON-LD datePublished、
// article:published_time、<time datetime> 三种来源各认得出（Defuddle 的优先级就是 JSON-LD 在前）。
describe('articles.extract — 页面元数据的发布时间', () => {
  const BODY = '<article><p>Real body paragraph one with enough words to be scored as content here.</p>'
    + '<p>Second paragraph also with a fair number of words to keep the scorer happy.</p></article>'

  it('JSON-LD datePublished', async () => {
    mockPage(`<!DOCTYPE html><html><head><title>A</title><script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-09-28T08:00:00Z"}</script></head><body>${BODY}</body></html>`)
    const a = await articles.extract('https://example.com/meta-1')
    expect(a?.published).toBeTruthy()
    expect(a!.published!.slice(0, 10)).toBe('2026-09-28')
  })

  it('meta article:published_time', async () => {
    mockPage(`<!DOCTYPE html><html><head><title>B</title><meta property="article:published_time" content="2026-09-28T09:30:00+08:00"></head><body>${BODY}</body></html>`)
    const a = await articles.extract('https://example.com/meta-2')
    expect(a?.published).toBeTruthy()
    expect(a!.published!.slice(0, 10)).toBe('2026-09-28')
  })

  it('<time datetime>', async () => {
    mockPage(`<!DOCTYPE html><html><head><title>C</title></head><body>${BODY}<time datetime="2026-09-28T00:00:00Z">Sep 28, 2026</time></body></html>`)
    const a = await articles.extract('https://example.com/meta-3')
    expect(a?.published).toBeTruthy()
    expect(a!.published!.slice(0, 10)).toBe('2026-09-28')
  })

  it('页面没写日期 → published 为空', async () => {
    mockPage(`<!DOCTYPE html><html><head><title>D</title></head><body>${BODY}</body></html>`)
    const a = await articles.extract('https://example.com/meta-5')
    expect(a?.published ?? '').toBe('')
  })

  it('JSON-LD datePublished 优先于 article:published_time 与 <time datetime>', () => {
    const a = extractArticleFromHtml(`<!DOCTYPE html><html><head><title>E</title>
      <meta property="article:published_time" content="2026-03-04T09:30:00+08:00">
      <script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-01-02T08:00:00Z"}</script>
      </head><body>${BODY}<time datetime="2026-05-06T00:00:00Z">May 6</time></body></html>`, 'https://example.com/meta-6')
    expect(a?.published?.slice(0, 10)).toBe('2026-01-02')
    expect(a?.sourceUrl).toBe('https://example.com/meta-6')
    expect(a?.domain).toBe('example.com')
  })

  it('extracts author / description / leadImage from JSON-LD and meta tags', () => {
    const a = extractArticleFromHtml(`<!DOCTYPE html><html><head><title>F</title>
      <meta property="og:description" content="Page description">
      <meta property="og:image" content="/cover.jpg">
      <script type="application/ld+json">{"@type":"BlogPosting","author":{"name":"Jane Doe"},"headline":"Hello F"}</script>
      </head><body>${BODY}</body></html>`, 'https://example.com/meta-7')
    expect(a?.author).toBe('Jane Doe')
    expect(a?.excerpt).toBe('Page description')
    expect(a?.leadImage).toBe('https://example.com/cover.jpg')
    expect(a?.title).toBeTruthy()
  })
})

describe('extractor engine selection (opt-in trafilatura / hybrid)', () => {
  const BODY = '<article><p>Real body paragraph one with enough words to be scored as content here.</p>'
    + '<p>Second paragraph also with a fair number of words to keep the scorer happy.</p></article>'
  const LONG_BODY = '<article>'
    + '<p>First full paragraph with plenty of prose words so Readability word count easily clears the hybrid threshold without needing any external fallback.</p>'
    + '<p>Second full paragraph providing concrete narrative detail, multiple sentences, and clean structure that passes boilerplate guards cleanly on its own.</p>'
    + '<p>Third full paragraph ensuring total word count is comfortably above sixty words for pure Node extraction verification in hybrid mode.</p>'
    + '</article>'

  function makeFakePythonWrapper(dir: string, payload: Record<string, unknown>): string {
    const fake = join(dir, 'fake-python')
    const jsonPayload = JSON.stringify(payload)
    // Executable wrapper invoking Node to speak the persistent JSON-lines protocol (zero Python needed in CI)
    writeFileSync(
      fake,
      `#!${process.execPath}
const readline = require('node:readline');
const payload = ${jsonPayload};
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, version: 'fake-2.4.0' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.cmd === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: process.pid, shutdown: true }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: process.pid, result: payload }) + '\\n');
});
`,
    )
    chmodSync(fake, 0o755)
    return fake
  }

  afterEach(async () => {
    delete process.env.STREAM_ARTICLE_EXTRACTOR
    delete process.env.STREAM_TRAFILATURA_PYTHON
    delete process.env.STREAM_TRAFILATURA_WORKERS
    delete process.env.STREAM_TRAFILATURA_IDLE_MS
    delete process.env.STREAM_TRAFILATURA_TIMEOUT_MS
    await disposeTrafilaturaWorker()
  })

  it('defaults to pure-Node readability; explicit trafilatura and hybrid opt in', () => {
    expect(selectedArticleExtractor({})).toBe('readability')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'readability' })).toBe('readability')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'nonsense' })).toBe('readability')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'trafilatura' })).toBe('trafilatura')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'hybrid' })).toBe('hybrid')
  })

  it('never spawns trafilatura worker in default readability mode', async () => {
    mockPage(`<!DOCTYPE html><html><head><title>Pure Node</title></head><body>${BODY}</body></html>`)
    const a = await new ArticleCache().extract('https://example.com/pure-node')
    expect(a?.title).toBe('Pure Node')
    expect(getTrafilaturaWorkerStats()).toBeNull()
  })

  it('falls back to readability when python/trafilatura is absent', async () => {
    process.env.STREAM_ARTICLE_EXTRACTOR = 'trafilatura'
    process.env.STREAM_TRAFILATURA_PYTHON = '/nonexistent/python-for-m1a-test'
    mockPage(`<!DOCTYPE html><html><head><title>Fallback Title</title></head><body>${BODY}</body></html>`)
    const a = await new ArticleCache().extract('https://example.com/traf-fallback')
    expect(a?.title).toBe('Fallback Title')
    expect(a?.html).toContain('Real body paragraph')
  })

  it('reuses one warm persistent trafilatura worker across multiple URLs when enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stream-traf-test-'))
    const fake = makeFakePythonWrapper(dir, {
      title: 'Traf Title',
      author: 'Traf Author',
      date: '2026-09-28',
      excerpt: 'Traf excerpt',
      image: 'https://example.com/traf.jpg',
      text: '第一段：特拉菲拉图拉抽出的正文，用于验证持久工作进程确实被复用。\n第二段：继续补充足够长的内容，确保守卫放行。',
    })
    try {
      process.env.STREAM_ARTICLE_EXTRACTOR = 'trafilatura'
      process.env.STREAM_TRAFILATURA_PYTHON = fake
      mockPage(`<!DOCTYPE html><html><head><title>Base Title</title></head><body>${BODY}</body></html>`)
      const cache = new ArticleCache()
      const a1 = await cache.extract('https://example.com/traf-ok-1')
      const a2 = await cache.extract('https://example.com/traf-ok-2')
      expect(a1?.title).toBe('Traf Title')
      expect(a1?.author).toBe('Traf Author')
      expect(a1?.published).toBe('2026-09-28')
      expect(a1?.html).toContain('特拉菲拉图拉抽出的正文')
      expect(a1?.domain).toBe('example.com')
      expect(a2?.title).toBe('Traf Title')

      const stats = getTrafilaturaWorkerStats()
      expect(stats?.spawns).toBe(1)
      expect(stats?.requests).toBe(2)
      expect(stats?.succeeded).toBe(2)
    } finally {
      await disposeTrafilaturaWorker()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('hybrid mode skips trafilatura on clean pages and invokes it on hard/short pages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stream-traf-hybrid-'))
    const fake = makeFakePythonWrapper(dir, {
      title: 'Hybrid Recovered Title',
      text: 'Recovered full article body from persistent trafilatura worker when Readability returned only a short stub.',
    })
    try {
      process.env.STREAM_ARTICLE_EXTRACTOR = 'hybrid'
      process.env.STREAM_TRAFILATURA_PYTHON = fake
      const cache = new ArticleCache()

      // Clean substantial page -> stays pure Node, zero Python spawn
      mockPage(`<!DOCTYPE html><html><head><title>Clean Node Page</title></head><body>${LONG_BODY}</body></html>`)
      const clean = await cache.extract('https://example.com/hybrid-clean')
      expect(clean?.title).toBe('Clean Node Page')
      expect(getTrafilaturaWorkerStats()).toBeNull()

      // Short / shell page -> falls back to persistent trafilatura worker
      mockPage('<!DOCTYPE html><html><head><title>Stub</title></head><body><div>Short stub only.</div></body></html>')
      const hard = await cache.extract('https://example.com/hybrid-hard')
      expect(hard?.title).toBe('Hybrid Recovered Title')
      expect(hard?.html).toContain('Recovered full article body')
      expect(getTrafilaturaWorkerStats()?.spawns).toBe(1)
    } finally {
      await disposeTrafilaturaWorker()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

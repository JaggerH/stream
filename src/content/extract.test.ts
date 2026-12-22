import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArticleCache, extractArticleFromHtml, selectedArticleExtractor } from './extract.ts'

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

describe('extractor engine selection (opt-in trafilatura)', () => {
  const BODY = '<article><p>Real body paragraph one with enough words to be scored as content here.</p>'
    + '<p>Second paragraph also with a fair number of words to keep the scorer happy.</p></article>'

  afterEach(() => {
    delete process.env.STREAM_ARTICLE_EXTRACTOR
    delete process.env.STREAM_TRAFILATURA_PYTHON
  })

  it('defaults to pure-Node readability; only explicit trafilatura opts in', () => {
    expect(selectedArticleExtractor({})).toBe('readability')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'readability' })).toBe('readability')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'nonsense' })).toBe('readability')
    expect(selectedArticleExtractor({ STREAM_ARTICLE_EXTRACTOR: 'trafilatura' })).toBe('trafilatura')
  })

  it('falls back to readability when python/trafilatura is absent', async () => {
    process.env.STREAM_ARTICLE_EXTRACTOR = 'trafilatura'
    process.env.STREAM_TRAFILATURA_PYTHON = '/nonexistent/python-for-m1a-test'
    mockPage(`<!DOCTYPE html><html><head><title>Fallback Title</title></head><body>${BODY}</body></html>`)
    const a = await new ArticleCache().extract('https://example.com/traf-fallback')
    expect(a?.title).toBe('Fallback Title')
    expect(a?.html).toContain('Real body paragraph')
  })

  it('uses trafilatura output when the hook is present and succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stream-traf-test-'))
    const fake = join(dir, 'fake-python')
    const payload = JSON.stringify({
      title: 'Traf Title',
      author: 'Traf Author',
      date: '2026-09-28',
      excerpt: 'Traf excerpt',
      image: 'https://example.com/traf.jpg',
      text: '第一段：特рафилатура抽出的正文，用于验证可选钩子确实被调用。\n第二段：继续补充足够长的内容，确保守卫放行。',
    })
    writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${payload}'\n`)
    chmodSync(fake, 0o755)
    try {
      process.env.STREAM_ARTICLE_EXTRACTOR = 'trafilatura'
      process.env.STREAM_TRAFILATURA_PYTHON = fake
      mockPage(`<!DOCTYPE html><html><head><title>Base Title</title></head><body>${BODY}</body></html>`)
      const a = await new ArticleCache().extract('https://example.com/traf-ok')
      expect(a?.title).toBe('Traf Title')
      expect(a?.author).toBe('Traf Author')
      expect(a?.published).toBe('2026-09-28')
      expect(a?.html).toContain('特рафилатура抽出的正文')
      expect(a?.domain).toBe('example.com')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

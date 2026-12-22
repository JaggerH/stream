/** Generic article extraction — @mozilla/readability running on linkedom (pure Node, no
 *  browser/Python required). Turns any external link (an HN story, a blog post) into a clean
 *  reader article: main content + metadata, clutter removed.
 *
 *  Comments are NOT extracted here — Readability treats them as clutter. Discussion threads
 *  are harvested per-community (see content/comments/*).
 *
 *  Optional `STREAM_ARTICLE_EXTRACTOR=trafilatura` swaps the body extraction to the Python
 *  trafilatura CLI/API when installed, and transparently falls back to Readability when
 *  Python/trafilatura is absent. The default stays pure Node for speed and zero dependencies. */

import { Readability } from '@mozilla/readability'
import { spawn } from 'node:child_process'
import { parseHTML } from 'linkedom'
import { safeFetchText } from '../adapters/safe-fetch.ts'
import { sanitizeHtml } from './sanitize.ts'
import type { Article } from './types.ts'
import type { ContentCache } from '../content-cache.ts'

const TTL_MS = 24 * 60 * 60 * 1000

type LinkedomDocument = ReturnType<typeof parseHTML>['document']

/**
 * 一个实例的文章抽取缓存（`ctx.stores.articles`，存储域建并接线）。持久层（ContentCache）
 * 没接（单测 / stdio）时退回实例内的内存 Map——过去那张 Map 是模块级的，同进程第二个内核
 * 会读到第一个的缓存；现在每实例各一张。
 *
 * wire 返回一份撤销：撤销序可能交错，只在指针仍指自己时回滚（同 wireArticleCache 时代的
 * 语义）。持久句柄随装配生灭，实例上的指针必须跟着撤，否则第二次装配后仍指着已关的库。
 */
export class ArticleCache {
  private content: ContentCache | null = null
  private mem = new Map<string, { at: number; article: Article | null }>()

  /** Wire the persistent ContentCache (storage domain). The namespace spec lives here, next to
   *  the value it describes: extracted articles are stable facts (30d), dead/unextractable
   *  urls are negative-cached a day so list renders don't re-hit them. */
  wire(cacheLayer: ContentCache): () => void {
    cacheLayer.register('article', { ttlMs: 30 * 24 * 60 * 60 * 1000, negativeTtlMs: TTL_MS })
    const prev = this.content
    this.content = cacheLayer
    return () => {
      if (this.content === cacheLayer) this.content = prev
    }
  }

  /** Extract a reader article from a page url. Cached per url (persistent when wired). */
  async extract(url: string): Promise<Article | null> {
    if (this.content) return this.content.tryGet<Article>('article', url, () => doExtract(url))
    const hit = this.mem.get(url)
    if (hit && Date.now() - hit.at < TTL_MS) return hit.article
    const article = await doExtract(url)
    this.mem.set(url, { at: Date.now(), article })
    return article
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

function metaContent(doc: LinkedomDocument, selectors: string[]): string | undefined {
  for (const selector of selectors) {
    const value = doc.querySelector(selector)?.getAttribute('content')?.trim()
    if (value) return value
  }
  return undefined
}

type JsonLdRecord = Record<string, unknown>

function collectJsonLdRecords(doc: LinkedomDocument): JsonLdRecord[] {
  const out: JsonLdRecord[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    const rec = value as JsonLdRecord
    out.push(rec)
    if ('@graph' in rec) visit(rec['@graph'])
  }
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    const raw = script.textContent?.trim()
    if (!raw) continue
    try {
      visit(JSON.parse(raw))
    } catch {
      /* malformed JSON-LD is common on real pages; ignore and keep other sources */
    }
  }
  return out
}

const ARTICLE_TYPES = new Set([
  'Article', 'NewsArticle', 'BlogPosting', 'ReportageNewsArticle', 'TechArticle',
  'ScholarlyArticle', 'LiveBlogPosting', 'OpinionNewsArticle', 'AnalysisNewsArticle',
])

function isArticleRecord(rec: JsonLdRecord): boolean {
  const type = rec['@type']
  const types = Array.isArray(type) ? type : [type]
  return types.some((t) => typeof t === 'string' && ARTICLE_TYPES.has(t))
}

function jsonLdAuthor(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) {
    const names = value.map(jsonLdAuthor).filter((n): n is string => Boolean(n))
    return names.length ? names.join(', ') : undefined
  }
  if (value && typeof value === 'object') {
    const name = (value as JsonLdRecord).name
    return typeof name === 'string' && name.trim() ? name.trim() : undefined
  }
  return undefined
}

function jsonLdDate(rec: JsonLdRecord): string | undefined {
  for (const key of ['datePublished', 'dateCreated', 'uploadDate']) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function jsonLdImage(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const got = jsonLdImage(item)
      if (got) return got
    }
    return undefined
  }
  if (value && typeof value === 'object') {
    const rec = value as JsonLdRecord
    for (const key of ['url', 'contentUrl', '@id']) {
      const v = rec[key]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  }
  return undefined
}

function resolveMaybeRelative(value: string | undefined, baseUrl: string, pageUrl?: string): string | undefined {
  if (!value) return undefined
  try {
    return new URL(value, pageUrl || undefined).toString()
  } catch {
    if (!/^https?:\/\//i.test(value) && baseUrl) {
      try {
        return new URL(value, `${baseUrl.replace(/\/+$/, '')}/`).toString()
      } catch {
        return value
      }
    }
    return value
  }
}

function extractPublished(doc: LinkedomDocument, jsonLd: JsonLdRecord[]): string | undefined {
  // Defuddle's precedence order: JSON-LD datePublished first, then article:published_time,
  // then <time datetime>. Article-shaped records win over other embedded JSON-LD.
  const articleRecords = jsonLd.filter(isArticleRecord)
  for (const rec of [...articleRecords, ...jsonLd]) {
    const got = jsonLdDate(rec)
    if (got) return got
  }
  const meta = metaContent(doc, [
    'meta[property="article:published_time"]',
    'meta[name="article:published_time"]',
    'meta[property="og:published_time"]',
    'meta[itemprop="datePublished"]',
    'meta[name="date"]',
    'meta[property="dc.date.issued"]',
  ])
  if (meta) return meta
  for (const time of doc.querySelectorAll('time[datetime]')) {
    const got = time.getAttribute('datetime')?.trim()
    if (got) return got
  }
  return undefined
}

function countWords(text: string): number {
  return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0
}

/** Pure sync extraction from fetched HTML using linkedom + @mozilla/readability. Exported so the
 *  offline benchmark and tests exercise exactly the same code path as production. */
export function extractArticleFromHtml(html: string, finalUrl: string): Article | null {
  if (!html.trim()) return null
  let doc: LinkedomDocument
  try {
    doc = parseHTML(html).document
  } catch {
    return null
  }

  const jsonLd = collectJsonLdRecords(doc)
  const articleRecords = jsonLd.filter(isArticleRecord)
  const pickJsonLd = (fn: (rec: JsonLdRecord) => string | undefined): string | undefined => {
    for (const rec of [...articleRecords, ...jsonLd]) {
      const got = fn(rec)
      if (got) return got
    }
    return undefined
  }

  let parsed: ReturnType<Readability['parse']>
  try {
    parsed = new Readability(doc).parse()
  } catch {
    return null
  }
  if (!parsed) return null
  const htmlOut = parsed.content ? sanitizeHtml(parsed.content) : ''
  if (!htmlOut) return null

  const jsonLdTitle = pickJsonLd((rec) => {
    const v = rec.headline ?? rec.name
    return typeof v === 'string' && v.trim() ? v.trim() : undefined
  })
  const title =
    parsed.title?.trim()
    || metaContent(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]', 'meta[name="title"]'])
    || jsonLdTitle
    || doc.querySelector('title')?.textContent?.trim()
    || ''

  const author =
    parsed.byline?.trim()
    || pickJsonLd((rec) => jsonLdAuthor(rec.author))
    || metaContent(doc, ['meta[name="author"]', 'meta[property="article:author"]'])
    || ''

  const published = extractPublished(doc, jsonLd) || ''
  const description =
    metaContent(doc, [
      'meta[property="og:description"]',
      'meta[name="description"]',
      'meta[name="twitter:description"]',
    ])
    || parsed.excerpt?.trim()
    || pickJsonLd((rec) => (typeof rec.description === 'string' ? rec.description.trim() : undefined))
    || ''
  const leadImage =
    resolveMaybeRelative(metaContent(doc, [
      'meta[property="og:image"]',
      'meta[name="og:image"]',
      'meta[name="twitter:image"]',
      'meta[property="twitter:image"]',
    ])
      || pickJsonLd((rec) => jsonLdImage(rec.image)), finalUrl, pageUrlFor(finalUrl))
    || ''

  const domain = hostnameOf(finalUrl)

  return {
    sourceUrl: finalUrl,
    title,
    author,
    published,
    html: htmlOut,
    excerpt: description,
    leadImage,
    wordCount: countWords(parsed.textContent ?? htmlOut),
    domain,
  }
}

function pageUrlFor(finalUrl: string): string | undefined {
  try {
    return new URL(finalUrl).toString()
  } catch {
    return undefined
  }
}

export type ArticleExtractorEngine = 'readability' | 'trafilatura'

/** Which extraction backend is selected. Default = pure-Node Readability. Opt-in trafilatura
 *  via `STREAM_ARTICLE_EXTRACTOR=trafilatura`; unknown values fall back to the default. */
export function selectedArticleExtractor(env: NodeJS.ProcessEnv = process.env): ArticleExtractorEngine {
  return (env.STREAM_ARTICLE_EXTRACTOR ?? '').trim().toLowerCase() === 'trafilatura'
    ? 'trafilatura'
    : 'readability'
}

interface TrafilaturaResult {
  text: string
  title?: string
  author?: string
  date?: string
  excerpt?: string
  image?: string
}

const TRAFILATURA_SCRIPT = `
import sys, json
try:
    import trafilatura
except Exception:
    raise SystemExit(3)
html = sys.stdin.read()
url = sys.argv[1] if len(sys.argv) > 1 else None
try:
    raw = trafilatura.extract(html, url=url, include_comments=False, output_format='json', with_metadata=True)
except Exception:
    raise SystemExit(4)
if not raw:
    raise SystemExit(5)
sys.stdout.write(raw)
`.trim()

/** Optional trafilatura hook. Spawns Python with the trafilatura module, feeding the already
 *  fetched HTML on stdin. Any failure (missing python, missing module, timeout, bad JSON) returns
 *  null so callers fall back to Readability transparently. */
export async function extractWithTrafilatura(html: string, finalUrl: string): Promise<TrafilaturaResult | null> {
  const python = process.env.STREAM_TRAFILATURA_PYTHON?.trim() || 'python3'
  return await new Promise<TrafilaturaResult | null>((resolve) => {
    let settled = false
    let child: ReturnType<typeof spawn>
    const finish = (value: TrafilaturaResult | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL') } catch { /* already gone */ }
      finish(null)
    }, 15_000)
    try {
      child = spawn(python, ['-c', TRAFILATURA_SCRIPT, finalUrl], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      finish(null)
      return
    }
    let stdout = ''
    child.on('error', () => finish(null))
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk)
      if (stdout.length > 5_000_000) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        finish(null)
      }
    })
    child.stderr?.resume()
    child.stdin?.on('error', () => { /* child exited before reading stdin */ })
    child.on('close', (code) => {
      if (code !== 0) return finish(null)
      try {
        const parsed = JSON.parse(stdout) as Record<string, unknown>
        const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
        if (!text) return finish(null)
        const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
        finish({
          text,
          title: str(parsed.title),
          author: str(parsed.author),
          date: str(parsed.date),
          excerpt: str(parsed.excerpt),
          image: str(parsed.image),
        })
      } catch {
        finish(null)
      }
    })
    try {
      child.stdin?.end(html)
    } catch {
      finish(null)
    }
  })
}

function plainTextToHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${esc(line)}</p>`)
    .join('\n')
}

async function doExtract(url: string): Promise<Article | null> {
  const page = await safeFetchText(url)
  if (!page) return null

  const base = (() => {
    try {
      return extractArticleFromHtml(page.html, page.finalUrl)
    } catch {
      return null
    }
  })()

  if (selectedArticleExtractor() === 'trafilatura') {
    try {
      const traf = await extractWithTrafilatura(page.html, page.finalUrl)
      if (traf) {
        const html = sanitizeHtml(plainTextToHtml(traf.text))
        if (html) {
          return {
            sourceUrl: page.finalUrl,
            title: traf.title || base?.title || '',
            author: traf.author || base?.author || '',
            published: traf.date || base?.published || '',
            html,
            excerpt: traf.excerpt || base?.excerpt || '',
            leadImage: traf.image || base?.leadImage || '',
            wordCount: countWords(traf.text),
            domain: hostnameOf(page.finalUrl) || base?.domain || '',
          }
        }
      }
    } catch {
      /* fall through to Readability */
    }
  }

  return base
}

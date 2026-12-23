/**
 * Self-contained Tier-0 URL-reader plugin for single posts, threads, and X Articles
 * via the read-only FxEmbed / FxTwitter v2 JSON API.
 *
 * Intentionally matches ONLY verified reliable single-post / status URLs
 * (`x.com`, `twitter.com`, `fxtwitter.com`, `fixupx.com` → `/<user>/status/<id>`).
 * Does NOT register broken profile timelines or 503 search endpoints.
 *
 * Zero bare global `fetch` calls and zero `process.env` reads: outbound HTTP always
 * flows through `opts.fetchImpl ?? ctx.fetch` so Stream's device routing and test mocks work.
 */
import type {
  UrlReaderMetrics,
  UrlReaderPlugin,
  UrlReaderPluginContext,
  UrlReaderResult,
} from '../../src/content/url-plugin.ts'

export const FXTWITTER_DEFAULT_BASE_URL = 'https://api.fxtwitter.com'
export const FXTWITTER_DEFAULT_USER_AGENT =
  'StreamMiddleware/1.0 (+https://github.com/JaggerH/stream)'
export const FXTWITTER_CANARY_URL = 'https://x.com/pmarca/status/2114751107293749731'
export const FXTWITTER_DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24h

const STATUS_URL_RE =
  /^https?:\/\/(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com|fxtwitter\.com|fixupx\.com)\/([A-Za-z0-9_]+)\/status(?:es)?\/(\d+)(?:\/(?:photo|video|analytics|quotes|retweets|likes)(?:\/\d+)?)?(?:\/)?(?:\?[^#]*)?(?:#.*)?$/i

export const FXTWITTER_URL_PATTERNS: readonly RegExp[] = [STATUS_URL_RE]

export interface FxTwitterPluginOptions {
  /** Override API base URL (e.g. for tests or a self-hosted FxEmbed instance). */
  baseUrl?: string
  /** Injectable fetch implementation (falls back to `ctx.fetch`). */
  fetchImpl?: typeof fetch
  /** Custom User-Agent header (never empty; defaults to StreamMiddleware/1.0). */
  userAgent?: string
  /** Optional canary URL override for health probes. */
  canaryUrl?: string
  /** Optional cache TTL in ms (default 24h). */
  cacheTtlMs?: number
  /** Optional per-request timeout in ms. */
  timeoutMs?: number
}

export interface ParsedStatusUrl {
  username: string
  statusId: string
}

export function parseFxTwitterStatusUrl(url: string): ParsedStatusUrl | null {
  const trimmed = url.trim()
  const match = STATUS_URL_RE.exec(trimmed)
  if (!match) return null
  const username = match[1]
  const statusId = match[2]
  if (!username || !statusId) return null
  return { username, statusId }
}

// ── FxTwitter v2 API response types ───────────────────────────────────────────

interface FxAuthor {
  id?: string
  name?: string
  screen_name?: string
  url?: string
}

interface FxPhoto {
  url?: string
  altText?: string
  alt_text?: string
}

interface FxVideo {
  url?: string
  thumbnail_url?: string
  duration?: number
  altText?: string
  alt_text?: string
}

interface FxExternalMedia {
  url?: string
  title?: string
}

interface FxMedia {
  all?: Array<{ type?: string; url?: string; altText?: string; alt_text?: string; thumbnail_url?: string }>
  photos?: FxPhoto[]
  videos?: FxVideo[]
  external?: FxExternalMedia
}

interface FxCommunityNote {
  text?: string
  entities?: unknown[]
}

export interface DraftJsInlineStyleRange {
  offset: number
  length: number
  style: string
}

export interface DraftJsEntityRange {
  offset: number
  length: number
  key: number | string
}

export interface DraftJsBlock {
  key?: string
  text: string
  type: string
  depth?: number
  inlineStyleRanges?: DraftJsInlineStyleRange[]
  entityRanges?: DraftJsEntityRange[]
}

export interface DraftJsEntityEntry {
  type?: string
  mutability?: string
  data?: {
    url?: string
    href?: string
    markdown?: string
    text?: string
    mediaItems?: Array<{ mediaId?: string; localMediaId?: string }>
    [key: string]: unknown
  }
}

export type DraftJsEntityMap =
  | Record<string, DraftJsEntityEntry>
  | Array<{ key: string | number; value: DraftJsEntityEntry }>

export interface FxArticle {
  id?: string
  title?: string
  preview_text?: string
  created_at?: string
  modified_at?: string
  cover_media?: {
    media_info?: {
      original_img_url?: string
    }
    url?: string
  }
  content?: {
    blocks?: DraftJsBlock[]
    entityMap?: DraftJsEntityMap
  }
  media_entities?: Array<{
    media_id?: string
    media_info?: {
      original_img_url?: string
      alt_text?: string
    }
  }>
}

interface FxTweet {
  id?: string
  url?: string
  text?: string
  raw_text?: { text?: string }
  created_at?: string
  created_timestamp?: number
  author?: FxAuthor
  views?: number
  likes?: number
  retweets?: number
  reposts?: number
  replies?: number
  bookmarks?: number
  quotes?: number
  quote?: FxTweet | null
  media?: FxMedia | null
  community_note?: FxCommunityNote | string | null
  article?: FxArticle | null
}

interface FxApiResponse {
  code?: number
  message?: string
  /** FxTwitter v2 `/2/status/<id>` primary payload field. */
  status?: FxTweet
  /** FxTwitter v1 `/status/<id>` compatibility payload field. */
  tweet?: FxTweet
  author?: FxAuthor
  thread?: FxTweet[] | { statuses?: FxTweet[] }
  replies?: FxTweet[]
  conversation?: FxTweet[]
}

// ── Draft.js Article → Markdown renderer ─────────────────────────────────────

function normalizeEntityMap(entityMap?: DraftJsEntityMap): Map<string, DraftJsEntityEntry> {
  const out = new Map<string, DraftJsEntityEntry>()
  if (!entityMap) return out
  if (Array.isArray(entityMap)) {
    for (const item of entityMap) {
      if (item && item.key !== undefined && item.value) {
        out.set(String(item.key), item.value)
      }
    }
    return out
  }
  for (const [k, v] of Object.entries(entityMap)) {
    if (v) out.set(String(k), v)
  }
  return out
}

function applyInlineFormatting(
  text: string,
  entityRanges: DraftJsEntityRange[] | undefined,
  inlineStyleRanges: DraftJsInlineStyleRange[] | undefined,
  entities: Map<string, DraftJsEntityEntry>,
): string {
  if (!text) return ''

  interface Span {
    start: number
    end: number
    priority: number
    render: (inner: string) => string
  }

  const spans: Span[] = []

  for (const range of entityRanges ?? []) {
    if (!Number.isFinite(range.offset) || !Number.isFinite(range.length) || range.length <= 0) continue
    const entity = entities.get(String(range.key))
    const url = entity?.data?.url ?? entity?.data?.href
    if (entity?.type?.toUpperCase() === 'LINK' && typeof url === 'string' && url.trim()) {
      const start = Math.max(0, Math.min(text.length, range.offset))
      const end = Math.max(start, Math.min(text.length, range.offset + range.length))
      if (end > start) {
        const href = url.trim()
        spans.push({
          start,
          end,
          priority: 1,
          render: (inner) => {
            const label = inner.trim()
            if (!label || label === href) return href
            return `[${inner}](${href})`
          },
        })
      }
    }
  }

  for (const styleRange of inlineStyleRanges ?? []) {
    if (!Number.isFinite(styleRange.offset) || !Number.isFinite(styleRange.length) || styleRange.length <= 0) {
      continue
    }
    const start = Math.max(0, Math.min(text.length, styleRange.offset))
    const end = Math.max(start, Math.min(text.length, styleRange.offset + styleRange.length))
    if (end <= start) continue
    const style = styleRange.style.toUpperCase()
    if (style === 'BOLD') {
      spans.push({ start, end, priority: 2, render: (inner) => `**${inner}**` })
    } else if (style === 'ITALIC') {
      spans.push({ start, end, priority: 2, render: (inner) => `*${inner}*` })
    } else if (style === 'CODE') {
      spans.push({ start, end, priority: 2, render: (inner) => `\`${inner}\`` })
    }
  }

  if (spans.length === 0) return text

  // Select non-overlapping spans cleanly (links take precedence over styles on collision).
  spans.sort((a, b) => a.start - b.start || a.priority - b.priority || b.end - a.end)
  const chosen: Span[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start < cursor) continue
    chosen.push(span)
    cursor = span.end
  }

  let out = ''
  let pos = 0
  for (const span of chosen) {
    if (span.start > pos) out += text.slice(pos, span.start)
    out += span.render(text.slice(span.start, span.end))
    pos = span.end
  }
  if (pos < text.length) out += text.slice(pos)
  return out
}

/**
 * Convert an X Article Draft.js document (`article.content.blocks` + `entityMap`)
 * into clean Markdown preserving headings, lists, blockquotes, code blocks, paragraphs,
 * and inline links.
 */
export function renderDraftJsArticleToMarkdown(article: FxArticle): string {
  const parts: string[] = []
  const title = article.title?.trim()
  if (title) parts.push(`# ${title}`)

  const coverUrl = article.cover_media?.media_info?.original_img_url ?? article.cover_media?.url
  if (coverUrl) parts.push(`![Cover](${coverUrl})`)

  const mediaById = new Map<string, { url: string; alt: string }>()
  for (const m of article.media_entities ?? []) {
    const url = m.media_info?.original_img_url
    if (m.media_id && url) {
      mediaById.set(String(m.media_id), { url, alt: m.media_info?.alt_text?.trim() ?? '' })
    }
  }

  const blocks = article.content?.blocks
  if (!Array.isArray(blocks) || blocks.length === 0) {
    const preview = article.preview_text?.trim()
    if (preview) parts.push(preview)
    return parts.join('\n\n').trim()
  }

  const entities = normalizeEntityMap(article.content?.entityMap)
  const orderedCounters = new Map<number, number>()
  let inCodeBlock = false
  let codeLines: string[] = []

  const flushCodeBlock = (): void => {
    if (!inCodeBlock) return
    parts.push(`\`\`\`\n${codeLines.join('\n')}\n\`\`\``)
    codeLines = []
    inCodeBlock = false
  }

  let prevWasList = false
  const listLines: string[] = []
  const flushList = (): void => {
    if (listLines.length === 0) return
    parts.push(listLines.join('\n'))
    listLines.length = 0
    prevWasList = false
  }

  for (const block of blocks) {
    if (!block || typeof block.text !== 'string') continue
    const type = block.type || 'unstyled'
    const depth = Math.max(0, block.depth ?? 0)

    if (type === 'code-block') {
      flushList()
      orderedCounters.clear()
      inCodeBlock = true
      codeLines.push(block.text)
      continue
    }
    flushCodeBlock()

    if (type === 'unordered-list-item' || type === 'ordered-list-item') {
      const formatted = applyInlineFormatting(
        block.text,
        block.entityRanges,
        block.inlineStyleRanges,
        entities,
      ).trim()
      if (!formatted) continue
      const indent = '  '.repeat(depth)
      if (type === 'unordered-list-item') {
        orderedCounters.delete(depth)
        listLines.push(`${indent}- ${formatted}`)
      } else {
        const nextNum = (orderedCounters.get(depth) ?? 0) + 1
        orderedCounters.set(depth, nextNum)
        listLines.push(`${indent}${nextNum}. ${formatted}`)
      }
      prevWasList = true
      continue
    }

    if (prevWasList) {
      flushList()
      orderedCounters.clear()
    }

    if (type === 'atomic') {
      for (const range of block.entityRanges ?? []) {
        const entity = entities.get(String(range.key))
        if (!entity) continue
        const etype = (entity.type ?? '').toUpperCase()
        if (etype === 'DIVIDER') {
          parts.push('---')
        } else if (etype === 'MARKDOWN' && typeof entity.data?.markdown === 'string') {
          parts.push(entity.data.markdown.trim())
        } else if (etype === 'MEDIA' && Array.isArray(entity.data?.mediaItems)) {
          for (const item of entity.data.mediaItems) {
            const id = item.mediaId ?? item.localMediaId
            const resolved = id ? mediaById.get(String(id)) : undefined
            if (resolved) parts.push(`![${resolved.alt}](${resolved.url})`)
          }
        } else if (typeof entity.data?.url === 'string' && entity.data.url.trim()) {
          parts.push(entity.data.url.trim())
        }
      }
      continue
    }

    const formatted = applyInlineFormatting(
      block.text,
      block.entityRanges,
      block.inlineStyleRanges,
      entities,
    ).trim()
    if (!formatted) continue

    switch (type) {
      case 'header-one':
        parts.push(`# ${formatted}`)
        break
      case 'header-two':
        parts.push(`## ${formatted}`)
        break
      case 'header-three':
        parts.push(`### ${formatted}`)
        break
      case 'header-four':
        parts.push(`#### ${formatted}`)
        break
      case 'header-five':
        parts.push(`##### ${formatted}`)
        break
      case 'header-six':
        parts.push(`###### ${formatted}`)
        break
      case 'blockquote':
        parts.push(
          formatted
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        )
        break
      default:
        parts.push(formatted)
        break
    }
  }

  flushCodeBlock()
  flushList()

  return parts.join('\n\n').trim()
}

// ── Tweet / Thread → Markdown + normalized metadata ──────────────────────────

function formatAuthor(author?: FxAuthor): string | undefined {
  if (!author) return undefined
  const name = author.name?.trim()
  const handle = author.screen_name?.trim()
  if (name && handle) return `${name} (@${handle})`
  if (handle) return `@${handle}`
  return name || undefined
}

function normalizePublishedAt(tweet: FxTweet): string | undefined {
  if (typeof tweet.created_timestamp === 'number' && Number.isFinite(tweet.created_timestamp)) {
    return new Date(tweet.created_timestamp * 1000).toISOString()
  }
  if (typeof tweet.created_at === 'string' && tweet.created_at.trim()) {
    const parsed = Date.parse(tweet.created_at)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return undefined
}

function extractMetrics(tweet: FxTweet): UrlReaderMetrics | undefined {
  const metrics: UrlReaderMetrics = {}
  if (typeof tweet.views === 'number') metrics.views = tweet.views
  if (typeof tweet.likes === 'number') metrics.likes = tweet.likes
  const reposts = typeof tweet.reposts === 'number' ? tweet.reposts : tweet.retweets
  if (typeof reposts === 'number') metrics.reposts = reposts
  if (typeof tweet.replies === 'number') metrics.replies = tweet.replies
  if (typeof tweet.bookmarks === 'number') metrics.bookmarks = tweet.bookmarks
  if (typeof tweet.quotes === 'number') metrics.quotes = tweet.quotes
  return Object.keys(metrics).length > 0 ? metrics : undefined
}

function extractCommunityNote(tweet: FxTweet): string | undefined {
  if (!tweet.community_note) return undefined
  if (typeof tweet.community_note === 'string') {
    const t = tweet.community_note.trim()
    return t || undefined
  }
  const t = tweet.community_note.text?.trim()
  return t || undefined
}

function renderMediaLines(media?: FxMedia | null): string[] {
  if (!media) return []
  const lines: string[] = []
  const seen = new Set<string>()

  const pushPhoto = (url?: string, altRaw?: string) => {
    if (!url || seen.has(url)) return
    seen.add(url)
    const alt = (altRaw ?? '').replace(/[\r\n[\]]+/g, ' ').trim()
    lines.push(`![${alt || 'Image'}](${url})`)
  }
  const pushVideo = (url?: string, altRaw?: string) => {
    if (!url || seen.has(url)) return
    seen.add(url)
    const alt = (altRaw ?? '').replace(/[\r\n[\]]+/g, ' ').trim()
    lines.push(`[${alt ? `Video: ${alt}` : 'Video'}](${url})`)
  }

  for (const photo of media.photos ?? []) {
    pushPhoto(photo.url, photo.altText ?? photo.alt_text)
  }
  for (const video of media.videos ?? []) {
    pushVideo(video.url ?? video.thumbnail_url, video.altText ?? video.alt_text)
  }
  for (const item of media.all ?? []) {
    if (item.type === 'photo') pushPhoto(item.url, item.altText ?? item.alt_text)
    else if (item.type === 'video' || item.type === 'gif') {
      pushVideo(item.url ?? item.thumbnail_url, item.altText ?? item.alt_text)
    }
  }
  if (media.external?.url && !seen.has(media.external.url)) {
    seen.add(media.external.url)
    const label = media.external.title?.trim() || 'External Media'
    lines.push(`[${label}](${media.external.url})`)
  }
  return lines
}

function renderSingleTweetBody(tweet: FxTweet): {
  markdown: string
  hasArticle: boolean
  articleTitle?: string
  communityNote?: string
} {
  const sections: string[] = []
  const hasArticle = Boolean(
    tweet.article &&
      (tweet.article.title ||
        (tweet.article.content?.blocks && tweet.article.content.blocks.length > 0) ||
        tweet.article.preview_text),
  )

  const authorLabel = formatAuthor(tweet.author)
  const publishedAt = normalizePublishedAt(tweet)
  const headerParts: string[] = []
  if (authorLabel) headerParts.push(`**${authorLabel}**`)
  if (publishedAt) headerParts.push(publishedAt.slice(0, 10))
  if (headerParts.length > 0) {
    sections.push(headerParts.join(' · '))
  }

  let articleTitle: string | undefined
  if (hasArticle && tweet.article) {
    articleTitle = tweet.article.title?.trim() || undefined
    const articleMd = renderDraftJsArticleToMarkdown(tweet.article)
    if (articleMd) sections.push(articleMd)
  }

  const tweetText = (tweet.text ?? tweet.raw_text?.text ?? '').trim()
  if (tweetText && (!hasArticle || !sections.some((s) => s.includes(tweetText)))) {
    sections.push(tweetText)
  }

  const mediaLines = renderMediaLines(tweet.media)
  if (mediaLines.length > 0) {
    sections.push(mediaLines.join('\n'))
  }

  if (tweet.quote) {
    const qAuthor = formatAuthor(tweet.quote.author) ?? 'Quoted Post'
    const qText = (tweet.quote.text ?? tweet.quote.raw_text?.text ?? '').trim()
    const qUrl = tweet.quote.url?.trim()
    const qLines: string[] = [`> **Quoted ${qAuthor}**${qUrl ? ` (${qUrl})` : ''}`]
    if (qText) {
      for (const line of qText.split('\n')) qLines.push(`> ${line}`)
    }
    const qMedia = renderMediaLines(tweet.quote.media)
    for (const m of qMedia) qLines.push(`> ${m}`)
    sections.push(qLines.join('\n'))
  }

  const communityNote = extractCommunityNote(tweet)
  if (communityNote) {
    const cnLines = [
      '> **Community Note**',
      ...communityNote.split('\n').map((line) => `> ${line}`),
    ]
    sections.push(cnLines.join('\n'))
  }

  return {
    markdown: sections.join('\n\n').trim(),
    hasArticle,
    ...(articleTitle ? { articleTitle } : {}),
    ...(communityNote ? { communityNote } : {}),
  }
}

function buildTitle(tweet: FxTweet, articleTitle?: string): string | undefined {
  if (articleTitle) return articleTitle
  const author = formatAuthor(tweet.author)
  const rawText = (tweet.text ?? tweet.raw_text?.text ?? '').replace(/\s+/g, ' ').trim()
  if (author && rawText) {
    const snippet = rawText.length > 80 ? `${rawText.slice(0, 77)}…` : rawText
    return `${author}: ${snippet}`
  }
  if (author) return `Post by ${author}`
  if (rawText) return rawText.slice(0, 80)
  return undefined
}

function buildCanonicalUrl(tweet: FxTweet, parsed: ParsedStatusUrl): string {
  const fromTweet = tweet.url?.trim()
  if (fromTweet) return fromTweet
  const handle = tweet.author?.screen_name?.trim() || parsed.username
  return `https://x.com/${handle}/status/${tweet.id ?? parsed.statusId}`
}

// ── Plugin factory ───────────────────────────────────────────────────────────

export function createFxTwitterPlugin(opts: FxTwitterPluginOptions = {}): UrlReaderPlugin {
  const baseUrl = (opts.baseUrl ?? FXTWITTER_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  const userAgent =
    opts.userAgent && opts.userAgent.trim() ? opts.userAgent.trim() : FXTWITTER_DEFAULT_USER_AGENT
  const canaryUrl = opts.canaryUrl ?? FXTWITTER_CANARY_URL
  const cacheTtlMs = opts.cacheTtlMs ?? FXTWITTER_DEFAULT_CACHE_TTL_MS

  return {
    id: 'fxtwitter',
    name: 'FxTwitter (Tier-0 Read-Only API)',
    tier: 0,
    urlPatterns: FXTWITTER_URL_PATTERNS,
    matches: (url: string) => parseFxTwitterStatusUrl(url) !== null,
    canaryUrl,
    cacheTtlMs,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    trackHealth: true,
    read: async (url: string, ctx: UrlReaderPluginContext): Promise<UrlReaderResult | null> => {
      const parsed = parseFxTwitterStatusUrl(url)
      if (!parsed) return null

      const fetchFn = opts.fetchImpl ?? ctx.fetch
      if (typeof fetchFn !== 'function') {
        throw new Error('fxtwitter plugin requires a fetch implementation via ctx.fetch or opts.fetchImpl')
      }

      const includeReplies = ctx.options?.includeReplies === true
      const includeThread = ctx.options?.includeThread === true
      const endpoint = includeReplies
        ? `${baseUrl}/2/conversation/${parsed.statusId}`
        : includeThread
          ? `${baseUrl}/2/thread/${parsed.statusId}`
          : `${baseUrl}/2/status/${parsed.statusId}`

      const response = await fetchFn(endpoint, {
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/json',
        },
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })

      if (!response.ok || response.status !== 200) {
        throw new Error(`fxtwitter HTTP ${response.status} from ${endpoint}`)
      }

      let json: FxApiResponse
      try {
        json = (await response.json()) as FxApiResponse
      } catch (err) {
        throw new Error(
          `fxtwitter invalid JSON response: ${err instanceof Error ? err.message : String(err)}`,
        )
      }

      if (!json || typeof json !== 'object' || json.code !== 200) {
        throw new Error(
          `fxtwitter API error code=${String(json?.code ?? 'missing')} message=${String(json?.message ?? 'unknown')}`,
        )
      }

      const threadTweets = Array.isArray(json.thread)
        ? json.thread
        : Array.isArray(json.thread?.statuses)
          ? json.thread.statuses
          : undefined
      const rawMain = json.status ?? json.tweet ?? threadTweets?.[0]
      if (!rawMain) {
        throw new Error('fxtwitter response missing status/tweet payload')
      }
      const mainTweet: FxTweet =
        !rawMain.author && json.author ? { ...rawMain, author: json.author } : rawMain

      const primary = renderSingleTweetBody(mainTweet)
      const sections: string[] = []
      if (primary.markdown) sections.push(primary.markdown)

      // Append continuation tweets when thread mode returns multiple tweets.
      if (includeThread && threadTweets && threadTweets.length > 1) {
        const rest = threadTweets.filter((t) => t.id !== mainTweet.id)
        if (rest.length > 0) {
          const renderedThread = rest
            .map((t, idx) => {
              const body = renderSingleTweetBody(t).markdown
              return body ? `### Thread ${idx + 2}\n\n${body}` : ''
            })
            .filter(Boolean)
          if (renderedThread.length > 0) sections.push(renderedThread.join('\n\n---\n\n'))
        }
      }

      // Append replies when conversation mode returns replies.
      const replyTweets = Array.isArray(json.replies)
        ? json.replies
        : Array.isArray(json.conversation)
          ? json.conversation.filter((t) => t.id !== mainTweet.id)
          : undefined
      if (includeReplies && replyTweets && replyTweets.length > 0) {
        const renderedReplies = replyTweets
          .map((r) => renderSingleTweetBody(r).markdown)
          .filter(Boolean)
        if (renderedReplies.length > 0) {
          sections.push(`## Replies\n\n${renderedReplies.join('\n\n---\n\n')}`)
        }
      }

      const finalText = sections.join('\n\n').trim()
      // Require actual content beyond an author-only header line.
      const hasBodyContent = Boolean(
        primary.hasArticle ||
          (mainTweet.text ?? mainTweet.raw_text?.text ?? '').trim() ||
          mainTweet.quote ||
          renderMediaLines(mainTweet.media).length > 0 ||
          primary.communityNote,
      )
      if (!finalText || !hasBodyContent) {
        throw new Error('fxtwitter response contained empty tweet content')
      }

      const author = formatAuthor(mainTweet.author)
      const publishedAt = normalizePublishedAt(mainTweet)
      const canonicalUrl = buildCanonicalUrl(mainTweet, parsed)
      const metrics = extractMetrics(mainTweet)
      const title = buildTitle(mainTweet, primary.articleTitle)

      return {
        text: finalText,
        ...(title ? { title } : {}),
        ...(author ? { author } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        canonicalUrl,
        ...(metrics ? { metrics } : {}),
        ...(primary.communityNote ? { communityNote: primary.communityNote } : {}),
        hasArticle: primary.hasArticle,
      }
    },
  }
}

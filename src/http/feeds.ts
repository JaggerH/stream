/**
 * Stream M4-B — Read-only outbound feeds (JSON Feed 1.1 & RSS 2.0 XML)
 * over any registered L3 custom JSON Schema (`knowledge.schemas`).
 */
import type { Context, Hono } from 'hono'
import type { KnowledgeMiddlewareStore, KnowledgeSchema, StoredRecord } from '../knowledge/index.ts'
import { normalizeBaseUrl, requestBaseUrl } from './openapi.ts'

export const JSON_FEED_VERSION = 'https://jsonfeed.org/version/1.1'
export const JSON_FEED_CONTENT_TYPE = 'application/feed+json; charset=utf-8'
export const RSS_FEED_CONTENT_TYPE = 'application/rss+xml; charset=utf-8'
export const DEFAULT_FEED_LIMIT = 50
export const MAX_FEED_LIMIT = 500

export interface FeedBuildOptions {
  baseUrl?: string
}

export interface JsonFeedItem {
  id: string
  url?: string
  title: string
  summary?: string
  content_text: string
  date_published: string
  date_modified: string
  authors?: Array<{ name: string }>
  tags?: string[]
  _stream: {
    schemaId: string
    recordKey: string
    version: number
    sourceId: string | null
    signalId: string | null
    dataHash: string
    data: Record<string, unknown>
  }
}

export interface JsonFeedDocument {
  version: typeof JSON_FEED_VERSION
  title: string
  home_page_url: string
  feed_url: string
  description?: string
  items: JsonFeedItem[]
}

/**
 * Strip illegal XML 1.0 control characters and escape XML special characters.
 */
export function escapeXml(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function firstNonEmptyString(data: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = data[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

function extractHttpUrl(data: Record<string, unknown>): string | undefined {
  const candidate = firstNonEmptyString(data, [
    'url',
    'canonicalUrl',
    'canonical_url',
    'link',
    'watch_url',
    'href',
  ])
  if (!candidate) return undefined
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href
  } catch {
    return undefined
  }
  return undefined
}

function extractPublishedIso(record: StoredRecord): string {
  const candidate = firstNonEmptyString(record.data, ['publishedAt', 'published_at', 'date_published', 'createdAt', 'created_at'])
  if (candidate && Number.isFinite(Date.parse(candidate))) {
    return new Date(Date.parse(candidate)).toISOString()
  }
  return record.observedAt
}

function extractTags(data: Record<string, unknown>): string[] | undefined {
  const raw = data.tags
  if (!Array.isArray(raw)) return undefined
  const tags = raw
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim())
    .filter(Boolean)
  return tags.length > 0 ? tags : undefined
}

function extractTitle(schema: KnowledgeSchema, record: StoredRecord): string {
  return (
    firstNonEmptyString(record.data, ['title', 'name', 'watch_title', 'headline', 'subject']) ??
    `${schema.name || schema.schemaId}: ${record.recordKey}`
  )
}

function extractSummary(record: StoredRecord): string | undefined {
  return firstNonEmptyString(record.data, [
    'summary',
    'description',
    'excerpt',
    'bodyText',
    'body_text',
    'triggered_text',
    'content',
  ])
}

function renderContentText(record: StoredRecord, summary?: string): string {
  if (summary) return summary
  return JSON.stringify(record.data, null, 2)
}

function toRfc2822(iso: string): string {
  const ms = Date.parse(iso)
  return new Date(Number.isFinite(ms) ? ms : 0).toUTCString()
}

function sortRecordsNewestFirst(records: readonly StoredRecord[]): StoredRecord[] {
  return [...records].sort((a, b) => {
    const updCmp = b.updatedAt.localeCompare(a.updatedAt)
    if (updCmp !== 0) return updCmp
    const obsCmp = b.observedAt.localeCompare(a.observedAt)
    if (obsCmp !== 0) return obsCmp
    return a.recordKey.localeCompare(b.recordKey)
  })
}

/** Build a valid JSON Feed 1.1 document for a schema's records. */
export function buildJsonFeed(
  schema: KnowledgeSchema,
  records: readonly StoredRecord[],
  opts: FeedBuildOptions = {},
): JsonFeedDocument {
  const baseUrl = normalizeBaseUrl(opts.baseUrl)
  const encodedId = encodeURIComponent(schema.schemaId)
  const homePageUrl = `${baseUrl}/api/v1/schemas/${encodedId}/records`
  const feedUrl = `${baseUrl}/api/v1/feeds/${encodedId}.json`

  const items: JsonFeedItem[] = records.map((record) => {
    const title = extractTitle(schema, record)
    const url = extractHttpUrl(record.data)
    const summary = extractSummary(record)
    const author = firstNonEmptyString(record.data, ['author', 'creator'])
    const tags = extractTags(record.data)
    return {
      id: record.rowId,
      ...(url ? { url } : {}),
      title,
      ...(summary ? { summary } : {}),
      content_text: renderContentText(record, summary),
      date_published: extractPublishedIso(record),
      date_modified: record.updatedAt,
      ...(author ? { authors: [{ name: author }] } : {}),
      ...(tags ? { tags } : {}),
      _stream: {
        schemaId: record.schemaId,
        recordKey: record.recordKey,
        version: record.version,
        sourceId: record.sourceId,
        signalId: record.signalId,
        dataHash: record.dataHash,
        data: record.data,
      },
    }
  })

  return {
    version: JSON_FEED_VERSION,
    title: schema.name || schema.schemaId,
    home_page_url: homePageUrl,
    feed_url: feedUrl,
    ...(schema.description ? { description: schema.description } : {}),
    items,
  }
}

/** Build a valid, XML-escaped RSS 2.0 XML string for a schema's records. */
export function buildRssFeed(
  schema: KnowledgeSchema,
  records: readonly StoredRecord[],
  opts: FeedBuildOptions = {},
): string {
  const baseUrl = normalizeBaseUrl(opts.baseUrl)
  const encodedId = encodeURIComponent(schema.schemaId)
  const channelLink = `${baseUrl}/api/v1/schemas/${encodedId}/records`
  const selfLink = `${baseUrl}/api/v1/feeds/${encodedId}.rss`
  const channelTitle = schema.name || schema.schemaId
  const channelDesc = schema.description || `Stream structured records feed for schema ${schema.schemaId}`
  const latestTimestamp = records[0]?.updatedAt ?? schema.updatedAt

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${escapeXml(channelTitle)}</title>`,
    `    <link>${escapeXml(channelLink)}</link>`,
    `    <description>${escapeXml(channelDesc)}</description>`,
    `    <atom:link href="${escapeXml(selfLink)}" rel="self" type="application/rss+xml"/>`,
    `    <lastBuildDate>${escapeXml(toRfc2822(latestTimestamp))}</lastBuildDate>`,
    '    <generator>Stream</generator>',
  ]

  for (const record of records) {
    const title = extractTitle(schema, record)
    const itemUrl = extractHttpUrl(record.data) ?? `${channelLink}#${encodeURIComponent(record.recordKey)}`
    const summary = extractSummary(record)
    const description = renderContentText(record, summary)
    const pubDate = toRfc2822(extractPublishedIso(record))
    const author = firstNonEmptyString(record.data, ['author', 'creator'])
    const tags = extractTags(record.data) ?? []

    lines.push('    <item>')
    lines.push(`      <title>${escapeXml(title)}</title>`)
    lines.push(`      <link>${escapeXml(itemUrl)}</link>`)
    lines.push(`      <guid isPermaLink="false">${escapeXml(record.rowId)}</guid>`)
    lines.push(`      <pubDate>${escapeXml(pubDate)}</pubDate>`)
    lines.push(`      <description>${escapeXml(description)}</description>`)
    if (author) {
      lines.push(`      <author>${escapeXml(author)}</author>`)
    }
    for (const tag of tags) {
      lines.push(`      <category>${escapeXml(tag)}</category>`)
    }
    lines.push('    </item>')
  }

  lines.push('  </channel>')
  lines.push('</rss>')
  return lines.join('\n') + '\n'
}

function parseFeedQuery(c: Context): { limit: number; since?: string } | { error: string } {
  const query = c.req.query()
  let limit = DEFAULT_FEED_LIMIT
  if (query.limit !== undefined && query.limit.trim() !== '') {
    const parsed = Number(query.limit)
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
      return { error: 'limit must be an integer >= 0' }
    }
    limit = Math.min(parsed, MAX_FEED_LIMIT)
  }

  let since: string | undefined
  if (query.since !== undefined && query.since.trim() !== '') {
    if (!Number.isFinite(Date.parse(query.since))) {
      return { error: 'since must be an ISO timestamp' }
    }
    since = query.since.trim()
  }

  return { limit, ...(since !== undefined ? { since } : {}) }
}

export interface FeedRoutesDeps {
  knowledge: KnowledgeMiddlewareStore
}

/**
 * Mount read-only JSON Feed 1.1 (`GET /api/v1/feeds/:schemaId.json`) and
 * RSS 2.0 (`GET /api/v1/feeds/:schemaId.rss`) routes.
 */
export function mountFeedRoutes(app: Hono, deps: FeedRoutesDeps): void {
  app.get('/api/v1/feeds/:feed', (c) => {
    const rawParam = c.req.param('feed') ?? ''
    let schemaId: string
    let format: 'json' | 'rss'
    if (rawParam.endsWith('.json')) {
      schemaId = rawParam.slice(0, -5)
      format = 'json'
    } else if (rawParam.endsWith('.rss')) {
      schemaId = rawParam.slice(0, -4)
      format = 'rss'
    } else {
      return c.json(
        { ok: false, error: 'Unsupported feed format; expected <schemaId>.json or <schemaId>.rss' },
        404,
      )
    }

    if (!schemaId) {
      return c.json({ ok: false, error: 'Unknown schema: ' }, 404)
    }

    const schema = deps.knowledge.schemas.getSchema(schemaId)
    if (!schema) {
      return c.json({ ok: false, error: `Unknown schema: ${schemaId}` }, 404)
    }

    const parsed = parseFeedQuery(c)
    if ('error' in parsed) {
      return c.json({ ok: false, error: parsed.error }, 400)
    }

    const allMatching = deps.knowledge.schemas.queryRecords(schemaId, {
      ...(parsed.since !== undefined ? { since: parsed.since } : {}),
    })
    const latest = sortRecordsNewestFirst(allMatching).slice(0, parsed.limit)
    const baseUrl = requestBaseUrl(c)

    if (format === 'json') {
      const feed = buildJsonFeed(schema, latest, { baseUrl })
      return c.body(JSON.stringify(feed, null, 2), 200, {
        'Content-Type': JSON_FEED_CONTENT_TYPE,
      })
    }

    const xml = buildRssFeed(schema, latest, { baseUrl })
    return c.body(xml, 200, {
      'Content-Type': RSS_FEED_CONTENT_TYPE,
    })
  })
}

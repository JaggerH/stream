import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KnowledgeMiddlewareStore, type JsonSchema } from '../knowledge/index.ts'
import {
  JSON_FEED_CONTENT_TYPE,
  JSON_FEED_VERSION,
  RSS_FEED_CONTENT_TYPE,
  escapeXml,
  mountFeedRoutes,
} from './feeds.ts'

const BOUNTY_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['project_id', 'title'],
  properties: {
    project_id: { type: 'string', minLength: 1 },
    title: { type: 'string', minLength: 1 },
    summary: { type: 'string' },
    url: { type: 'string' },
    author: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    publishedAt: { type: 'string' },
    bounty: { type: 'number' },
  },
  additionalProperties: true,
}

describe('escapeXml', () => {
  it('escapes XML entities and strips illegal control characters', () => {
    expect(escapeXml('A & B <script> "hi" \'yo\'\u0000\u0008ok')).toBe(
      'A &amp; B &lt;script&gt; &quot;hi&quot; &apos;yo&apos;ok',
    )
  })
})

describe('Outbound feeds (/api/v1/feeds/:schemaId.json & .rss)', () => {
  let db: Database.Database
  let knowledge: KnowledgeMiddlewareStore
  let app: Hono

  beforeEach(() => {
    db = new Database(':memory:')
    knowledge = new KnowledgeMiddlewareStore(db)
    app = new Hono()
    mountFeedRoutes(app, { knowledge })

    knowledge.schemas.registerSchema({
      schemaId: 'bounty-watch',
      name: 'Bounty Watch & Alerts',
      description: 'Live <security> bounty updates',
      primaryKey: 'project_id',
      updatePolicy: 'upsert',
      jsonSchema: BOUNTY_SCHEMA,
    })
  })

  afterEach(() => {
    db.close()
  })

  it('serves valid JSON Feed 1.1 with newest-first ordering, limit, and since filtering', async () => {
    const r1 = knowledge.schemas.writeRecords('bounty-watch', {
      project_id: 'p1',
      title: 'First Program',
      summary: 'Initial reward $500',
      url: 'https://example.com/p1',
      author: 'Alice',
      tags: ['web', 'tier1'],
      publishedAt: '2026-01-01T00:00:00.000Z',
      bounty: 500,
    }, { sourceId: 'src:a', signalId: 'sig:1' })

    const r2 = knowledge.schemas.writeRecords('bounty-watch', {
      project_id: 'p2',
      title: 'Second Program',
      summary: 'Reward $2000',
      url: 'https://example.com/p2',
      publishedAt: '2026-01-02T00:00:00.000Z',
      bounty: 2000,
    }, { sourceId: 'src:b', signalId: 'sig:2' })

    const r3 = knowledge.schemas.writeRecords('bounty-watch', {
      project_id: 'p3',
      title: 'Third Program',
      bounty: 5000,
    })

    const res = await app.request('/api/v1/feeds/bounty-watch.json', {
      headers: { Host: '127.0.0.1:8900' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(JSON_FEED_CONTENT_TYPE)
    const feed = (await res.json()) as {
      version: string
      title: string
      description: string
      home_page_url: string
      feed_url: string
      items: Array<{
        id: string
        title: string
        url?: string
        summary?: string
        content_text: string
        authors?: Array<{ name: string }>
        tags?: string[]
        _stream: { recordKey: string; data: Record<string, unknown> }
      }>
    }

    expect(feed.version).toBe(JSON_FEED_VERSION)
    expect(feed.title).toBe('Bounty Watch & Alerts')
    expect(feed.description).toBe('Live <security> bounty updates')
    expect(feed.home_page_url).toBe('http://127.0.0.1:8900/api/v1/schemas/bounty-watch/records')
    expect(feed.feed_url).toBe('http://127.0.0.1:8900/api/v1/feeds/bounty-watch.json')
    expect(feed.items.map((item) => item._stream.recordKey)).toEqual(['p3', 'p2', 'p1'])
    expect(feed.items[2]).toMatchObject({
      id: r1.rows[0].rowId,
      title: 'First Program',
      url: 'https://example.com/p1',
      summary: 'Initial reward $500',
      authors: [{ name: 'Alice' }],
      tags: ['web', 'tier1'],
    })
    expect(feed.items[0].content_text).toContain('5000')
    expect(feed.items[1].id).toBe(r2.rows[0].rowId)
    expect(feed.items[0].id).toBe(r3.rows[0].rowId)

    // limit=2 returns only the 2 newest items
    const limitedRes = await app.request('/api/v1/feeds/bounty-watch.json?limit=2')
    expect(limitedRes.status).toBe(200)
    const limited = (await limitedRes.json()) as { items: Array<{ _stream: { recordKey: string } }> }
    expect(limited.items.map((i) => i._stream.recordKey)).toEqual(['p3', 'p2'])

    // since filters strictly after updatedAt
    const sinceIso = r1.rows[0].updatedAt
    const sinceRes = await app.request(`/api/v1/feeds/bounty-watch.json?since=${encodeURIComponent(sinceIso)}`)
    expect(sinceRes.status).toBe(200)
    const sinceFeed = (await sinceRes.json()) as { items: Array<{ _stream: { recordKey: string } }> }
    expect(sinceFeed.items.map((i) => i._stream.recordKey)).toEqual(['p3', 'p2'])
  })

  it('serves valid, XML-escaped RSS 2.0 XML with limit and since filtering', async () => {
    const first = knowledge.schemas.writeRecords('bounty-watch', {
      project_id: 'xml-1',
      title: 'XSS <img src=x> & "quotes" \'test\'',
      summary: 'Body with <script>alert(1)</script> & ampersand',
      url: 'https://example.com/vuln?a=1&b=2',
      author: 'Bob <bob@example.com>',
      tags: ['xss&csrf', 'high<prio>'],
      publishedAt: '2026-02-01T12:00:00.000Z',
    })

    knowledge.schemas.writeRecords('bounty-watch', {
      project_id: 'xml-2',
      title: 'Second Entry',
      summary: 'Clean description',
      publishedAt: '2026-02-02T12:00:00.000Z',
    })

    const res = await app.request('/api/v1/feeds/bounty-watch.rss', {
      headers: { Host: '127.0.0.1:8900' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(RSS_FEED_CONTENT_TYPE)
    const xml = await res.text()

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
    expect(xml).toContain('<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">')
    expect(xml).toContain('<title>Bounty Watch &amp; Alerts</title>')
    expect(xml).toContain('<description>Live &lt;security&gt; bounty updates</description>')
    expect(xml).toContain('<atom:link href="http://127.0.0.1:8900/api/v1/feeds/bounty-watch.rss" rel="self" type="application/rss+xml"/>')
    // Special chars properly escaped — no raw <script> or unescaped &
    expect(xml).not.toContain('<script>')
    expect(xml).not.toContain('<img src=x>')
    expect(xml).toContain('XSS &lt;img src=x&gt; &amp; &quot;quotes&quot; &apos;test&apos;')
    expect(xml).toContain('Body with &lt;script&gt;alert(1)&lt;/script&gt; &amp; ampersand')
    expect(xml).toContain('<link>https://example.com/vuln?a=1&amp;b=2</link>')
    expect(xml).toContain('<author>Bob &lt;bob@example.com&gt;</author>')
    expect(xml).toContain('<category>xss&amp;csrf</category>')
    expect(xml).toContain('<category>high&lt;prio&gt;</category>')
    expect(xml).toContain(`<guid isPermaLink="false">${first.rows[0].rowId}</guid>`)

    // since + limit work on RSS too
    const sinceRes = await app.request(
      `/api/v1/feeds/bounty-watch.rss?since=${encodeURIComponent(first.rows[0].updatedAt)}&limit=1`,
    )
    expect(sinceRes.status).toBe(200)
    const sinceXml = await sinceRes.text()
    expect(sinceXml).toContain('<title>Second Entry</title>')
    expect(sinceXml).not.toContain('XSS &lt;img')
  })

  it('returns clean 404 JSON for unknown schemas or unsupported extensions, and 400 for invalid query params', async () => {
    const missingJson = await app.request('/api/v1/feeds/does-not-exist.json')
    expect(missingJson.status).toBe(404)
    expect(await missingJson.json()).toEqual({ ok: false, error: 'Unknown schema: does-not-exist' })

    const missingRss = await app.request('/api/v1/feeds/does-not-exist.rss')
    expect(missingRss.status).toBe(404)
    expect(await missingRss.json()).toEqual({ ok: false, error: 'Unknown schema: does-not-exist' })

    const badExt = await app.request('/api/v1/feeds/bounty-watch.atom')
    expect(badExt.status).toBe(404)
    expect(await badExt.json()).toMatchObject({ ok: false })

    const badLimit = await app.request('/api/v1/feeds/bounty-watch.json?limit=-5')
    expect(badLimit.status).toBe(400)
    expect(await badLimit.json()).toMatchObject({ ok: false })

    const badSince = await app.request('/api/v1/feeds/bounty-watch.rss?since=not-a-date')
    expect(badSince.status).toBe(400)
    expect(await badSince.json()).toMatchObject({ ok: false })
  })
})

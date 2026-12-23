import { describe, expect, it, vi } from 'vitest'
import { UrlReaderLadder } from '../../src/content/url-ladder.ts'
import {
  createFxTwitterPlugin,
  FXTWITTER_CANARY_URL,
  FXTWITTER_DEFAULT_USER_AGENT,
  parseFxTwitterStatusUrl,
  renderDraftJsArticleToMarkdown,
} from './plugin.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('packages/fxtwitter Tier-0 URL-reader plugin', () => {
  it('matches only verified single-post / status URLs and rejects profiles and search URLs', () => {
    expect(parseFxTwitterStatusUrl('https://x.com/voidJan/status/2135702888450052593')).toEqual({
      username: 'voidJan',
      statusId: '2135702888450052593',
    })
    expect(parseFxTwitterStatusUrl('https://twitter.com/pmarca/status/2114751107293749731?s=20')).toEqual({
      username: 'pmarca',
      statusId: '2114751107293749731',
    })
    expect(parseFxTwitterStatusUrl('https://mobile.x.com/user_1/statuses/1234567890')).toEqual({
      username: 'user_1',
      statusId: '1234567890',
    })
    expect(parseFxTwitterStatusUrl('https://fxtwitter.com/alice/status/987654321')).toEqual({
      username: 'alice',
      statusId: '987654321',
    })
    expect(parseFxTwitterStatusUrl('https://fixupx.com/bob/status/11223344')).toEqual({
      username: 'bob',
      statusId: '11223344',
    })

    // Intentionally excluded: broken profile timelines, 503 search, unrelated hosts
    expect(parseFxTwitterStatusUrl('https://x.com/pmarca')).toBeNull()
    expect(parseFxTwitterStatusUrl('https://x.com/search?q=ai')).toBeNull()
    expect(parseFxTwitterStatusUrl('https://x.com/home')).toBeNull()
    expect(parseFxTwitterStatusUrl('https://example.com/user/status/12345')).toBeNull()
  })

  it('extracts standard post, metrics, quote tweet, media descriptions, community note, and sends explicit User-Agent', async () => {
    const seenRequests: Array<{ url: string; headers: Headers }> = []
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      seenRequests.push({ url, headers: new Headers(init?.headers) })
      return jsonResponse({
        code: 200,
        message: 'OK',
        status: {
          id: '2135702888450052593',
          url: 'https://x.com/voidJan/status/2135702888450052593',
          text: 'Shipping a clean anti-rot URL-reader plugin ladder with automatic circuit breakers.',
          created_timestamp: 1770000000,
          author: {
            name: 'Void Jan',
            screen_name: 'voidJan',
          },
          views: 152300,
          likes: 1840,
          reposts: 312,
          replies: 84,
          bookmarks: 950,
          quotes: 41,
          media: {
            photos: [
              {
                url: 'https://pbs.twimg.com/media/diagram.png',
                altText: 'Architecture diagram of four-tier ladder',
              },
            ],
          },
          quote: {
            id: '1999999999',
            url: 'https://x.com/architect/status/1999999999',
            text: 'Never hardcode fragile scrapers into core runtime code.',
            author: { name: 'Systems Architect', screen_name: 'architect' },
          },
          community_note: {
            text: 'Additional context: FxEmbed is open source and supports self-hosting.',
          },
        },
      })
    })

    const plugin = createFxTwitterPlugin({ fetchImpl: mockFetch })
    expect(plugin.id).toBe('fxtwitter')
    expect(plugin.tier).toBe(0)
    expect(plugin.canaryUrl).toBe(FXTWITTER_CANARY_URL)

    const result = await plugin.read('https://x.com/voidJan/status/2135702888450052593', {
      fetch: mockFetch,
    })

    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]!.url).toBe('https://api.fxtwitter.com/2/status/2135702888450052593')
    expect(seenRequests[0]!.headers.get('user-agent')).toBe(FXTWITTER_DEFAULT_USER_AGENT)
    expect(seenRequests[0]!.headers.get('accept')).toBe('application/json')

    expect(result).not.toBeNull()
    expect(result!.author).toBe('Void Jan (@voidJan)')
    expect(result!.canonicalUrl).toBe('https://x.com/voidJan/status/2135702888450052593')
    expect(result!.publishedAt).toBe(new Date(1770000000 * 1000).toISOString())
    expect(result!.hasArticle).toBe(false)
    expect(result!.metrics).toEqual({
      views: 152300,
      likes: 1840,
      reposts: 312,
      replies: 84,
      bookmarks: 950,
      quotes: 41,
    })
    expect(result!.communityNote).toBe(
      'Additional context: FxEmbed is open source and supports self-hosting.',
    )
    expect(result!.text).toContain('Shipping a clean anti-rot URL-reader plugin ladder')
    expect(result!.text).toContain('![Architecture diagram of four-tier ladder](https://pbs.twimg.com/media/diagram.png)')
    expect(result!.text).toContain('> **Quoted Systems Architect (@architect)**')
    expect(result!.text).toContain('Never hardcode fragile scrapers into core runtime code.')
    expect(result!.text).toContain('> **Community Note**')
  })

  it('converts full X Article Draft.js blocks (headings, lists, blockquotes, code, inline links) to clean Markdown', async () => {
    const articleMarkdown = renderDraftJsArticleToMarkdown({
      title: 'Why Resilient Middleware Matters',
      cover_media: {
        media_info: { original_img_url: 'https://pbs.twimg.com/media/cover.jpg' },
      },
      content: {
        blocks: [
          { text: 'Executive Summary', type: 'header-two', depth: 0 },
          {
            text: 'Read the full specification here for details.',
            type: 'unstyled',
            depth: 0,
            entityRanges: [{ offset: 28, length: 4, key: 0 }],
            inlineStyleRanges: [{ offset: 9, length: 18, style: 'BOLD' }],
          },
          { text: 'Tier 0 keyless API mirror', type: 'unordered-list-item', depth: 0 },
          { text: 'Sub-bullet with zero cost', type: 'unordered-list-item', depth: 1 },
          { text: 'First step: try fast path', type: 'ordered-list-item', depth: 0 },
          { text: 'Second step: fall through safely', type: 'ordered-list-item', depth: 0 },
          { text: 'Good architecture degrades gracefully under rot.', type: 'blockquote', depth: 0 },
          { text: 'const tier = 0', type: 'code-block', depth: 0 },
        ],
        entityMap: [
          {
            key: '0',
            value: {
              type: 'LINK',
              data: { url: 'https://example.org/spec' },
            },
          },
        ],
      },
    })

    expect(articleMarkdown).toContain('# Why Resilient Middleware Matters')
    expect(articleMarkdown).toContain('![Cover](https://pbs.twimg.com/media/cover.jpg)')
    expect(articleMarkdown).toContain('## Executive Summary')
    expect(articleMarkdown).toContain('Read the **full specification** [here](https://example.org/spec) for details.')
    expect(articleMarkdown).toContain('- Tier 0 keyless API mirror')
    expect(articleMarkdown).toContain('  - Sub-bullet with zero cost')
    expect(articleMarkdown).toContain('1. First step: try fast path')
    expect(articleMarkdown).toContain('2. Second step: fall through safely')
    expect(articleMarkdown).toContain('> Good architecture degrades gracefully under rot.')
    expect(articleMarkdown).toContain('```\nconst tier = 0\n```')

    // End-to-end plugin read with X Article payload + custom self-hosted baseUrl
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      expect(String(input)).toBe('https://fx.internal.example/2/status/2114751107293749731')
      return jsonResponse({
        code: 200,
        status: {
          id: '2114751107293749731',
          url: 'https://x.com/pmarca/status/2114751107293749731',
          text: '',
          created_timestamp: 1769000000,
          author: { name: 'Marc Andreessen', screen_name: 'pmarca' },
          views: 5000000,
          likes: 42000,
          article: {
            title: 'Long-Form Essay',
            content: {
              blocks: [
                { text: 'Section One', type: 'header-one' },
                { text: 'Paragraph body with substantial technical prose explaining the essay thesis.', type: 'unstyled' },
              ],
              entityMap: {},
            },
          },
        },
      })
    })

    const plugin = createFxTwitterPlugin({
      baseUrl: 'https://fx.internal.example/',
      fetchImpl: mockFetch,
    })
    const res = await plugin.read('https://x.com/pmarca/status/2114751107293749731', {
      fetch: mockFetch,
    })
    expect(res?.hasArticle).toBe(true)
    expect(res?.title).toBe('Long-Form Essay')
    expect(res?.text).toContain('# Long-Form Essay')
    expect(res?.text).toContain('# Section One')
    expect(res?.text).toContain('Paragraph body with substantial technical prose')
  })

  it('supports optional thread (/2/thread) and conversation (/2/conversation) endpoints', async () => {
    const urls: string[] = []
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('/2/thread/')) {
        return jsonResponse({
          code: 200,
          tweet: { id: '1', text: 'Thread opener with context.', author: { screen_name: 'dev' } },
          thread: [
            { id: '1', text: 'Thread opener with context.', author: { screen_name: 'dev' } },
            { id: '2', text: 'Second tweet in the thread.', author: { screen_name: 'dev' } },
          ],
        })
      }
      return jsonResponse({
        code: 200,
        tweet: { id: '1', text: 'Main question post.', author: { screen_name: 'dev' } },
        replies: [{ id: '9', text: 'Helpful community answer.', author: { screen_name: 'helper' } }],
      })
    })

    const plugin = createFxTwitterPlugin({ fetchImpl: mockFetch })

    const threadRes = await plugin.read('https://x.com/dev/status/1', {
      fetch: mockFetch,
      options: { includeThread: true },
    })
    expect(urls[0]).toBe('https://api.fxtwitter.com/2/thread/1')
    expect(threadRes?.text).toContain('Thread opener with context.')
    expect(threadRes?.text).toContain('Second tweet in the thread.')

    const convRes = await plugin.read('https://x.com/dev/status/1', {
      fetch: mockFetch,
      options: { includeReplies: true },
    })
    expect(urls[1]).toBe('https://api.fxtwitter.com/2/conversation/1')
    expect(convRes?.text).toContain('## Replies')
    expect(convRes?.text).toContain('Helpful community answer.')
  })

  it('fails cleanly on 404, 500, code !== 200, and empty body so UrlReaderLadder falls through to Tier 1', async () => {
    const badResponses: Array<() => Response> = [
      () => new Response('Not Found', { status: 404 }),
      () => new Response('Server Error', { status: 500 }),
      () => jsonResponse({ code: 404, message: 'NOT_FOUND' }, 200),
      () => jsonResponse({ code: 200, tweet: { id: '1', text: '   ', author: { screen_name: 'nobody' } } }, 200),
    ]

    for (const [idx, makeResp] of badResponses.entries()) {
      const mockFetch: typeof fetch = vi.fn(async () => makeResp())
      const tier1Spy = vi.fn(async () => ({
        text: 'Tier 1 fallback successfully extracted meaningful fallback article prose for this request.',
        title: `Fallback #${idx}`,
      }))

      const ladder = new UrlReaderLadder({
        plugins: [
          createFxTwitterPlugin({ fetchImpl: mockFetch }),
          {
            id: 'tier1-fallback',
            tier: 1,
            urlPatterns: [/^https:\/\//],
            trackHealth: false,
            read: tier1Spy,
          },
        ],
      })

      try {
        const outcome = await ladder.read(`https://x.com/tester/status/${1000 + idx}`)
        expect(outcome.ok).toBe(true)
        expect(outcome.pluginId).toBe('tier1-fallback')
        expect(outcome.tier).toBe(1)
        expect(outcome.attempts[0]).toMatchObject({
          pluginId: 'fxtwitter',
          tier: 0,
          status: 'error',
        })
        expect(tier1Spy).toHaveBeenCalledOnce()
      } finally {
        ladder.close()
      }
    }
  })
})

import { describe, expect, it } from 'vitest'
import {
  computeRawSignalId,
  credibilityTierSchema,
  importResultSchema,
  importedSourceSpecSchema,
  rawSignalAdapterSchema,
  rawSignalSchema,
} from './raw-signal.ts'

describe('L1 RawSignal contract', () => {
  it('parses a complete signal and defaults targetSchema to graphiti', () => {
    const parsed = rawSignalSchema.parse({
      signalId: 'abc123',
      sourceId: 'rss:interconnects',
      adapter: 'rss',
      title: 'A feed item',
      bodyText: 'Body text',
      canonicalUrl: 'https://www.interconnects.ai/p/item',
      author: 'Nathan Lambert',
      publishedAt: '2026-12-01T00:00:00.000Z',
      ingestedAt: '2026-12-01T00:05:00.000Z',
      credibilityTier: 2,
      campTag: 'ai_labs',
      rawPayload: { guid: 'g-1', score: 42 },
    })

    expect(parsed.targetSchema).toBe('graphiti')
    expect(parsed.adapter).toBe('rss')
    expect(parsed.credibilityTier).toBe(2)
    expect(parsed.rawPayload).toEqual({ guid: 'g-1', score: 42 })
  })

  it('accepts every documented adapter and source kind', () => {
    expect(rawSignalAdapterSchema.options).toEqual([
      'rss',
      'api',
      'horizon',
      'osint',
      'omni-recipe',
      'changedetection',
      'catalog-diff',
    ])
    for (const kind of [
      'rss',
      'github',
      'hackernews',
      'reddit',
      'telegram',
      'twitter',
      'json-api',
      'osint',
      'changedetection',
    ] as const) {
      expect(
        importedSourceSpecSchema.parse({
          sourceId: `test:${kind}`,
          name: kind,
          adapter: 'api',
          url: 'https://example.com/feed',
          kind,
        }).kind,
      ).toBe(kind)
    }
  })

  it('rejects invalid tiers and malformed signal fields', () => {
    expect(credibilityTierSchema.safeParse(0).success).toBe(false)
    expect(credibilityTierSchema.safeParse(5).success).toBe(false)
    expect(credibilityTierSchema.safeParse(1.5).success).toBe(false)
    expect(
      rawSignalSchema.safeParse({
        signalId: '',
        sourceId: 'x',
        adapter: 'rss',
        bodyText: '',
        publishedAt: 'now',
        ingestedAt: 'now',
      }).success,
    ).toBe(false)
    expect(
      rawSignalSchema.safeParse({
        signalId: 'id',
        sourceId: 'x',
        adapter: 'unknown-adapter',
        bodyText: '',
        publishedAt: 'now',
        ingestedAt: 'now',
      }).success,
    ).toBe(false)
  })

  it('validates ImportResult and preserves skipped entries', () => {
    const result = importResultSchema.parse({
      format: 'opml',
      sources: [
        {
          sourceId: 'opml:feed:12345678',
          name: 'Feed',
          adapter: 'rss',
          url: 'https://example.com/feed',
          kind: 'rss',
          tags: ['news'],
          pollIntervalMinutes: 30,
          meta: { origin: 'opml' },
        },
      ],
      warnings: ['w'],
      skipped: [{ label: 'empty', reason: 'missing xmlUrl' }],
    })
    expect(result.skipped).toEqual([{ label: 'empty', reason: 'missing xmlUrl' }])
    expect(importResultSchema.safeParse({ format: 'unknown' }).success).toBe(false)
  })

  it('computeRawSignalId is a deterministic 16-hex SHA-256 prefix with unambiguous seeding', () => {
    const a = computeRawSignalId('rss:feed', 'https://example.com/a')
    const b = computeRawSignalId('rss:feed', 'https://example.com/a')
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{16}$/)

    expect(computeRawSignalId('rss:feed', 'https://example.com/b')).not.toBe(a)
    expect(computeRawSignalId('rss:other', 'https://example.com/a')).not.toBe(a)
    // Pair boundaries are NUL-separated, so ('a','bc') and ('ab','c') differ.
    expect(computeRawSignalId('a', 'bc')).not.toBe(computeRawSignalId('ab', 'c'))
  })
})

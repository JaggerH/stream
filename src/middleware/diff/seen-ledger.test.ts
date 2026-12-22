import { describe, expect, it } from 'vitest'
import type { RawSignal } from '../raw-signal.ts'
import { computeSignalSeenKey, filterUnseenSignals } from './seen-ledger.ts'

function signal(overrides: Partial<RawSignal>): RawSignal {
  return {
    signalId: 'sig-id',
    sourceId: 'rss:test',
    adapter: 'rss',
    title: 'Title',
    bodyText: 'Body',
    publishedAt: '2026-12-22T00:00:00.000Z',
    ingestedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  }
}

describe('computeSignalSeenKey', () => {
  it('normalizes canonical URLs and strips tracking params / fragments / trailing slashes', () => {
    const withTracking = signal({
      canonicalUrl:
        'https://Example.com/article/?utm_source=newsletter&utm_medium=email&utm_campaign=x&id=42&b=2#section',
    })
    const clean = signal({ canonicalUrl: 'https://example.com/article?b=2&id=42' })
    const otherTracking = signal({
      canonicalUrl:
        'https://example.com/article?b=2&fbclid=abc&gclid=def&mc_cid=1&mc_eid=2&ref=home&id=42&utm_content=body',
    })

    expect(computeSignalSeenKey(withTracking)).toBe('https://example.com/article?b=2&id=42')
    expect(computeSignalSeenKey(otherTracking)).toBe(computeSignalSeenKey(withTracking))
    expect(computeSignalSeenKey(clean)).toBe(computeSignalSeenKey(withTracking))
    expect(computeSignalSeenKey(signal({ canonicalUrl: 'https://example.com/' }))).toBe(
      'https://example.com',
    )
    expect(computeSignalSeenKey(signal({ canonicalUrl: 'https://example.com/A' }))).not.toBe(
      computeSignalSeenKey(signal({ canonicalUrl: 'https://example.com/a' })),
    )
    expect(
      computeSignalSeenKey(signal({ canonicalUrl: 'https://example.com/x?id=9&utm_term=ignore' })),
    ).toBe('https://example.com/x?id=9')
  })

  it('accepts rawPayload.url when canonicalUrl is absent and prefers canonicalUrl', () => {
    const viaPayload = signal({
      rawPayload: { url: 'https://press.example/item?utm_source=x&page=2' },
    })
    expect(computeSignalSeenKey(viaPayload)).toBe('https://press.example/item?page=2')

    const both = signal({
      canonicalUrl: 'https://canonical.example/item',
      rawPayload: { url: 'https://other.example/item' },
    })
    expect(computeSignalSeenKey(both)).toBe('https://canonical.example/item')
  })

  it('falls back to a deterministic SHA-256 of sourceId + external id / title', () => {
    const titleOnly = computeSignalSeenKey({ sourceId: 'rss:press', title: 'Company raises Series B' })
    expect(titleOnly).toMatch(/^[0-9a-f]{64}$/)
    expect(computeSignalSeenKey({ sourceId: 'rss:press', title: 'Company raises Series B' })).toBe(titleOnly)
    expect(computeSignalSeenKey({ sourceId: 'rss:other', title: 'Company raises Series B' })).not.toBe(titleOnly)
    expect(computeSignalSeenKey({ sourceId: 'rss:press', title: 'Different title' })).not.toBe(titleOnly)

    const withExternal = computeSignalSeenKey({
      sourceId: 'rss:press',
      title: 'Title may change',
      rawPayload: { externalId: 'ext-123' },
    })
    expect(
      computeSignalSeenKey({ sourceId: 'rss:press', title: 'Different title', rawPayload: { externalId: 'ext-123' } }),
    ).toBe(withExternal)
    expect(withExternal).not.toBe(
      computeSignalSeenKey({ sourceId: 'rss:press', title: 'Title may change' }),
    )

    expect(
      computeSignalSeenKey({ sourceId: 'rss:press', externalId: 'ext-direct' }),
    ).toBe(computeSignalSeenKey({ sourceId: 'rss:press', externalId: 'ext-direct', title: 'ignored when external id exists' }))

    const invalidUrl = computeSignalSeenKey({
      sourceId: 'rss:press',
      canonicalUrl: 'javascript:alert(1)',
      title: 'Safe title',
    })
    expect(invalidUrl).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('filterUnseenSignals', () => {
  it('blocks 51 seen items and lets 1 new item through', () => {
    const seenKeys = new Set<string>()
    const seenSignals: RawSignal[] = []
    for (let i = 0; i < 51; i += 1) {
      const baseUrl = `https://press.example/item-${i}`
      seenKeys.add(computeSignalSeenKey(signal({ canonicalUrl: baseUrl })))
      seenSignals.push(signal({ canonicalUrl: `${baseUrl}?utm_source=feed&utm_medium=rss` }))
    }
    const newSignal = signal({ canonicalUrl: 'https://press.example/brand-new?utm_campaign=launch' })
    const newKey = 'https://press.example/brand-new'

    const result = filterUnseenSignals([...seenSignals, newSignal], seenKeys)
    expect(result.blockedSeenCount).toBe(51)
    expect(result.unseen).toEqual([newSignal])
    expect(result.unseen[0]).toBe(newSignal)
    expect(result.newSeenKeys).toEqual([newKey])
    // input set is not mutated
    expect(seenKeys.has(newKey)).toBe(false)
    expect(seenKeys.size).toBe(51)
  })

  it('collapses duplicate unseen keys within the same batch', () => {
    const a = signal({ canonicalUrl: 'https://press.example/a?utm_source=1' })
    const b = signal({ canonicalUrl: 'https://press.example/a?utm_source=2' })
    const c = signal({ sourceId: 'rss:press', title: 'No URL item' })
    const d = signal({ sourceId: 'rss:press', title: 'No URL item' })
    const result = filterUnseenSignals([a, b, c, d], new Set())
    expect(result.unseen).toEqual([a, c])
    expect(result.blockedSeenCount).toBe(2)
    expect(result.newSeenKeys).toEqual([
      'https://press.example/a',
      computeSignalSeenKey(c),
    ])
  })

  it('returns everything when the seen set is empty', () => {
    const items = [
      signal({ canonicalUrl: 'https://a.example/1' }),
      signal({ canonicalUrl: 'https://a.example/2' }),
    ]
    const result = filterUnseenSignals(items, new Set())
    expect(result.unseen).toEqual(items)
    expect(result.blockedSeenCount).toBe(0)
    expect(result.newSeenKeys).toHaveLength(2)
  })
})

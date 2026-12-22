import { describe, expect, it } from 'vitest'
import { importSubstackFeed } from './substack.ts'
import { importSources } from './index.ts'

describe('Substack feed normalizer', () => {
  it('normalizes custom domains and post URLs to origin/feed', () => {
    const oneUseful = importSubstackFeed('https://oneusefulthing.org')
    expect(oneUseful.format).toBe('substack')
    expect(oneUseful.sources[0]).toMatchObject({
      sourceId: 'substack:oneusefulthing',
      name: 'One Useful Thing',
      adapter: 'rss',
      kind: 'rss',
      url: 'https://oneusefulthing.org/feed',
      tags: ['substack'],
      meta: {
        origin: 'substack',
        publication: 'oneusefulthing',
        domain: 'oneusefulthing.org',
        feedUrl: 'https://oneusefulthing.org/feed',
      },
    })

    const interconnectsPost = importSubstackFeed('https://www.interconnects.ai/p/some-post?utm_source=x#top')
    expect(interconnectsPost.sources[0]).toMatchObject({
      sourceId: 'substack:interconnects',
      name: 'Interconnects',
      url: 'https://www.interconnects.ai/feed',
      meta: {
        publication: 'interconnects',
        domain: 'www.interconnects.ai',
        feedUrl: 'https://www.interconnects.ai/feed',
      },
    })

    const substackHost = importSubstackFeed('https://interconnects.substack.com/p/hello')
    expect(substackHost.sources[0].url).toBe('https://interconnects.substack.com/feed')
    expect(substackHost.sources[0].sourceId).toBe('substack:interconnects')
  })

  it('normalizes bare domains and bare slugs', () => {
    expect(importSubstackFeed('interconnects.ai').sources[0].url).toBe('https://interconnects.ai/feed')
    expect(importSubstackFeed('oneusefulthing.org').sources[0].url).toBe('https://oneusefulthing.org/feed')
    expect(importSubstackFeed('interconnects').sources[0].url).toBe('https://www.interconnects.ai/feed')
    expect(importSubstackFeed('oneusefulthing').sources[0].url).toBe('https://www.oneusefulthing.org/feed')
    expect(importSubstackFeed('interconnects').sources[0].sourceId).toBe('substack:interconnects')

    const generic = importSubstackFeed('Some-Publication')
    expect(generic.sources[0]).toMatchObject({
      sourceId: 'substack:some-publication',
      name: 'Some Publication',
      url: 'https://some-publication.substack.com/feed',
      meta: { domain: 'some-publication.substack.com' },
    })
  })

  it('honors options and exposes via unified importSources', () => {
    const result = importSubstackFeed('https://example.substack.com/p/x', {
      name: 'Custom Name',
      tags: [' ai ', '', 'macro'],
      credibilityTier: 2,
      campTag: 'independent',
      pollIntervalMinutes: 45,
    })
    expect(result.sources[0]).toMatchObject({
      name: 'Custom Name',
      tags: ['substack', 'ai', 'macro'],
      credibilityTier: 2,
      campTag: 'independent',
      pollIntervalMinutes: 45,
    })
    expect(result.warnings).toEqual([])
    expect(result.skipped).toEqual([])

    const unified = importSources({
      format: 'substack',
      content: 'https://www.interconnects.ai/p/item',
      substackOptions: { name: 'Interconnects Feed', pollIntervalMinutes: 30 },
    })
    expect(unified.format).toBe('substack')
    expect(unified.sources[0]).toMatchObject({
      name: 'Interconnects Feed',
      url: 'https://www.interconnects.ai/feed',
      pollIntervalMinutes: 30,
    })
    expect(() => importSources({ format: 'substack' })).toThrow(/content/)
  })

  it('allows http(s) URLs and keeps an http origin', () => {
    expect(importSubstackFeed('http://example.org').sources[0].url).toBe('http://example.org/feed')
    expect(importSubstackFeed('https://example.org/feed/').sources[0].url).toBe('https://example.org/feed')
  })

  it('rejects unsafe schemes, credentials, and malformed inputs', () => {
    const unsafe = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/feed',
      'mailto:someone@example.com',
      '//evil.example/feed',
      'https://user:pass@example.com/feed',
      'http://user@example.com/feed',
      'C:\\Windows\\System32',
      'bad slug',
      'bad_slug',
      '../interconnects',
      '',
      '   ',
    ]
    for (const input of unsafe) {
      expect(() => importSubstackFeed(input), input).toThrow()
    }
    expect(() => importSubstackFeed(123 as unknown as string)).toThrow(/string/)
    expect(() => importSubstackFeed('https://[::1')).toThrow(/Invalid Substack/)
  })
})

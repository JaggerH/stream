import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AGGREGATOR_DOMAINS,
  DEFAULT_OFFICIAL_DOMAINS,
  OFFICIAL_DOMAIN_PRESETS,
  OFFICIAL_DOMAIN_PRESET_NAMES,
  attributePrimarySource,
  detectAggregatorKind,
  extractOutboundCandidates,
  matchOfficialDomain,
  resolveOfficialDomainEntries,
  resolveOfficialDomains,
  type AttributionSignal,
} from './attribution.ts'

describe('L2 official domain attribution', () => {
  it('ships the full default official domain list including the PR #84 attribution gaps', () => {
    const required = [
      'blogs.nvidia.com',
      'nvidianews.nvidia.com',
      'openai.com',
      'anthropic.com',
      'deepmind.google',
      'ai.meta.com',
      'huggingface.co',
      'pytorch.org',
      'arxiv.org',
      'sec.gov',
      'group.softbank',
      'research.google',
      'microsoft.com',
      'apple.com',
      'aws.amazon.com',
      'github.com',
    ]
    for (const domain of required) {
      expect(DEFAULT_OFFICIAL_DOMAINS).toContain(domain)
    }
    expect(DEFAULT_OFFICIAL_DOMAINS.length).toBeGreaterThanOrEqual(required.length)
  })

  it.each([
    ['blogs.nvidia.com', 'https://blogs.nvidia.com/blog/gpu-roadmap/'],
    ['nvidianews.nvidia.com', 'https://nvidianews.nvidia.com/news/earnings'],
    ['openai.com', 'https://openai.com/index/new-model/'],
    ['anthropic.com', 'https://www.anthropic.com/news/research-update'],
    ['deepmind.google', 'https://deepmind.google/discover/blog/gemini/'],
    ['ai.meta.com', 'https://ai.meta.com/blog/open-model/'],
    ['huggingface.co', 'https://huggingface.co/blog/llama-update'],
    ['pytorch.org', 'https://pytorch.org/blog/release-notes/'],
    ['arxiv.org', 'https://arxiv.org/abs/2501.00001'],
    ['sec.gov', 'https://www.sec.gov/Archives/edgar/data/1/filing.htm'],
    ['group.softbank', 'https://group.softbank/en/news/press/2026/'],
    ['research.google', 'https://research.google/blog/new-paper/'],
    ['microsoft.com', 'https://www.microsoft.com/en-us/research/blog/'],
    ['apple.com', 'https://www.apple.com/newsroom/2026/01/launch/'],
    ['aws.amazon.com', 'https://aws.amazon.com/blogs/machine-learning/launch/'],
    ['github.com', 'https://github.com/openai/codex/releases/tag/v1'],
  ])('attributes %s as the official primary source for %s', (domain, url) => {
    const result = attributePrimarySource(
      [{ signalId: 'sig-1', canonicalUrl: url, publishedAt: '2026-01-01T00:00:00Z' }],
      { officialDomains: [domain] },
    )
    expect(result.reason).toBe('official_domain')
    expect(result.attributionReason).toBe('official_domain')
    expect(result.matchedDomain).toBe(domain)
    expect(result.primaryInferred).toBe(false)
    expect(result.primarySignalId).toBe('sig-1')
  })

  it('matches exact hosts and subdomains but rejects lookalike suffixes and spoofed URLs', () => {
    expect(matchOfficialDomain('huggingface.co')).toBe('huggingface.co')
    expect(matchOfficialDomain('www.huggingface.co')).toBe('huggingface.co')
    expect(matchOfficialDomain('blog.pytorch.org')).toBe('pytorch.org')
    expect(matchOfficialDomain('export.arxiv.org')).toBe('arxiv.org')
    expect(matchOfficialDomain('www.sec.gov')).toBe('sec.gov')
    expect(matchOfficialDomain('notopenai.com')).toBeNull()
    expect(matchOfficialDomain('evilopenai.com')).toBeNull()
    expect(matchOfficialDomain('huggingface.co.evil.example')).toBeNull()
    expect(matchOfficialDomain('https://openai.com@evil.example/post')).toBeNull()
    expect(matchOfficialDomain('group.softbank')).toBe('group.softbank')

    const ossDomains = resolveOfficialDomains({ presets: ['oss-infra'], includeDefaults: false })
    expect(matchOfficialDomain('blog.openwrt.org', ossDomains)).toBe('openwrt.org')
    expect(matchOfficialDomain('downloads.openwrt.org', ossDomains)).toBe('openwrt.org')
    expect(matchOfficialDomain('blog.cloudflare.com', ossDomains)).toBe('cloudflare.com')
    expect(matchOfficialDomain('not-openwrt.org', ossDomains)).toBeNull()
    expect(matchOfficialDomain('evilcloudflare.com', ossDomains)).toBeNull()
  })

  it('prioritizes official_domain over earlier echo signals and picks the earliest official', () => {
    const signals: AttributionSignal[] = [
      {
        signalId: 'echo-early',
        sourceId: 'rss:aggregator',
        canonicalUrl: 'https://news.example.com/story',
        publishedAt: '2026-01-01T00:00:00Z',
      },
      {
        signalId: 'official-late',
        canonicalUrl: 'https://huggingface.co/blog/model-card',
        publishedAt: '2026-01-02T00:00:00Z',
      },
      {
        signalId: 'official-mid',
        canonicalUrl: 'https://blogs.nvidia.com/blog/model-card',
        publishedAt: '2026-01-01T12:00:00Z',
      },
      {
        signalId: 'echo-late',
        canonicalUrl: 'https://reddit.com/r/ml/comments/1',
        publishedAt: '2026-01-03T00:00:00Z',
      },
    ]
    const result = attributePrimarySource(signals)
    expect(result.primary?.signalId).toBe('official-mid')
    expect(result.reason).toBe('official_domain')
    expect(result.matchedDomain).toBe('blogs.nvidia.com')
    expect(result.matchedPreset).toBe('default')
    expect(result.primaryInferred).toBe(false)
    expect(result.penetratedFromAggregator).toBe(false)
    expect(result.echoCount).toBe(3)
  })

  it('prefers first_party_author when no official domain is present', () => {
    const result = attributePrimarySource([
      {
        signalId: 'echo',
        canonicalUrl: 'https://news.example.com/story',
        author: 'Aggregator Staff',
        publishedAt: '2026-01-01T00:00:00Z',
      },
      {
        signalId: 'first-party',
        canonicalUrl: 'https://mirror.example.com/post',
        firstPartyAuthor: true,
        author: 'Research Team',
        publishedAt: '2026-01-02T00:00:00Z',
      },
    ])
    expect(result.primary?.signalId).toBe('first-party')
    expect(result.reason).toBe('first_party_author')
    expect(result.primaryInferred).toBe(false)
    expect(result.echoCount).toBe(1)
  })

  it('supports configured first-party authors, official author emails and author URLs', () => {
    const byOption = attributePrimarySource(
      [{ signalId: 'a', author: 'OpenAI Research', canonicalUrl: 'https://example.com/a', publishedAt: '2026-01-01T00:00:00Z' }],
      { firstPartyAuthors: ['openai research'] },
    )
    expect(byOption.reason).toBe('first_party_author')

    const byEmail = attributePrimarySource([
      { signalId: 'b', author: 'team@anthropic.com', canonicalUrl: 'https://example.com/b', publishedAt: '2026-01-01T00:00:00Z' },
    ])
    expect(byEmail.reason).toBe('first_party_author')

    const byAuthorUrl = attributePrimarySource([
      {
        signalId: 'c',
        author: 'Anonymous',
        authorUrl: 'https://www.anthropic.com/team',
        canonicalUrl: 'https://example.com/c',
        publishedAt: '2026-01-01T00:00:00Z',
      },
    ])
    expect(byAuthorUrl.reason).toBe('first_party_author')
  })

  it('honors explicit firstPartyAuthor: false over author heuristics', () => {
    const result = attributePrimarySource([
      {
        signalId: 'not-first-party',
        author: 'openai',
        firstPartyAuthor: false,
        canonicalUrl: 'https://mirror.example.com/x',
        publishedAt: '2026-01-01T00:00:00Z',
      },
      {
        signalId: 'later',
        canonicalUrl: 'https://mirror.example.com/y',
        publishedAt: '2026-01-02T00:00:00Z',
      },
    ])
    expect(result.reason).toBe('earliest')
    expect(result.primary?.signalId).toBe('not-first-party')
    expect(result.primaryInferred).toBe(true)
  })

  it('falls back to the earliest signal with primaryInferred: true and folds echoes', () => {
    const result = attributePrimarySource([
      {
        signalId: 'late',
        canonicalUrl: 'https://example.com/late',
        publishedAt: '2026-01-03T00:00:00Z',
      },
      {
        signalId: 'ingested-early',
        canonicalUrl: 'https://example.com/early',
        ingestedAt: '2026-01-01T00:00:00Z',
      },
      {
        signalId: 'middle',
        canonicalUrl: 'https://example.com/middle',
        publishedAt: '2026-01-02T00:00:00Z',
      },
      {
        signalId: 'late-2',
        canonicalUrl: 'https://example.com/late-2',
        publishedAt: '2026-01-04T00:00:00Z',
      },
    ])
    expect(result.primary?.signalId).toBe('ingested-early')
    expect(result.reason).toBe('earliest')
    expect(result.primaryInferred).toBe(true)
    expect(result.echoCount).toBe(3)
    expect(result.totalSignals).toBe(4)
    expect(result.matchedDomain).toBeNull()
    expect(result.matchedPreset).toBeNull()
  })

  it('handles empty clusters without inferring a primary', () => {
    const result = attributePrimarySource([])
    expect(result.primary).toBeNull()
    expect(result.primarySignalId).toBeNull()
    expect(result.reason).toBe('empty')
    expect(result.attributionReason).toBe('empty')
    expect(result.primaryInferred).toBe(false)
    expect(result.echoCount).toBe(0)
    expect(result.totalSignals).toBe(0)
    expect(result.matchedDomain).toBeNull()
    expect(result.matchedPreset).toBeNull()
    expect(result.resolvedPrimaryUrl).toBeNull()
    expect(result.resolvedPrimaryDomain).toBeNull()
    expect(result.penetratedFromAggregator).toBe(false)
    expect(result.aggregatorKind).toBeNull()
  })

  it('supports extensible and replaceable official domain options', () => {
    const customUrl = 'https://feed.custom-research.org/posts/1'
    const extended = attributePrimarySource([{ signalId: 'custom', canonicalUrl: customUrl, publishedAt: '2026-01-01T00:00:00Z' }], {
      officialDomains: ['custom-research.org'],
    })
    expect(extended.reason).toBe('official_domain')
    expect(extended.matchedDomain).toBe('custom-research.org')
    expect(extended.matchedPreset).toBe('custom')

    const replaced = attributePrimarySource(
      [
        { signalId: 'openai', canonicalUrl: 'https://openai.com/index/x', publishedAt: '2026-01-02T00:00:00Z' },
        { signalId: 'custom', canonicalUrl: customUrl, publishedAt: '2026-01-03T00:00:00Z' },
      ],
      { officialDomains: ['custom-research.org'], replaceOfficialDomains: true },
    )
    expect(replaced.reason).toBe('official_domain')
    expect(replaced.primary?.signalId).toBe('custom')
    expect(replaced.matchedDomain).toBe('custom-research.org')
    expect(replaced.matchedPreset).toBe('custom')
  })
})

describe('L2 extensible industry & Starter-Pack domain registry', () => {
  it('ships all four built-in named presets and resolves them declaratively', () => {
    expect(OFFICIAL_DOMAIN_PRESET_NAMES).toEqual(['ai-labs', 'oss-infra', 'security', 'finance-tech'])
    expect(OFFICIAL_DOMAIN_PRESETS['ai-labs']).toContain('mistral.ai')
    expect(OFFICIAL_DOMAIN_PRESETS['oss-infra']).toContain('openwrt.org')
    expect(OFFICIAL_DOMAIN_PRESETS['oss-infra']).toContain('samba.org')
    expect(OFFICIAL_DOMAIN_PRESETS['oss-infra']).toContain('lwn.net')
    expect(OFFICIAL_DOMAIN_PRESETS['oss-infra']).toContain('cloudflare.com')
    expect(OFFICIAL_DOMAIN_PRESETS.security).toContain('cisa.gov')
    expect(OFFICIAL_DOMAIN_PRESETS.security).toContain('cve.org')
    expect(OFFICIAL_DOMAIN_PRESETS['finance-tech']).toContain('federalreserve.gov')
    expect(OFFICIAL_DOMAIN_PRESETS['finance-tech']).toContain('stripe.com')

    const ossOnly = resolveOfficialDomains({ presets: ['oss-infra'], includeDefaults: false })
    expect(ossOnly).toContain('openwrt.org')
    expect(ossOnly).toContain('rust-lang.org')
    expect(ossOnly).not.toContain('openai.com')

    const composed = resolveOfficialDomains({
      presets: ['security', 'finance-tech'],
      customDomains: ['https://WWW.StarterPack-Example.IO/press/'],
      includeDefaults: false,
    })
    expect(composed).toContain('cisa.gov')
    expect(composed).toContain('stripe.com')
    expect(composed).toContain('starterpack-example.io')
    expect(composed).not.toContain('anthropic.com')

    const allDomains = resolveOfficialDomains({ presets: 'all' })
    expect(allDomains.length).toBeGreaterThanOrEqual(60)
    expect(allDomains).toContain('mistral.ai')
    expect(allDomains).toContain('openwrt.org')
    expect(allDomains).toContain('nvd.nist.gov')
    expect(allDomains).toContain('federalreserve.gov')
  })

  it('tracks matchedPreset provenance for built-in presets, custom packs, and customDomains', () => {
    const entries = resolveOfficialDomainEntries({
      presets: ['oss-infra', 'my-starter-pack'],
      presetRegistry: { 'my-starter-pack': ['acme-robotics.dev'] },
      customDomains: ['lab.custom.org'],
      includeDefaults: false,
    })
    expect(entries.find((e) => e.domain === 'samba.org')?.preset).toBe('oss-infra')
    expect(entries.find((e) => e.domain === 'acme-robotics.dev')?.preset).toBe('my-starter-pack')
    expect(entries.find((e) => e.domain === 'lab.custom.org')?.preset).toBe('custom')

    const res = attributePrimarySource(
      [
        {
          signalId: 'tg-pack',
          sourceId: 'telegram:robotics',
          canonicalUrl: 'https://blog.acme-robotics.dev/v3-launch',
          publishedAt: '2026-12-22T01:00:00Z',
        },
      ],
      {
        presets: ['my-starter-pack'],
        presetRegistry: { 'my-starter-pack': ['acme-robotics.dev'] },
        includeDefaults: false,
      },
    )
    expect(res.reason).toBe('official_domain')
    expect(res.matchedDomain).toBe('acme-robotics.dev')
    expect(res.matchedPreset).toBe('my-starter-pack')
    expect(res.resolvedPrimaryDomain).toBe('blog.acme-robotics.dev')
    expect(res.penetratedFromAggregator).toBe(true)
    expect(res.primaryInferred).toBe(false)
  })
})

describe('L2 aggregator outbound-link penetration', () => {
  it('detects aggregator platforms and cleans tracking/media/self-links when extracting outbound candidates', () => {
    expect(DEFAULT_AGGREGATOR_DOMAINS).toContain('reddit.com')
    expect(DEFAULT_AGGREGATOR_DOMAINS).toContain('t.me')
    expect(DEFAULT_AGGREGATOR_DOMAINS).toContain('lobste.rs')
    expect(DEFAULT_AGGREGATOR_DOMAINS).toContain('x.com')

    const tgPost: AttributionSignal = {
      signalId: 'telegram:chan:101',
      sourceId: 'telegram:chan',
      url: 'https://t.me/chan/101',
      content:
        'Check <a href="https://t.me/chan">our channel</a>, image https://i.imgur.com/preview.png, ' +
        'short https://t.co/abc123, and official post ' +
        '<a href="https://blog.cloudflare.com/post-quantum/?utm_source=tg&amp;fbclid=xyz&amp;page=2">Cloudflare</a>.',
    }
    expect(detectAggregatorKind(tgPost)).toBe('telegram')
    const candidates = extractOutboundCandidates(tgPost)
    expect(candidates).toHaveLength(1)
    expect(candidates[0].host).toBe('blog.cloudflare.com')
    expect(candidates[0].url).toBe('https://blog.cloudflare.com/post-quantum/?page=2')
  })

  it('penetrates HN, Reddit, and Telegram outbound links to official_domain and outbound_primary', () => {
    const hnOfficial = attributePrimarySource(
      [
        {
          signalId: 'hackernews:story:51008586',
          sourceId: 'hackernews',
          sourceType: 'hackernews',
          canonicalUrl: 'https://mistral.ai/news/mistral-discovery/?utm_source=hn',
          publishedAt: '2026-12-22T01:00:00Z',
        },
      ],
      { presets: ['ai-labs'] },
    )
    expect(hnOfficial.reason).toBe('official_domain')
    expect(hnOfficial.matchedDomain).toBe('mistral.ai')
    expect(hnOfficial.matchedPreset).toBe('ai-labs')
    expect(hnOfficial.resolvedPrimaryUrl).toBe('https://mistral.ai/news/mistral-discovery/')
    expect(hnOfficial.resolvedPrimaryDomain).toBe('mistral.ai')
    expect(hnOfficial.penetratedFromAggregator).toBe(true)
    expect(hnOfficial.aggregatorKind).toBe('hackernews')
    expect(hnOfficial.primaryInferred).toBe(false)

    const redditPenetrated = attributePrimarySource(
      [
        {
          signalId: 'reddit:post:abc123',
          sourceId: 'reddit:LocalLLaMA',
          url: 'https://old.reddit.com/r/LocalLLaMA/comments/abc123/new_release/',
          outboundUrls: [
            'https://i.redd.it/screenshot.jpg',
            'https://downloads.openwrt.org/releases/25.12.7/?ref=reddit',
          ],
          publishedAt: '2026-12-22T02:00:00Z',
        },
      ],
      { presets: ['oss-infra'] },
    )
    expect(redditPenetrated.reason).toBe('official_domain')
    expect(redditPenetrated.matchedDomain).toBe('openwrt.org')
    expect(redditPenetrated.matchedPreset).toBe('oss-infra')
    expect(redditPenetrated.resolvedPrimaryUrl).toBe('https://downloads.openwrt.org/releases/25.12.7/')
    expect(redditPenetrated.resolvedPrimaryDomain).toBe('downloads.openwrt.org')
    expect(redditPenetrated.penetratedFromAggregator).toBe(true)
    expect(redditPenetrated.aggregatorKind).toBe('reddit')
    expect(redditPenetrated.primaryInferred).toBe(false)

    const tgOutboundPrimary = attributePrimarySource([
      {
        signalId: 'telegram:zaihuapd:45942',
        sourceId: 'telegram:zaihuapd',
        url: 'https://newsletter.semianalysis.com/p/chinas-west-texas-inside-inner-mongolias?utm_medium=social',
        publishedAt: '2026-12-22T03:00:00Z',
      },
    ])
    expect(tgOutboundPrimary.reason).toBe('outbound_primary')
    expect(tgOutboundPrimary.primaryInferred).toBe(false)
    expect(tgOutboundPrimary.matchedDomain).toBeNull()
    expect(tgOutboundPrimary.matchedPreset).toBeNull()
    expect(tgOutboundPrimary.resolvedPrimaryUrl).toBe(
      'https://newsletter.semianalysis.com/p/chinas-west-texas-inside-inner-mongolias',
    )
    expect(tgOutboundPrimary.resolvedPrimaryDomain).toBe('newsletter.semianalysis.com')
    expect(tgOutboundPrimary.penetratedFromAggregator).toBe(true)
    expect(tgOutboundPrimary.aggregatorKind).toBe('telegram')
  })

  it('prefers direct primary announcement over Telegram/HN/Reddit relays whether Telegram posted earlier or later', () => {
    const directAnnouncement: AttributionSignal = {
      signalId: 'rss:acme:launch',
      sourceId: 'rss:acme-blog',
      canonicalUrl: 'https://blog.acme-infra.dev/v4-release',
      publishedAt: '2026-12-22T02:00:00Z',
    }
    const earlierTelegram: AttributionSignal = {
      signalId: 'telegram:news:1',
      sourceId: 'telegram:news',
      url: 'https://t.me/news/1',
      outboundUrl: 'https://blog.acme-infra.dev/v4-release',
      publishedAt: '2026-12-22T01:55:00Z',
    }
    const laterTelegram: AttributionSignal = {
      signalId: 'telegram:news:2',
      sourceId: 'telegram:news',
      url: 'https://t.me/news/2',
      outboundUrl: 'https://blog.acme-infra.dev/v4-release',
      publishedAt: '2026-12-22T02:10:00Z',
    }
    const earlierRedditThread: AttributionSignal = {
      signalId: 'reddit:thread:1',
      sourceId: 'reddit:programming',
      url: 'https://www.reddit.com/r/programming/comments/1/acme_v4/',
      publishedAt: '2026-12-22T01:50:00Z',
    }

    // Even when Telegram and Reddit arrived BEFORE the direct blog signal:
    const whenTgEarlier = attributePrimarySource([earlierRedditThread, earlierTelegram, directAnnouncement])
    expect(whenTgEarlier.primarySignalId).toBe('rss:acme:launch')
    expect(whenTgEarlier.reason).toBe('outbound_primary')
    expect(whenTgEarlier.primaryInferred).toBe(false)
    expect(whenTgEarlier.penetratedFromAggregator).toBe(false)
    expect(whenTgEarlier.resolvedPrimaryDomain).toBe('blog.acme-infra.dev')
    expect(whenTgEarlier.echoCount).toBe(2)

    // And when Telegram arrived AFTER the direct blog signal:
    const whenTgLater = attributePrimarySource([directAnnouncement, laterTelegram])
    expect(whenTgLater.primarySignalId).toBe('rss:acme:launch')
    expect(whenTgLater.reason).toBe('outbound_primary')
    expect(whenTgLater.penetratedFromAggregator).toBe(false)

    // Direct official domain also beats earlier Telegram relay of the same official URL:
    const directOfficial: AttributionSignal = {
      signalId: 'rss:anthropic:speed-limit',
      sourceId: 'rss:anthropic',
      canonicalUrl: 'https://www.anthropic.com/news/piloting-a-speed-limit',
      publishedAt: '2026-12-22T03:05:00Z',
    }
    const earlierTgOfficial: AttributionSignal = {
      signalId: 'telegram:zaihuapd:45928',
      sourceId: 'telegram:zaihuapd',
      canonicalUrl: 'https://www.anthropic.com/news/piloting-a-speed-limit',
      publishedAt: '2026-12-22T03:00:00Z',
    }
    const officialResult = attributePrimarySource([earlierTgOfficial, directOfficial], { presets: ['ai-labs'] })
    expect(officialResult.primarySignalId).toBe('rss:anthropic:speed-limit')
    expect(officialResult.reason).toBe('official_domain')
    expect(officialResult.matchedDomain).toBe('anthropic.com')
    expect(officialResult.matchedPreset).toBe('ai-labs')
    expect(officialResult.penetratedFromAggregator).toBe(false)
  })

  it('prefers penetrated outbound primary over aggregator-only discussion threads and upgrades OpenWrt bilingual cluster with oss-infra preset', () => {
    const askHnThread: AttributionSignal = {
      signalId: 'hackernews:story:999',
      sourceId: 'hackernews',
      url: 'https://news.ycombinator.com/item?id=999',
      publishedAt: '2026-12-22T00:00:00Z',
    }
    const tgWithPrimary: AttributionSignal = {
      signalId: 'telegram:chan:500',
      sourceId: 'telegram:chan',
      url: 'https://t.me/chan/500',
      summary: 'Full writeup at https://research.example.org/deep-dive?utm_campaign=daily',
      publishedAt: '2026-12-22T01:00:00Z',
    }
    const picked = attributePrimarySource([askHnThread, tgWithPrimary])
    expect(picked.primarySignalId).toBe('telegram:chan:500')
    expect(picked.reason).toBe('outbound_primary')
    expect(picked.primaryInferred).toBe(false)
    expect(picked.penetratedFromAggregator).toBe(true)
    expect(picked.resolvedPrimaryUrl).toBe('https://research.example.org/deep-dive')

    // Real Horizon OpenWrt 25.12.7 bilingual cluster: HN->LWN beats earlier Telegram->TheHackerNews with oss-infra preset
    const openwrtCluster: AttributionSignal[] = [
      {
        signalId: 'telegram:zaihuapd:45939',
        sourceId: 'telegram:zaihuapd',
        sourceType: 'telegram',
        canonicalUrl: 'https://thehackernews.com/2026/12/openwrt-patches-13-year-old-router-web.html',
        publishedAt: '2026-12-22T00:00:00Z',
      },
      {
        signalId: 'hackernews:story:51006467',
        sourceId: 'hackernews',
        sourceType: 'hackernews',
        canonicalUrl: 'https://lwn.net/Articles/1115634/',
        publishedAt: '2026-12-22T01:00:00Z',
      },
    ]
    const openwrtRes = attributePrimarySource(openwrtCluster, { presets: ['oss-infra'] })
    expect(openwrtRes.primarySignalId).toBe('hackernews:story:51006467')
    expect(openwrtRes.reason).toBe('official_domain')
    expect(openwrtRes.matchedDomain).toBe('lwn.net')
    expect(openwrtRes.matchedPreset).toBe('oss-infra')
    expect(openwrtRes.penetratedFromAggregator).toBe(true)
    expect(openwrtRes.primaryInferred).toBe(false)
  })

  it('honestly falls back to earliest (primaryInferred: true) for Telegram-only posts and Ask HN self-posts with no verifiable outbound primary link', () => {
    const tgTextOnly = attributePrimarySource([
      {
        signalId: 'telegram:chan:901',
        sourceId: 'telegram:chan',
        url: 'https://t.me/chan/901',
        content: 'Breaking rumor heard in chat. Follow https://t.me/chan and screenshot https://files.catbox.moe/abc.jpg',
        publishedAt: '2026-12-22T04:00:00Z',
      },
    ])
    expect(tgTextOnly.reason).toBe('earliest')
    expect(tgTextOnly.attributionReason).toBe('earliest')
    expect(tgTextOnly.primaryInferred).toBe(true)
    expect(tgTextOnly.penetratedFromAggregator).toBe(false)
    expect(tgTextOnly.matchedDomain).toBeNull()
    expect(tgTextOnly.matchedPreset).toBeNull()
    expect(tgTextOnly.aggregatorKind).toBe('telegram')

    const tgSocialOnly = attributePrimarySource([
      {
        signalId: 'telegram:zaihuapd:45924',
        sourceId: 'telegram:zaihuapd',
        url: 'https://x.com/OpenAI/status/2135114759423078503',
        publishedAt: '2026-12-22T04:05:00Z',
      },
    ])
    expect(tgSocialOnly.reason).toBe('earliest')
    expect(tgSocialOnly.primaryInferred).toBe(true)
    expect(tgSocialOnly.penetratedFromAggregator).toBe(false)

    const askHnOnly = attributePrimarySource([
      {
        signalId: 'hackernews:story:51002896',
        sourceId: 'hackernews',
        url: 'https://news.ycombinator.com/item?id=51002896',
        outboundLinks: [
          'https://news.ycombinator.com/item?id=50918700I',
          'https://files.catbox.moe/yd9ib5.jpg---As...',
        ],
        publishedAt: '2026-12-22T04:10:00Z',
      },
    ])
    expect(askHnOnly.reason).toBe('earliest')
    expect(askHnOnly.primaryInferred).toBe(true)
    expect(askHnOnly.penetratedFromAggregator).toBe(false)
  })

  it('supports caller-supplied custom aggregatorDomains', () => {
    const res = attributePrimarySource(
      [
        {
          signalId: 'custom-agg:1',
          url: 'https://digest.custom-agg.example/threads/42',
          content: 'Source: https://blog.rust-lang.org/2026/12/release/?utm_source=digest',
          publishedAt: '2026-12-22T05:00:00Z',
        },
      ],
      {
        presets: ['oss-infra'],
        aggregatorDomains: ['custom-agg.example'],
      },
    )
    expect(res.reason).toBe('official_domain')
    expect(res.matchedDomain).toBe('rust-lang.org')
    expect(res.matchedPreset).toBe('oss-infra')
    expect(res.resolvedPrimaryUrl).toBe('https://blog.rust-lang.org/2026/12/release/')
    expect(res.penetratedFromAggregator).toBe(true)
    expect(res.aggregatorKind).toBe('aggregator')
    expect(res.primaryInferred).toBe(false)
  })
})

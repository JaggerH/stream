import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OFFICIAL_DOMAINS,
  attributePrimarySource,
  matchOfficialDomain,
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
    expect(result.matchedDomain).toBe(domain)
    expect(result.primaryInferred).toBe(false)
    expect(result.primarySignalId).toBe('sig-1')
  })

  it('matches exact hosts and subdomains but rejects lookalike suffixes', () => {
    expect(matchOfficialDomain('huggingface.co')).toBe('huggingface.co')
    expect(matchOfficialDomain('www.huggingface.co')).toBe('huggingface.co')
    expect(matchOfficialDomain('blog.pytorch.org')).toBe('pytorch.org')
    expect(matchOfficialDomain('export.arxiv.org')).toBe('arxiv.org')
    expect(matchOfficialDomain('www.sec.gov')).toBe('sec.gov')
    expect(matchOfficialDomain('notopenai.com')).toBeNull()
    expect(matchOfficialDomain('huggingface.co.evil.example')).toBeNull()
    expect(matchOfficialDomain('group.softbank')).toBe('group.softbank')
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
    expect(result.primaryInferred).toBe(false)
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
  })

  it('handles empty clusters without inferring a primary', () => {
    const result = attributePrimarySource([])
    expect(result.primary).toBeNull()
    expect(result.primarySignalId).toBeNull()
    expect(result.reason).toBe('empty')
    expect(result.primaryInferred).toBe(false)
    expect(result.echoCount).toBe(0)
    expect(result.totalSignals).toBe(0)
  })

  it('supports extensible and replaceable official domain options', () => {
    const customUrl = 'https://feed.custom-research.org/posts/1'
    const extended = attributePrimarySource([{ signalId: 'custom', canonicalUrl: customUrl, publishedAt: '2026-01-01T00:00:00Z' }], {
      officialDomains: ['custom-research.org'],
    })
    expect(extended.reason).toBe('official_domain')
    expect(extended.matchedDomain).toBe('custom-research.org')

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
  })
})

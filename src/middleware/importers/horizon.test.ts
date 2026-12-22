import { describe, expect, it } from 'vitest'
import { importHorizonConfig } from './horizon.ts'
import { importSources } from './index.ts'

const HORIZON_EXAMPLE = {
  app: { name: 'Horizon', language: 'en', timezone: 'UTC' },
  output: { format: 'markdown', daily: true },
  sources: {
    rss: [
      { name: 'OpenAI News', url: 'https://openai.com/news/rss.xml', category: 'ai' },
      { name: 'NVIDIA Blog', url: 'https://blogs.nvidia.com/feed/', category: 'ai, chips' },
      { name: 'Disabled Feed', url: 'https://disabled.example/feed', enabled: false },
    ],
    github: {
      releases: [
        { repo: 'vllm-project/vllm', name: 'vLLM Releases' },
        'ollama/ollama',
        { repo: 'paused/repo', enabled: false },
      ],
      user_events: ['karpathy', { user: 'simonw', name: 'Simon Willison' }],
    },
    hackernews: { enabled: true, min_score: 100, top: 20, best: 10 },
    reddit: {
      subreddits: ['MachineLearning', 'r/LocalLLaMA'],
      users: ['karpathy'],
    },
    telegram: {
      channels: ['@ai_news', { channel: 'gpu_watch', name: 'GPU Watch' }],
    },
    twitter: {
      enabled: true,
      users: ['karpathy', 'sama'],
    },
  },
}

describe('Horizon config importer', () => {
  it('parses realistic config.example.json structure from string or object', () => {
    const fromObject = importHorizonConfig(HORIZON_EXAMPLE)
    const fromString = importHorizonConfig(JSON.stringify(HORIZON_EXAMPLE))

    expect(fromObject.format).toBe('horizon')
    expect(fromString).toEqual(fromObject)
    expect(fromObject.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('omni-recipe'),
        expect.stringContaining('authenticated'),
      ]),
    )

    const byKind = (kind: string) => fromObject.sources.filter((s) => s.kind === kind)

    // RSS
    const rss = byKind('rss')
    expect(rss).toHaveLength(2)
    expect(rss[0]).toMatchObject({
      name: 'OpenAI News',
      url: 'https://openai.com/news/rss.xml',
      kind: 'rss',
      adapter: 'rss',
      tags: ['ai'],
      meta: { origin: 'horizon', horizonSection: 'rss', category: 'ai' },
    })
    expect(rss[1].tags).toEqual(['ai', 'chips'])

    // GitHub releases + user events
    const github = byKind('github')
    expect(github).toHaveLength(4)
    expect(github.find((s) => s.name === 'vLLM Releases')).toMatchObject({
      url: 'https://github.com/vllm-project/vllm/releases.atom',
      kind: 'github',
      adapter: 'rss',
      meta: { eventType: 'releases', repo: 'vllm-project/vllm' },
    })
    expect(github.find((s) => s.url === 'https://github.com/ollama/ollama/releases.atom')).toBeTruthy()
    expect(github.find((s) => s.url === 'https://github.com/karpathy.atom')).toMatchObject({
      name: 'GitHub activity: karpathy',
      tags: ['github', 'user_events'],
      meta: { eventType: 'user_events', user: 'karpathy' },
    })
    expect(github.find((s) => s.name === 'Simon Willison')?.url).toBe('https://github.com/simonw.atom')

    // Hacker News top + best with min_score metadata
    const hn = byKind('hackernews')
    expect(hn).toHaveLength(2)
    expect(hn.map((s) => s.url).sort()).toEqual([
      'https://hacker-news.firebaseio.com/v0/beststories.json',
      'https://hacker-news.firebaseio.com/v0/topstories.json',
    ])
    expect(hn.every((s) => s.adapter === 'api')).toBe(true)
    expect(hn[0].meta).toMatchObject({ minScore: 100, list: 'top', limit: 20 })
    expect(hn[1].meta).toMatchObject({ minScore: 100, list: 'best', limit: 10 })

    // Reddit subreddits + user
    const reddit = byKind('reddit')
    expect(reddit.map((s) => s.url).sort()).toEqual([
      'https://www.reddit.com/r/LocalLLaMA/.rss',
      'https://www.reddit.com/r/MachineLearning/.rss',
      'https://www.reddit.com/user/karpathy/.rss',
    ])
    expect(reddit.every((s) => s.adapter === 'rss')).toBe(true)

    // Telegram channels
    const telegram = byKind('telegram')
    expect(telegram.map((s) => s.url).sort()).toEqual([
      'https://t.me/s/ai_news',
      'https://t.me/s/gpu_watch',
    ])
    expect(telegram.find((s) => s.name === 'GPU Watch')?.tags).toEqual(['telegram', '@gpu_watch'])
    expect(telegram.every((s) => s.kind === 'telegram' && s.adapter === 'api')).toBe(true)

    // Twitter is never emitted as an unauthenticated source.
    expect(byKind('twitter')).toHaveLength(0)
    expect(fromObject.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Disabled Feed', reason: expect.stringContaining('enabled: false') }),
        expect.objectContaining({ label: 'paused/repo', reason: expect.stringContaining('enabled: false') }),
        expect.objectContaining({ label: '@karpathy', reason: 'requires omni-recipe authenticated channel' }),
        expect.objectContaining({ label: '@sama', reason: 'requires omni-recipe authenticated channel' }),
      ]),
    )
    expect(fromObject.warnings.filter((w) => w.includes('twitter'))).toHaveLength(2)
  })

  it('skips disabled sections and unsupported source types with clear entries', () => {
    const result = importHorizonConfig({
      sources: {
        rss: [
          { name: 'Keep', url: 'https://keep.example/feed' },
          { name: 'Bad URL', url: 'javascript:alert(1)' },
          { name: 'No URL' },
        ],
        hackernews: { enabled: false, min_score: 50 },
        reddit: { subreddits: [{ name: 'Disabled Sub', subreddit: 'off', enabled: false }] },
        github: {
          releases: [{ repo: 'x/y', enabled: false }],
          user_events: [{ username: 'off', enabled: false }],
        },
        telegram: { channels: [{ username: 'off', enabled: false }] },
        twitter: { enabled: false, users: ['ignored'] },
        podcasts: { list: [] },
      },
    })

    expect(result.sources).toHaveLength(1)
    expect(result.sources[0].name).toBe('Keep')
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { label: 'sources.hackernews', reason: 'disabled (enabled: false)' },
        { label: 'sources.twitter', reason: 'disabled (enabled: false)' },
        { label: 'sources.podcasts', reason: 'unsupported source type' },
        { label: 'Bad URL', reason: 'unsupported or unsafe URL' },
        { label: 'No URL', reason: 'missing url' },
        { label: 'Disabled Sub', reason: 'disabled (enabled: false)' },
        { label: 'x/y', reason: 'disabled (enabled: false)' },
        { label: 'off', reason: 'disabled (enabled: false)' },
        { label: 'off', reason: 'disabled (enabled: false)' },
      ]),
    )
    expect(result.warnings.some((w) => w.includes('"podcasts"'))).toBe(true)
  })

  it('handles alternate list shapes (top/best flags, disabled object entries, direct sources)', () => {
    const result = importHorizonConfig({
      rss: { feeds: [{ title: 'Solo RSS', feedUrl: 'https://solo.example/rss' }] },
      hackernews: { top: false, best: { min_score: 250, limit: 5 }, min_score: 100 },
      reddit: { subreddits: { list: ['netsec'] }, users: [] },
      github: { repos: ['acme/widget'] },
    })

    expect(result.sources.map((s) => s.name).sort()).toEqual([
      'GitHub releases: acme/widget',
      'Hacker News (Best)',
      'Solo RSS',
      'r/netsec',
    ])
    const best = result.sources.find((s) => s.name === 'Hacker News (Best)')
    expect(best?.meta).toMatchObject({ list: 'best', minScore: 250, limit: 5 })
    expect(result.skipped).toEqual(
      expect.arrayContaining([{ label: 'sources.hackernews.top', reason: 'disabled (enabled: false)' }]),
    )
  })

  it('handles empty twitter sections and rejects invalid configs', () => {
    const emptyTwitter = importHorizonConfig({ sources: { twitter: [] } })
    expect(emptyTwitter.sources).toEqual([])
    expect(emptyTwitter.warnings[0]).toContain('omni-recipe')
    expect(emptyTwitter.skipped).toEqual([
      { label: 'sources.twitter', reason: 'requires omni-recipe authenticated channel' },
    ])

    expect(() => importHorizonConfig('{not json')).toThrow(/Invalid Horizon config JSON/)
    expect(() => importHorizonConfig('[]')).toThrow(/must be a JSON object/)
    expect(() => importHorizonConfig({})).toThrow(/missing "sources" object/)
    expect(() => importHorizonConfig(null as unknown as string)).toThrow()
  })

  it('is exposed through unified importSources', () => {
    const result = importSources({ format: 'horizon', content: HORIZON_EXAMPLE })
    expect(result.format).toBe('horizon')
    expect(result.sources.length).toBeGreaterThan(10)
    expect(() => importSources({ format: 'horizon' })).toThrow(/content is required/)
  })

  it('produces deterministic sourceIds independent of JSON key order', () => {
    const a = importHorizonConfig(HORIZON_EXAMPLE)
    const reordered = {
      sources: {
        twitter: HORIZON_EXAMPLE.sources.twitter,
        telegram: HORIZON_EXAMPLE.sources.telegram,
        reddit: HORIZON_EXAMPLE.sources.reddit,
        hackernews: HORIZON_EXAMPLE.sources.hackernews,
        github: HORIZON_EXAMPLE.sources.github,
        rss: HORIZON_EXAMPLE.sources.rss,
      },
      output: HORIZON_EXAMPLE.output,
      app: HORIZON_EXAMPLE.app,
    }
    const b = importHorizonConfig(reordered)
    const idByName = (r: typeof a) => Object.fromEntries(r.sources.map((s) => [s.name, s.sourceId]))
    expect(idByName(b)).toEqual(idByName(a))
  })
})

import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_CLUSTERING_SYSTEM_PROMPT,
  applyAntiOverMergeGuard,
  classifySignalAngles,
  clusterSignalsWithLlm,
  normalizeCanonicalUrl,
  runIntelligenceLlmPipeline,
  scoreClustersWithLlm,
  validateMergeGroup,
  type ClusterableSignal,
  type LlmClientConfig,
} from './llm-cluster.ts'

function makeOpenAiResponse(
  content: unknown,
  usage = { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
  status = 200,
): Response {
  const body =
    status >= 200 && status < 300
      ? JSON.stringify({
          choices: [
            {
              message: {
                content: typeof content === 'string' ? content : JSON.stringify(content),
              },
            },
          ],
          usage,
        })
      : JSON.stringify({ error: { message: `HTTP ${status}` } })
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const OPENWRT_EN: ClusterableSignal = {
  signalId: 'hackernews:story:51006467',
  sourceId: 'hn-feed',
  title: 'OpenWrt 25.12.7 fixes critical vulnerability',
  bodyText: '',
  canonicalUrl: 'https://lwn.net/Articles/1115634/',
  publishedAt: '2026-12-22T01:00:00Z',
  ingestedAt: '2026-12-22T02:00:00Z',
}

const OPENWRT_ZH: ClusterableSignal = {
  signalId: 'telegram:zaihuapd:45939',
  sourceId: 'telegram:zaihuapd',
  title: 'OpenWrt 发布 25.12.7，修复存在 13 年的 uhttpd 未登录 root 命令执行漏洞',
  bodyText:
    'OpenWrt 本周发布 25.12.7，修复 uhttpd 中 CVSS 评分 9.8 的漏洞。能访问路由器网页界面的人无需登录即可以 root 身份执行命令。',
  canonicalUrl: 'https://thehackernews.com/2026/12/openwrt-patches-13-year-old-router-web.html',
  publishedAt: '2026-12-22T00:00:00Z',
  ingestedAt: '2026-12-22T02:00:00Z',
}

const CLAUDE_DATA_RETENTION: ClusterableSignal = {
  signalId: 'hackernews:story:51009951',
  sourceId: 'hn-feed',
  title: 'Claude Opus 5.6 requires data retention by default',
  bodyText: '',
  canonicalUrl: 'https://claude.com/changelog/claude-opus-5-6-data-retention',
  publishedAt: '2026-12-22T03:00:00Z',
  ingestedAt: '2026-12-22T04:00:00Z',
}

const CLAUDE_RELEASE_ROUNDUP: ClusterableSignal = {
  signalId: 'rss:simonwillison.net_atom_everything_:c4be88a329f7690a',
  sourceId: 'rss:simon-willison',
  title: 'Claude 5.6 Sonnet and Opus, provided Anthropic will let them work for you',
  bodyText:
    '<p>Anthropic <a href="https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6">released two new models today</a>, presumably their last releases before Christmas. Claude Sonnet 5.6 and Claude Opus 5.6 are priced the same as their predecessors.</p>',
  canonicalUrl: 'https://simonwillison.net/2026/Dec/21/claude-5-6/',
  publishedAt: '2026-12-21T20:00:00Z',
  ingestedAt: '2026-12-22T04:00:00Z',
}

const LINUX_PUSH_1: ClusterableSignal = {
  signalId: 'github:event:30949763334',
  sourceId: 'github:torvalds/linux',
  title: 'torvalds pushed to torvalds/linux (master)',
  bodyText: '',
  canonicalUrl: 'https://github.com/torvalds/linux?utm_source=feed',
  publishedAt: '2026-12-21T18:00:00Z',
  ingestedAt: '2026-12-22T04:00:00Z',
}

const LINUX_PUSH_2: ClusterableSignal = {
  signalId: 'github:event:30941938481',
  sourceId: 'github:torvalds/linux',
  title: 'torvalds pushed to torvalds/linux (master)',
  bodyText: '',
  canonicalUrl: 'https://www.github.com/torvalds/linux/',
  publishedAt: '2026-12-21T16:00:00Z',
  ingestedAt: '2026-12-22T04:00:00Z',
}

describe('normalizeCanonicalUrl', () => {
  it('strips scheme, www, trailing slash, and tracking params while preserving meaningful query params', () => {
    expect(normalizeCanonicalUrl('https://www.github.com/torvalds/linux/?utm_source=rss&ref=home')).toBe(
      'github.com/torvalds/linux',
    )
    expect(normalizeCanonicalUrl('https://example.com/item?id=51010756&utm_campaign=x')).toBe(
      'example.com/item?id=51010756',
    )
    expect(normalizeCanonicalUrl('https://example.com/item?id=51002896')).not.toBe(
      normalizeCanonicalUrl('https://example.com/item?id=51010756'),
    )
  })
})

describe('graceful deterministic fallback', () => {
  it('falls back cleanly when llmConfig is omitted', async () => {
    const res = await runIntelligenceLlmPipeline([OPENWRT_EN, LINUX_PUSH_1, LINUX_PUSH_2])

    expect(res.mode).toBe('deterministic_fallback')
    expect(res.clusterMode).toBe('deterministic_fallback')
    expect(res.scoreMode).toBe('deterministic_fallback')
    expect(res.fallbackReason).toBe('missing_llm_config')
    expect(res.usage.llmCalls).toBe(0)
    expect(res.usage.totalTokens).toBe(0)
    // Exact canonical URL duplicates still fold deterministically
    expect(res.stats.urlDedupedCount).toBe(1)
    expect(res.stats.finalClusters).toBe(2)
    // OpenWrt critical vulnerability scores higher than routine git push
    expect(res.clusters[0].primary.signalId).toBe(OPENWRT_EN.signalId)
    expect(res.clusters[1].isNoise).toBe(true)
  })

  it('falls back cleanly when apiKey is empty or whitespace', async () => {
    const fetchMock = vi.fn()
    const res = await clusterSignalsWithLlm([OPENWRT_EN, OPENWRT_ZH], {
      llmConfig: {
        baseUrl: 'https://llm.example.test/v1',
        apiKey: '   ',
        model: 'test-model',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    })

    expect(res.mode).toBe('deterministic_fallback')
    expect(res.fallbackReason).toBe('missing_api_key')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(res.clusters).toHaveLength(2)
  })

  it('falls back cleanly on HTTP 500 without throwing', async () => {
    const fetchMock = vi.fn(async () => makeOpenAiResponse({}, undefined, 500))
    const llmConfig: LlmClientConfig = {
      baseUrl: 'https://llm.example.test/v1',
      apiKey: 'test-secret',
      model: 'test-model',
      fetchImpl: fetchMock as unknown as typeof fetch,
    }

    const res = await runIntelligenceLlmPipeline([OPENWRT_EN, CLAUDE_DATA_RETENTION], { llmConfig })
    expect(res.mode).toBe('deterministic_fallback')
    expect(res.fallbackReason).toBe('llm_http_500')
    expect(res.clusters).toHaveLength(2)
    expect(res.clusters.every((c) => c.scoreSource === 'deterministic_fallback')).toBe(true)
  })

  it('falls back cleanly on malformed JSON content from LLM', async () => {
    const fetchMock = vi.fn(async () => makeOpenAiResponse('not valid json { broken'))
    const res = await clusterSignalsWithLlm([OPENWRT_EN, OPENWRT_ZH], {
      llmConfig: {
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'test-secret',
        model: 'test-model',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    })

    expect(res.mode).toBe('deterministic_fallback')
    expect(res.fallbackReason).toBe('llm_json_parse_error')
    expect(res.clusters).toHaveLength(2)
  })

  it('throws when fallbackOnError is explicitly false', async () => {
    const fetchMock = vi.fn(async () => makeOpenAiResponse({}, undefined, 500))
    await expect(
      clusterSignalsWithLlm([OPENWRT_EN, OPENWRT_ZH], {
        fallbackOnError: false,
        llmConfig: {
          baseUrl: 'https://llm.example.test/v1',
          apiKey: 'test-secret',
          model: 'test-model',
          fetchImpl: fetchMock as unknown as typeof fetch,
        },
      }),
    ).rejects.toThrow(/HTTP 500/)
  })
})

describe('semantic clustering & cross-lingual OpenWrt 25.12.7 merge', () => {
  it('embeds explicit anti-over-merge and cross-lingual rules in default prompt', () => {
    expect(DEFAULT_CLUSTERING_SYSTEM_PROMPT).toMatch(/EXACT SAME/i)
    expect(DEFAULT_CLUSTERING_SYSTEM_PROMPT).toMatch(/cross-lingual/i)
    expect(DEFAULT_CLUSTERING_SYSTEM_PROMPT).toMatch(/data[- ]retention/i)
    expect(DEFAULT_CLUSTERING_SYSTEM_PROMPT).toMatch(/STRICTLY FORBID/i)
  })

  it('preserves cross-lingual EN/ZH OpenWrt 25.12.7 merge and pre-folds exact URL duplicates', async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      capturedBodies.push(body)
      // Representatives sent to LLM: [0]=OPENWRT_EN, [1]=OPENWRT_ZH, [2]=LINUX_PUSH_1 (LINUX_PUSH_2 pre-folded)
      return makeOpenAiResponse(
        { groups: [[0, 1]] },
        { prompt_tokens: 410, completion_tokens: 18, total_tokens: 428 },
      )
    })

    const res = await clusterSignalsWithLlm([OPENWRT_EN, OPENWRT_ZH, LINUX_PUSH_1, LINUX_PUSH_2], {
      llmConfig: {
        baseUrl: 'https://llm.example.test/v1/',
        apiKey: 'test-key',
        model: 'group/sgt-shift',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    })

    expect(res.mode).toBe('llm')
    expect(res.fallbackReason).toBeNull()
    expect(res.urlDedupedCount).toBe(1)
    expect(res.uniqueSignalsSentToLlm).toBe(3)
    expect(res.semanticMergedCount).toBe(1)
    expect(res.vetoedMerges).toEqual([])
    expect(res.clusters).toHaveLength(2)
    expect(res.usage.llmCalls).toBe(1)
    expect(res.usage.promptTokens).toBe(410)
    expect(res.usage.completionTokens).toBe(18)
    expect(res.usage.totalTokens).toBe(428)

    const openwrtCluster = res.clusters.find((c) =>
      c.signals.some((s) => s.signalId === OPENWRT_EN.signalId),
    )
    expect(openwrtCluster).toBeDefined()
    expect(openwrtCluster!.signals.map((s) => s.signalId).sort()).toEqual([
      OPENWRT_EN.signalId,
      OPENWRT_ZH.signalId,
    ])
    expect(openwrtCluster!.mergeMethod).toBe('llm_semantic')
    expect(openwrtCluster!.attribution.echoCount).toBe(1)
    // Earliest signal among non-official domains is OPENWRT_ZH
    expect(openwrtCluster!.primary.signalId).toBe(OPENWRT_ZH.signalId)
    // Open-pool bridging stays neutral 1.0
    expect(openwrtCluster!.bridging.status).toBe('neutral_undeclared')
    expect(openwrtCluster!.bridging.multiplier).toBe(1.0)

    const linuxCluster = res.clusters.find((c) =>
      c.signals.some((s) => s.signalId === LINUX_PUSH_1.signalId),
    )
    expect(linuxCluster!.signals).toHaveLength(2)
    expect(linuxCluster!.mergeMethod).toBe('canonical_url')
    expect(linuxCluster!.attribution.reason).toBe('official_domain')
    expect(capturedBodies[0].temperature).toBe(0)
  })
})

describe('deterministic anti-over-merge guardrail', () => {
  it('classifies Claude data-retention controversy vs Simon Willison release roundup distinctly', () => {
    expect(classifySignalAngles(CLAUDE_DATA_RETENTION)).toContain('focused_policy_controversy')
    expect(classifySignalAngles(CLAUDE_RELEASE_ROUNDUP)).toContain('broad_release_roundup')
    expect(classifySignalAngles(OPENWRT_EN)).not.toContain('focused_policy_controversy')
    expect(classifySignalAngles(OPENWRT_ZH)).not.toContain('focused_policy_controversy')
  })

  it('vetoes Claude 5.6 data-retention + release roundup merge even when a mocked LLM proposes it', async () => {
    const fetchMock = vi.fn(async () =>
      makeOpenAiResponse(
        // Mocked LLM attempts BOTH the valid OpenWrt merge [0, 1] AND the forbidden Claude over-merge [2, 3]
        { groups: [[0, 1], [2, 3]] },
        { prompt_tokens: 500, completion_tokens: 25, total_tokens: 525 },
      ),
    )

    const res = await clusterSignalsWithLlm(
      [OPENWRT_EN, OPENWRT_ZH, CLAUDE_DATA_RETENTION, CLAUDE_RELEASE_ROUNDUP],
      {
        llmConfig: {
          baseUrl: 'https://llm.example.test/v1',
          apiKey: 'test-key',
          model: 'test-model',
          fetchImpl: fetchMock as unknown as typeof fetch,
        },
      },
    )

    expect(res.mode).toBe('llm')
    // OpenWrt stays merged (1 cluster), Claude data-retention & roundup are split into 2 clusters => 3 total
    expect(res.clusters).toHaveLength(3)
    expect(res.vetoedMerges).toHaveLength(1)
    expect(res.vetoedMerges[0].signalIds).toEqual([
      CLAUDE_DATA_RETENTION.signalId,
      CLAUDE_RELEASE_ROUNDUP.signalId,
    ])
    expect(res.vetoedMerges[0].reason).toBe('focused_policy_vs_release_roundup')

    const retentionCluster = res.clusters.find((c) =>
      c.signals.some((s) => s.signalId === CLAUDE_DATA_RETENTION.signalId),
    )
    const roundupCluster = res.clusters.find((c) =>
      c.signals.some((s) => s.signalId === CLAUDE_RELEASE_ROUNDUP.signalId),
    )
    expect(retentionCluster!.signals).toHaveLength(1)
    expect(roundupCluster!.signals).toHaveLength(1)
    expect(retentionCluster!.clusterId).not.toBe(roundupCluster!.clusterId)
  })

  it('splits a 3-way group cleanly while keeping the valid pair intact', () => {
    const validation = validateMergeGroup([OPENWRT_EN, OPENWRT_ZH, CLAUDE_DATA_RETENTION])
    expect(validation.allowed).toBe(false)
    expect(validation.subgroups).toHaveLength(2)
    expect(validation.subgroups[0].map((s) => s.signalId)).toEqual([
      OPENWRT_EN.signalId,
      OPENWRT_ZH.signalId,
    ])
    expect(validation.subgroups[1].map((s) => s.signalId)).toEqual([CLAUDE_DATA_RETENTION.signalId])
    expect(validation.vetoedMerges.length).toBeGreaterThanOrEqual(1)
  })

  it('allows merging two cross-lingual reports of the same privacy/data-retention controversy', () => {
    const zhRetention: ClusterableSignal = {
      signalId: 'telegram:zh:999',
      sourceId: 'telegram:tech',
      title: 'Claude Opus 5.6 默认开启数据保留引发隐私争议',
      canonicalUrl: 'https://news.example.cn/claude-data-retention',
      publishedAt: '2026-12-22T03:30:00Z',
      ingestedAt: '2026-12-22T04:00:00Z',
    }
    const validation = validateMergeGroup([CLAUDE_DATA_RETENTION, zhRetention])
    expect(validation.allowed).toBe(true)
    expect(validation.subgroups).toHaveLength(1)
    expect(validation.vetoedMerges).toEqual([])
  })

  it('vetoes Ask HN discussion threads and benchmark quote posts from merging into release roundups', () => {
    const askHn: ClusterableSignal = {
      signalId: 'hn:ask:51010756',
      sourceId: 'hn-feed',
      title: 'Ask HN: Are you going to stop using Claude at work?',
      canonicalUrl: 'https://example.org/item?id=51010756',
    }
    const benchmarkQuote: ClusterableSignal = {
      signalId: 'rss:quote:7702',
      sourceId: 'rss:simon-willison',
      title: 'Quoting Artificial Analysis',
      bodyText: 'Opus 5.6 takes #1 on the Artificial Analysis Intelligence Index.',
      canonicalUrl: 'https://simonwillison.net/2026/Dec/21/artificial-analysis/',
    }

    const res = applyAntiOverMergeGuard([
      [askHn, CLAUDE_RELEASE_ROUNDUP],
      [benchmarkQuote, CLAUDE_RELEASE_ROUNDUP],
    ])
    expect(res.groups).toHaveLength(4)
    expect(res.vetoedMerges).toHaveLength(2)
    expect(res.vetoedMerges.map((v) => v.reason)).toEqual([
      'discussion_thread_vs_news',
      'focused_opinion_vs_release_roundup',
    ])
  })

  it('permits merging when canonical URLs are identical regardless of framing', () => {
    const altTitleSameUrl: ClusterableSignal = {
      ...CLAUDE_RELEASE_ROUNDUP,
      signalId: 'mirror:1',
      title: 'Claude Opus 5.6 data retention discussion',
    }
    const validation = validateMergeGroup([CLAUDE_RELEASE_ROUNDUP, altTitleSameUrl])
    expect(validation.allowed).toBe(true)
    expect(validation.vetoedMerges).toEqual([])
  })
})

describe('batched relevance scoring, concurrency & token accounting', () => {
  it('batches clusters, enforces max concurrency, and aggregates exact token usage', async () => {
    const signals: ClusterableSignal[] = Array.from({ length: 25 }, (_, i) => ({
      signalId: `sig-${i}`,
      sourceId: `src-${i % 3}`,
      title: `Technical Event #${i}: Release notes and benchmark`,
      bodyText: `Details for event ${i}`,
      canonicalUrl: `https://example.org/events/${i}`,
      publishedAt: '2026-12-22T00:00:00Z',
      ingestedAt: '2026-12-22T01:00:00Z',
    }))

    const clusterRes = await clusterSignalsWithLlm(signals) // deterministic singletons (25 clusters)
    expect(clusterRes.clusters).toHaveLength(25)

    let inFlight = 0
    let maxInFlight = 0
    let callNum = 0

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const myCall = ++callNum
      await new Promise((r) => setTimeout(r, 15))
      inFlight -= 1

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        temperature: number
        messages: Array<{ role: string; content: string }>
      }
      expect(body.temperature).toBe(0)
      const userMsg = body.messages[1].content
      const indices = [...userMsg.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]))

      return makeOpenAiResponse(
        {
          items: indices.map((idx) => ({
            idx,
            score: idx % 2 === 0 ? 8.2 : 4.5,
            is_noise: idx % 2 !== 0,
            category: 'tech-news',
            reason: `batch-${myCall}-item-${idx}`,
          })),
        },
        {
          prompt_tokens: 100 * indices.length,
          completion_tokens: 20 * indices.length,
          total_tokens: 120 * indices.length,
        },
      )
    })

    const scoreRes = await scoreClustersWithLlm(clusterRes.clusters, {
      batchSize: 10,
      concurrency: 2,
      llmConfig: {
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'test-key',
        model: 'group/sgt-shift',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    })

    expect(scoreRes.mode).toBe('llm')
    expect(scoreRes.fallbackReason).toBeNull()
    expect(scoreRes.clusters).toHaveLength(25)
    // 25 items / batchSize 10 => 3 batches (10, 10, 5)
    expect(scoreRes.usage.llmCalls).toBe(3)
    expect(scoreRes.usage.promptTokens).toBe(2500)
    expect(scoreRes.usage.completionTokens).toBe(500)
    expect(scoreRes.usage.totalTokens).toBe(3000)
    expect(scoreRes.usage.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(maxInFlight).toBeLessThanOrEqual(2)
    expect(maxInFlight).toBe(2)

    expect(scoreRes.clusters[0].llmScore).toBe(8.2)
    expect(scoreRes.clusters[0].isNoise).toBe(false)
    expect(scoreRes.clusters[1].llmScore).toBe(4.5)
    expect(scoreRes.clusters[1].isNoise).toBe(true)
  })

  it('runs unified runIntelligenceLlmPipeline end-to-end with combined token telemetry and ranking', async () => {
    let call = 0
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      call += 1
      if (call === 1) {
        // Clustering call: proposes valid OpenWrt merge [0, 1] + forbidden Claude merge [2, 3]
        return makeOpenAiResponse(
          { groups: [[0, 1], [2, 3]] },
          { prompt_tokens: 600, completion_tokens: 30, total_tokens: 630 },
        )
      }
      // Scoring call over the 3 post-guard clusters
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>
      }
      const indices = [...body.messages[1].content.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]))
      return makeOpenAiResponse(
        {
          items: indices.map((idx) => ({
            idx,
            score: idx === 0 ? 8.8 : idx === 1 ? 7.6 : 8.4,
            is_noise: false,
            category: 'tech-news',
            reason: `scored-${idx}`,
          })),
        },
        { prompt_tokens: 450, completion_tokens: 90, total_tokens: 540 },
      )
    })

    const pipeline = await runIntelligenceLlmPipeline(
      [OPENWRT_EN, OPENWRT_ZH, CLAUDE_DATA_RETENTION, CLAUDE_RELEASE_ROUNDUP],
      {
        llmConfig: {
          baseUrl: 'https://llm.example.test/v1',
          apiKey: 'test-key',
          model: 'group/sgt-shift',
          fetchImpl: fetchMock as unknown as typeof fetch,
        },
        batchSize: 10,
        concurrency: 4,
        relevanceThreshold: 7.0,
      },
    )

    expect(pipeline.mode).toBe('llm')
    expect(pipeline.fallbackReason).toBeNull()
    expect(pipeline.stats.inputSignals).toBe(4)
    expect(pipeline.stats.finalClusters).toBe(3)
    expect(pipeline.stats.vetoedMergeCount).toBe(1)
    expect(pipeline.stats.selectedCount).toBe(3)
    expect(pipeline.mergedGroups).toHaveLength(1)
    expect(pipeline.mergedGroups[0].signals.map((s) => s.signalId).sort()).toEqual([
      OPENWRT_EN.signalId,
      OPENWRT_ZH.signalId,
    ])
    expect(pipeline.usage.llmCalls).toBe(2)
    expect(pipeline.usage.promptTokens).toBe(1050)
    expect(pipeline.usage.completionTokens).toBe(120)
    expect(pipeline.usage.totalTokens).toBe(1170)
    // Sorted descending by finalScore
    expect(pipeline.clusters.map((c) => c.finalScore)).toEqual([8.8, 8.4, 7.6])
  })
})

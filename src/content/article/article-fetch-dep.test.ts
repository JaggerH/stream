import { describe, it, expect } from 'vitest'
import { makeArticleFetchDep, type ArticleFetchInvoker } from './article-fetch-dep.ts'
import type { InvokeResult } from '../../providers/executor.ts'

// makeArticleFetchDep 是 article 分支 `fetch` dep 的真实实现——把 `article-extract` 行一次
// invoke 的结果翻译成 `{ text?, ladder }`。这几条用例对应文档里的判据：
//  1) 两档都干净 decline（Defuddle 认不出正文结构、Firecrawl 没配/没跑）→ text 缺失但不抛错，
//     上层（extract.ts）落成「抓到了页面，但没有可用正文」——此时这句话是真的。
//  2) 有成员真的失败（如 Firecrawl 抛 rate_limited，miss 带 stack）→ 必须抛出真实原因，
//     不能被抹平成和情况 1 一样的"没有 text"，那会让限流被说成假话。
//  3) 正常取到正文不能回归。
const fakeInvoker = (invoke: ArticleFetchInvoker['invoke']): ArticleFetchInvoker => ({ invoke })

describe('makeArticleFetchDep', () => {
  it('两档都干净 decline → text 缺失、不抛错，并带 any-use 提示', async () => {
    const res: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: null, via: null,
      misses: [
        { member: 'article-defuddle', reason: 'declined (no result)' },
        { member: 'article-firecrawl', reason: 'declined (no result)' },
      ],
      timings: [],
    }
    const fetch = makeArticleFetchDep(fakeInvoker(async () => res))
    const got = await fetch('https://example.com/a')
    expect(got.text).toBeUndefined()
    expect(got.hint).toMatch(/any-use/)
    expect(got.hint).toContain('https://github.com/JaggerH/any-use')
  })

  // 付费降级档即使显式打开，额度耗尽（HTTP 402）也不能炸成未处理的 402——落成和本地
  // decline 一样的干净结果，并提示改用 any-use 抓登录/动态页。
  it('Firecrawl HTTP 402 额度耗尽 → 降级成干净 decline（不抛裸 402），并带 any-use 提示', async () => {
    const res: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: null, via: null,
      misses: [
        { member: 'article-defuddle', reason: 'declined (no result)' },
        {
          member: 'article-firecrawl',
          reason: '[firecrawl] HTTP 402 —— 限流或额度耗尽',
          stack: 'Error: [firecrawl] HTTP 402 —— 限流或额度耗尽\n    at x',
        },
      ],
      timings: [{ member: 'article-firecrawl', source: 'article-firecrawl', ms: 5, outcome: 'error' }],
    }
    const fetch = makeArticleFetchDep(fakeInvoker(async () => res))
    const got = await fetch('https://example.com/a')
    expect(got.text).toBeUndefined()
    expect(got.hint).toMatch(/any-use/)
    expect(got.hint).toContain('https://github.com/JaggerH/any-use')
    expect(got.ladder.rungs.map((r) => r.member)).toContain('article-firecrawl')
  })

  // 修复前：`fetch` 直接把 `won?.text` 原样返回，不看 misses 有没有真失败——Firecrawl 429
  // 限流被和"两档都 decline"共用同一句"没有可用正文"。这条用例在修复前是红的：
  // fetch() 会 resolve({ text: undefined, ... }) 而不是 reject。
  it('Firecrawl 抛 rate_limited（429，miss 带 stack）→ 抛出限流原因，不是"没有可用正文"', async () => {
    const res: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: null, via: null,
      misses: [
        { member: 'article-defuddle', reason: 'declined (no result)' },
        {
          member: 'article-firecrawl',
          reason: 'HTTP 429 —— 限流或额度耗尽',
          stack: 'Error: rate_limited\n    at x',
        },
      ],
      timings: [],
    }
    const fetch = makeArticleFetchDep(fakeInvoker(async () => res))
    await expect(fetch('https://example.com/a')).rejects.toThrow(/限流或额度耗尽/)
    await expect(fetch('https://example.com/a')).rejects.not.toThrow(/没有可用正文/)
  })

  it('默认排除付费 Firecrawl 成员；STREAM_ENABLE_FIRECRAWL_FALLBACK=1 才放行', async () => {
    const calls: Array<{ ref: string; opts?: { excludeMembers?: string[] } }> = []
    const fetch = makeArticleFetchDep({
      invoke: async (ref, _input, opts) => {
        calls.push({ ref, opts })
        return {
          strategy: 'sequential', provider: 'article-extract', value: null, via: null, misses: [], timings: [],
        }
      },
    })
    delete process.env.STREAM_ENABLE_FIRECRAWL_FALLBACK
    await fetch('https://example.com/a')
    expect(calls[0].opts?.excludeMembers).toEqual(['@streamapp/firecrawl/article-firecrawl'])
    process.env.STREAM_ENABLE_FIRECRAWL_FALLBACK = '1'
    try {
      await fetch('https://example.com/a')
      expect(calls[1].opts).toBeUndefined()
    } finally {
      delete process.env.STREAM_ENABLE_FIRECRAWL_FALLBACK
    }
  })

  it('取到正文 → 返回 text（不能回归）', async () => {
    const res: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: { text: '网页正文' }, via: 'article-defuddle',
      misses: [],
      timings: [],
    }
    const fetch = makeArticleFetchDep(fakeInvoker(async () => res))
    const got = await fetch('https://example.com/a')
    expect(got.text).toBe('网页正文')
  })

  // 成员带出的元数据发布时间（页面元数据里的 datePublished，已规范成 YYYY-MM-DD）原样透传；
  // 没带时结果里不出现这个字段——消费方靠「在不在」分辨认没认出。
  it('成员带 published → 透传；没带 → 字段不出现', async () => {
    const withDate: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: { text: '网页正文', published: '2026-09-28' }, via: 'article-defuddle',
      misses: [],
      timings: [],
    }
    const fetch = makeArticleFetchDep(fakeInvoker(async () => withDate))
    expect(await fetch('https://example.com/a')).toMatchObject({ text: '网页正文', published: '2026-09-28' })

    const noDate: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: { text: '网页正文' }, via: 'article-defuddle',
      misses: [],
      timings: [],
    }
    const fetch2 = makeArticleFetchDep(fakeInvoker(async () => noDate))
    const got2 = await fetch2('https://example.com/a')
    expect(got2.text).toBe('网页正文')
    expect('published' in got2).toBe(false)
  })

  it('梯子走法（ladder）原样带出——即便真失败也要带出走法（失败恰恰最需要它）', async () => {
    const res: InvokeResult = {
      strategy: 'sequential', provider: 'article-extract', value: null, via: null,
      misses: [{ member: 'article-firecrawl', reason: 'boom', stack: 'Error: boom' }],
      timings: [{ member: 'article-firecrawl', source: 'article-firecrawl', ms: 5, outcome: 'error' }],
    }
    const fetch = makeArticleFetchDep(fakeInvoker(async () => res))
    try {
      await fetch('https://example.com/a')
      throw new Error('应该抛错但没抛')
    } catch (e) {
      expect((e as { ladder?: unknown }).ladder).toEqual({
        via: null,
        rungs: [{ member: 'article-firecrawl', source: 'article-firecrawl', ms: 5, outcome: 'error', reason: 'boom' }],
      })
    }
  })
})

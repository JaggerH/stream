// src/content/article/article-fetch-dep.ts
//
// article 分支转成文字的 `fetch` dep：把 `article-extract` 能力行一次 invoke 的结果，翻译成
// `ExtractConverterDeps.article.fetch` 的 `{ text? , hint? , ladder }` 契约。单独抽出来（而不是留在
// bootstrap() 的闭包里）是因为要守住的判据值得一份自己的测试——bootstrap() 太重，起不起得来
// 跟这个判据对不对没关系（同款理由见 `../images/parse-ocr-dep.ts`）。
//
// 判据：
//   1) 本地抽取器 decline（抽不出正文 / 空壳 / 被 boilerplate guard 拒绝）且没有真失败 →
//      干净的「没有可用正文」decline，带一条 any-use 提示；不抛错。
//   2) 付费降级档（Firecrawl）默认关闭；即使显式打开后回 HTTP 402 / 额度耗尽，也降级成同样
//      的干净 decline，绝不把裸 402 抛给调用方。
//   3) 其他真失败（如 429 限流、传输错误）仍抛 `LadderError`，把 member+reason 带出去，不能被
//      悄悄吞成"没有正文"。
import type { InvokeResult } from '../../providers/executor.ts'
import { ladderTrace, LadderError, realFailureReason, type LadderTrace } from '../../providers/ladder-trace.ts'

/** `providerExecutor` 用得到的那一小片接口——不依赖它的完整类型，测试给个假的就行。 */
export interface ArticleFetchInvoker {
  invoke(ref: string, input: unknown, opts?: { excludeMembers?: string[] }): Promise<InvokeResult | null>
}

export interface ArticleFetchResult {
  text?: string
  title?: string
  author?: string
  published?: string
  canonicalUrl?: string
  metrics?: Record<string, number | undefined>
  communityNote?: string
  hasArticle?: boolean
  hint?: string
  ladder: LadderTrace
}

/** 所有 decline 路径都给调用方的下一步提示：登录墙 / 动态页 / 反爬页不在本地抽取器的能力内。 */
export const ARTICLE_DECLINE_HINT =
  '如需读取付费墙、需登录、动态渲染或反爬页面，请改用 any-use（https://github.com/JaggerH/any-use）浏览器抓取后再提取正文。'

/** 付费降级档的源 id；默认从行成员里排除，只有 `STREAM_ENABLE_FIRECRAWL_FALLBACK=1` 才放行。 */
const PAID_FALLBACK_MEMBER = '@streamapp/firecrawl/article-firecrawl'

/** 付费降级档 opt-in 开关（默认 OFF）——存量库里即使还写着 Firecrawl 成员，也按这个开关在
 *  调用点排除，避免旧 DB 继续悄悄烧额度 / 回 402。 */
export function firecrawlFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STREAM_ENABLE_FIRECRAWL_FALLBACK === '1'
}

/** Firecrawl 的 402 / credits 耗尽文案（`[firecrawl] HTTP 402 —— 限流或额度耗尽` 等）。 */
const QUOTA_EXHAUSTED_RE = /\bHTTP\s*402\b|\b402\b(?!\d)|quota exhausted|out of credits|credits? exhausted/i

/** `article-extract` 行 → article 分支的 `fetch` dep。全员干净 decline → 返回带
 *  `hint` 的 `{ text: undefined, ladder }`，上层落成「抓到了页面，但没有可用正文」；
 *  有成员真的失败（402 配额耗尽除外）→ 抛 `LadderError`，把 member+reason 带出去。 */
export function makeArticleFetchDep(executor: ArticleFetchInvoker): (url: string) => Promise<ArticleFetchResult> {
  return async (url) => {
    const res = await executor.invoke(
      'article-extract',
      url,
      firecrawlFallbackEnabled() ? undefined : { excludeMembers: [PAID_FALLBACK_MEMBER] },
    )
    const ladder = ladderTrace(res ?? null)
    const seq = res && res.strategy === 'sequential' ? res : null
    const won = seq?.value as { text?: string; published?: string } | null
    if (!won?.text) {
      const misses = seq?.misses ?? []
      const failures = misses.filter((m) => m.stack !== undefined)
      const quotaOnly = failures.length > 0 && failures.every((m) => QUOTA_EXHAUSTED_RE.test(`${m.reason}\n${m.stack ?? ''}`))
      if (failures.length > 0 && !quotaOnly) {
        const reason = realFailureReason(misses)
        if (reason) throw new LadderError(`article-extract: ${reason}`, ladder)
      }
      return {
        ...(won?.published ? { published: won.published } : {}),
        ladder,
        hint: quotaOnly
          ? `${ARTICLE_DECLINE_HINT}（付费降级档额度已耗尽，未返回正文）`
          : ARTICLE_DECLINE_HINT,
      }
    }
    return { text: won.text, ...(won.published ? { published: won.published } : {}), ladder }
  }
}

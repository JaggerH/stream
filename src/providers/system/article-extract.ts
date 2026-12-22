import type { ProviderMemberRef } from '../../store/types.ts'
import type { SystemIdentity } from './types.ts'

/** 网页 → 正文 markdown-lite（段落断行 + `![alt](url)` 图片标记）。**成员是一条成本阶梯**：
 *  裸 HTTP 的本地抽取器（@mozilla/readability on linkedom）在前（快、免费、不出境），
 *  付费的跑 JS 降级档默认关闭，只有显式设置 `STREAM_ENABLE_FIRECRAWL_FALLBACK=1` 才追加。
 *  extract 的 article 分支打它。
 *
 *  为什么另立一行而不往 fetch-url 上加成员：那条行的合同是 FetchUrlResult（媒体导向），
 *  把正文抽取器混进去会让它的合同自相矛盾。
 *
 *  **`serveKeys:['article']` + `fallback:false`**（而不是兜底）：它**按行名直接调**（extract 的
 *  article 分支），不参与按域名的声明匹配。当兜底行会让它混进 `content.enrich` 的分发候选——
 *  那条调用点问的是「这个域名该用哪个富化 Provider」，不是同一个问题。 */
const LOCAL_MEMBER: ProviderMemberRef = { source: '@streamapp/builtin/article-defuddle', params: { url: '$input' } }
const PAID_MEMBER: ProviderMemberRef = { source: '@streamapp/firecrawl/article-firecrawl', params: { url: '$input' } }

/** 付费 Firecrawl 降级档是 opt-in：默认 OFF，避免 402 额度耗尽 / 内容出境成为默认路径。 */
function firecrawlFallbackEnabled(): boolean {
  return process.env.STREAM_ENABLE_FIRECRAWL_FALLBACK === '1'
}

export const articleExtract: SystemIdentity = {
  id: 'article-extract',
  category: 'transform',
  serveKeys: ['article'],
  fallback: false,
  strategy: 'sequential',
  contract: { members: '{ text }（text 即 markdown；空/空壳视同 decline，把机会让给下一个成员）' },
  defaultLabel: '网页正文抽取',
  defaultDescription: '网页 URL → 正文 markdown（本地纯 Node 抽取；付费降级档需显式开启）',
  // 成员顺序**就是**成本阶梯：裸 HTTP、不出境、免费的在前；跑 JS、把 URL 发给第三方、
  // 烧额度的在后（默认不挂，`STREAM_ENABLE_FIRECRAWL_FALLBACK=1` 才挂）。
  // getter 而不是常量：测试/运行期改环境变量后下一次读身份就能反映真实开关。
  get defaultMembers(): ProviderMemberRef[] {
    return firecrawlFallbackEnabled() ? [LOCAL_MEMBER, PAID_MEMBER] : [LOCAL_MEMBER]
  },
}

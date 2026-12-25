// src/conversions/converters/parse.ts
//
// OCR / 文档解析（MinerU）作为一种 conversion。重构前这条链路自带一整套队列 + 状态机
// （src/docparse/service.ts）；现在它只剩「怎么跑一次」——排队/去重/取消/计时全归 ConversionRunner。
import type { Media } from '../../content/types.ts'
import type { SourceBytes } from '../../docparse/media.ts'
import type { LadderTrace } from '../../providers/ladder-trace.ts'
import { ocrArticleImages, type OcrImagesDeps } from '../../content/images/ocr-images.ts'
import type { ExtractBranchRunner } from './extract.ts'

/** 多图 gallery 一次最多识别多少张。再往上会吃光 ocrArticleImages 的总预算（60s）并把后头的
 *  图全标「总超时」，还白烧 token——设上限让「超出」变成一条可见标记，而不是整批拖垮。 */
const MAX_OCR_IMAGES = 9

/** 判断异常是否属于过期图床 / 拉图失败（403/404/410 等）。 */
function isExpiredImageFetchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /\b(?:403|404|410)\b|forbidden|not found|gone|expired|取不到图片/i.test(msg)
}

/** 多图 OCR 跑完后是否全部因图床过期 / 拉图失败而无一成功。 */
function allImagesFailedToFetch(recognized: number, unrecognized: number, markdown: string): boolean {
  if (recognized > 0 || unrecognized <= 0) return false
  return /\[未识别：[^\]]*(?:取不到图片|\b(?:403|404|410)\b|forbidden|not found|gone|expired)/i.test(markdown)
}

export interface ParseConverterDeps {
  /** item 上**所有**图片的 URL（第一张在前）；空数组 = 没有图。单图/无图路径仍走
   *  `resolveSource`（保持 ladder 与 fetch/ocr 分段的现状）。 */
  resolveImages: (media: Media[] | undefined) => string[]
  /** 逐图 OCR 管线（与 article 分支同款：并发、超时、按图缓存、失败标记）。多图才用它。 */
  ocrImages: (signal?: AbortSignal) => OcrImagesDeps
  /** 把 item 的 media 解析成可解析的字节（图片 / 取回的 PDF）；null = 没有可解析的东西。 */
  resolveSource: (media: Media[] | undefined) => Promise<SourceBytes | null>
  /** 走 parse 能力行的梯子出 markdown，并带回**是谁干的**（`ladder`）。失败时抛 `LadderError`，
   *  让走法在失败那条路上也留得住。 */
  parse: (bytes: Uint8Array, mime: string, itemId: string, signal?: AbortSignal) => Promise<{ markdown: string; ladder: LadderTrace }>
  /** 后端配没配。 */
  available: () => boolean
  /** 可选过期图床回退：原图 403/404/410 或取不到字节时，按 `ctx.options.url` 重拉一次新鲜 media
   *  列表（单次 run 最多调用 1 次，严禁循环重试）。缺席或失败时原样保留原错误/标记。 */
  refreshMediaByUrl?: (url: string, signal?: AbortSignal) => Promise<Media[] | null>
}

export function makeParseConverter(deps: ParseConverterDeps): ExtractBranchRunner {
  return {
    stages: ['fetch', 'ocr'],
    available: deps.available,
    async run(ctx) {
      if (!deps.available()) {
        return { ok: false, error: { code: 'branch_unavailable', message: 'OCR 未配置' } }
      }
      const media = ctx.options.media as Media[] | undefined
      const pageUrl = typeof ctx.options.url === 'string' && ctx.options.url.trim() ? ctx.options.url.trim() : undefined
      let refreshedOnce = false
      const tryRefreshOnce = async (): Promise<Media[] | null> => {
        if (refreshedOnce || !deps.refreshMediaByUrl || !pageUrl) return null
        refreshedOnce = true
        try {
          const fresh = await deps.refreshMediaByUrl(pageUrl, ctx.signal)
          return Array.isArray(fresh) && fresh.length > 0 ? fresh : null
        } catch {
          return null
        }
      }
      const runMulti = async (imgs: string[]) => {
        const shown = imgs.slice(0, MAX_OCR_IMAGES)
        const markdown = shown.map((url, i) => `![图 ${i + 1}](${url})`).join('\n')
        const over = imgs.length - shown.length
        const result = await ocrArticleImages(markdown, deps.ocrImages(ctx.signal))
        const overNote = over > 0
          ? `\n\n[未识别：共 ${imgs.length} 张图，超出上限 ${MAX_OCR_IMAGES} 张，其余未识别]\n`
          : ''
        return { result, markdownWithOver: result.markdown + overNote }
      }

      const images = deps.resolveImages(media)
      // 多图 = 一个**集合**：逐图并发识别（上限 MAX_OCR_IMAGES），任何单图失败都不拖垮整批
      // （标 `[未识别：…]` 留在正文里，和 article 分支同一个纪律）。ladder 不进信封——每张图
      // 各有各的走法，一个信封装不下；要查谁干的看 DebugBox 的 recipe 频道。
      if (images.length > 1) {
        const markdown = await ctx.stage('ocr', async () => {
          const first = await runMulti(images)
          if (allImagesFailedToFetch(first.result.recognized, first.result.unrecognized, first.result.markdown)) {
            const freshMedia = await tryRefreshOnce()
            const freshImages = freshMedia ? deps.resolveImages(freshMedia) : []
            if (freshImages.length > 0) {
              const retried = await runMulti(freshImages)
              return retried.markdownWithOver
            }
          }
          return first.markdownWithOver
        })
        return { ok: true, result: { markdown } }
      }

      let freshMultiImages: string[] | null = null
      const src = await ctx.stage('fetch', async () => {
        try {
          const initial = await deps.resolveSource(media)
          if (initial) return initial
          // 生产 safeFetchResponse 对 403/404/410 返回 null；有图但取不到字节时按过期图床回退一次。
          if (images.length > 0) {
            const freshMedia = await tryRefreshOnce()
            if (freshMedia) {
              const freshImgs = deps.resolveImages(freshMedia)
              if (freshImgs.length > 1) {
                freshMultiImages = freshImgs
                return null
              }
              return await deps.resolveSource(freshMedia)
            }
          }
          return null
        } catch (err) {
          if (!isExpiredImageFetchError(err)) throw err
          const freshMedia = await tryRefreshOnce()
          if (!freshMedia) throw err
          const freshImgs = deps.resolveImages(freshMedia)
          if (freshImgs.length > 1) {
            freshMultiImages = freshImgs
            return null
          }
          return await deps.resolveSource(freshMedia)
        }
      })
      if (freshMultiImages) {
        const markdown = await ctx.stage('ocr', async () => (await runMulti(freshMultiImages!)).markdownWithOver)
        return { ok: true, result: { markdown } }
      }
      if (!src) return { ok: false, error: { code: 'no_source', message: 'no parseable source' } }
      const res = await ctx.stage('ocr', () => deps.parse(src.bytes, src.mime, ctx.itemId, ctx.signal))
      return { ok: true, result: { markdown: res.markdown }, ladder: res.ladder }
    },
  }
}

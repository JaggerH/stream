/** parse 梯子里 MinerU 那个成员的 source 名（`packages/builtin/manifests.yaml` 的 `ocr-mineru`）。 */
export const OCR_MINERU_SOURCE = 'ocr-mineru'
/** parse 梯子里视觉模型成员的 source 名（`packages/builtin/manifests.yaml` 的 `ocr-vlm`）。 */
export const OCR_VLM_SOURCE = 'ocr-vlm'

/** 系统行的默认成员写的是带命名空间的 `@streamapp/builtin/ocr-mineru`（`src/providers/system/parse.ts`），
 *  存量库里还留着短名 `ocr-mineru`——两种写法都是同一个成员。只认短名的后果：命名空间那份被当成
 *  「用户自己加的成员」，梯子在 mineru 缺席时照亮，按钮亮着、一按就 503。 */
export const isOcrMineruSource = (s: string): boolean =>
  s === OCR_MINERU_SOURCE || s === `@streamapp/builtin/${OCR_MINERU_SOURCE}`

const isOcrVlmSource = (s: string): boolean =>
  s === OCR_VLM_SOURCE || s === `@streamapp/builtin/${OCR_VLM_SOURCE}`

/** 列出 `parse` 梯子上所有指向 MinerU 成员的寻址键（`name ?? source`）。
 *  当宿主机未安装/未配置 MinerU 时，调用方把这份名单交给 `ProviderExecutor.invoke(..., { excludeMembers })`，
 *  连探针都不会打到 `ocr-mineru` 上，避免空转与健康账污染。 */
export function mineruMemberNames(members: ReadonlyArray<Record<string, unknown>>): string[] {
  const names: string[] = []
  for (const m of members) {
    if (typeof m.source === 'string' && isOcrMineruSource(m.source)) {
      names.push(typeof m.name === 'string' && m.name ? m.name : m.source)
    }
  }
  return names
}

/**
 * 「这台机器认不认得出图上的字」= parse 梯子上有没有一个**可能干活**的成员。
 * `ocr-mineru` 只有 mineru 包在场（可选包，`stream add @streamapp/mineru`）才算数；
 * `ocr-vlm` 提供了 `token` 解析器时，还要求端点/模型/钥匙三样齐备（与 `makeOcrVlmFn` 同一口径）；
 * 其余成员是用户自己加的，加了就算。UI 据此决定按钮显不显示（docs/API.md：别用
 * 「POST 一次看是不是 503」去试探）。extract 的 ocr 分支、article 配图 OCR 和 frames 的逐帧 OCR
 * 共用这一份判据——分家的表现是「按钮不亮，后台却每篇文章都在狂打 ocr-mineru」。
 *
 * 成员判定用 `typeof m.source === 'string'`，搬家前是 `'source' in m`——`ProviderMemberRef`
 * 的 `source` 变体本就把它类型成 `string`，所以这条改写目前是空操作；这么写是为了让非字符串
 * 的 `source`（万一出现）永远不算数，而不是意外算进来。
 */
export function parseLadderLit(
  members: ReadonlyArray<Record<string, unknown>>,
  opts: { mineruInstalled: boolean; token?: (name: string) => string | null },
): boolean {
  return members.some((m) => {
    if (typeof m.source !== 'string') return false
    if (isOcrMineruSource(m.source)) return opts.mineruInstalled
    if (opts.token && isOcrVlmSource(m.source)) {
      const p = (m.params ?? {}) as { baseUrl?: unknown; model?: unknown; tokenName?: unknown }
      if (typeof p.baseUrl !== 'string' || !p.baseUrl.trim()) return false
      if (typeof p.model !== 'string' || !p.model.trim()) return false
      if (typeof p.tokenName !== 'string' || !p.tokenName.trim()) return false
      return Boolean(opts.token(p.tokenName))
    }
    return true
  })
}

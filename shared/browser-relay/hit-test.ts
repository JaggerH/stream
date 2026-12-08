/**
 * 浏览器**进程侧**的真实命中与遮挡校验——`DOM.getNodeForLocation`。
 *
 * Adapted from vercel-labs/agent-browser 0.45.0 (Apache-2.0)：进程侧命中校验与遮挡物描述的
 * 做法取自 https://github.com/vercel-labs/agent-browser 。许可证见仓库根的
 * `THIRD-PARTY-NOTICE`。
 *
 * 为什么页内那套（`actionability.ts` 的 `document.elementFromPoint`）不够：
 *
 * 1. 页内可伪造——页面覆写 `elementFromPoint` / `Node.prototype.contains` 就能给出「没遮挡」；
 * 2. 跨进程 / 跨 shadow / 顶层 UI（`<dialog>` top layer、下拉、文件选择器）在页内视角里不完整。
 *
 * 这一层只回答一个问题：**这个落点上，浏览器进程实际会把事件送给谁**。它不抛异常——所有失败都
 * 折成结构化结果（`unavailable` = 这条通道不可用，调用方退回页内结论），因为一次「测不了」不
 * 等于「被遮挡」，误杀比漏判更糟（设计稿 §4.1 的误杀控制）。
 *
 * 只依赖最小 CDP 面（{@link HitTestCdp}），不 import `src/`——`closure.test.ts` 钉着共享库的
 * 运行时闭包。
 */

/** 进程侧能给出的细码。对外仍映射到 `actionability.ts` 那 8 个稳定码。 */
export type ProcessCode = 'occluded' | 'hidden' | 'outside_viewport' | 'disabled'

export interface HitTestOccluder {
  tag: string
  id?: string
  /** 遮挡物自己的文字（前 60 字）——原因里认得出是哪块横幅。 */
  text?: string
  /** `<div#consent-banner>` 形状的一句话。 */
  desc: string
}

export type HitTestResult =
  /** 进程侧确认落点会落在目标本身 / 子树 / 近祖先上。 */
  | { kind: 'ok'; evidence: 'process' }
  /** 进程侧给出阻断结论。`reason` 是人话，`occluder` 只在 occluded 时出现。 */
  | { kind: 'blocked'; evidence: 'process'; code: ProcessCode; reason: string; occluder?: HitTestOccluder }
  /** 这条通道不可用（旧 Chromium / 命令报错 / 拿不到节点身份）。**不是**遮挡结论。 */
  | { kind: 'unavailable'; evidence: 'page'; reason: string }

/** 这一层需要的 CDP 面。`ExtRawPage` 的 `processCdp` 结构上满足它。 */
export interface HitTestCdp {
  cdp<T = unknown>(method: string, params?: unknown): Promise<T>
}

export interface HitTestOptions {
  /** 视口尺寸（css 像素）。给了才能判 `outside_viewport`；不给就跳过这一步。 */
  viewport?: { w: number; h: number }
  /** 子树 / 祖先的搜索深度上限。超过仍没命中 → 保守判 occluded。 */
  maxDepth?: number
}

/** 默认深度上限。进程侧命中校验的成本上界，也是「多深还算同一个局部子树」的判据。 */
export const HIT_TEST_MAX_DEPTH = 8

type CdpResult<T> = { ok: true; value: T } | { ok: false }

interface DescribedNode {
  nodeId?: number
  backendNodeId?: number
  nodeName?: string
  parentId?: number
  attributes?: string[]
  children?: DescribedNode[]
}

const FORM_TAGS = new Set(['input', 'button', 'select', 'textarea', 'optgroup', 'option', 'fieldset'])

/** CDP 调用一律不抛：返回 `{ ok:false }` 由调用方决定是回退还是阻断。 */
async function tryCdp<T>(page: HitTestCdp, method: string, params?: unknown): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: (await page.cdp<T>(method, params)) ?? ({} as T) }
  } catch {
    return { ok: false }
  }
}

/** `[["id","x"],["class","y"]]` 形状的属性表（`DOM.getAttributes` 回的是扁平的 name,value 串）。 */
function attrMap(flat: string[] | undefined): Map<string, string> {
  const m = new Map<string, string>()
  if (!flat) return m
  for (let i = 0; i + 1 < flat.length; i += 2) m.set(flat[i]!, flat[i + 1]!)
  return m
}

function styleMap(list: Array<{ name: string; value: string }> | undefined): Map<string, string> {
  const m = new Map<string, string>()
  for (const p of list ?? []) m.set(p.name, p.value)
  return m
}

function stripText(html: string | undefined): string {
  if (!html) return ''
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

function describeOccluder(node: DescribedNode, attrs: Map<string, string>, text: string, nearId: string): HitTestOccluder {
  const tag = (node.nodeName ?? 'div').toLowerCase()
  const ownId = attrs.get('id') || undefined
  const id = ownId || nearId
  const cls = (attrs.get('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2)
  const where = ownId ? `#${ownId}` : nearId ? ` (in #${nearId})` : ''
  const desc = `<${tag}${where}${cls.length ? `.${cls.join('.')}` : ''}>`
  return { tag, ...(id ? { id } : {}), ...(text ? { text } : {}), desc }
}

/** 目标自己的可见性判据；祖先只查 display/opacity（visibility 可被子元素覆盖，见下）。 */
function ownHidden(style: Map<string, string>): string | null {
  if (style.get('display') === 'none') return 'display:none'
  const vis = style.get('visibility')
  if (vis === 'hidden' || vis === 'collapse') return `visibility:${vis}`
  if (Number.parseFloat(style.get('opacity') ?? '1') === 0) return 'opacity:0'
  return null
}

/** 祖先的可见性：`display:none` 与 `opacity:0` 一定连带；`visibility` 不查（子元素可覆盖成 visible）。 */
function ancestorHidden(style: Map<string, string>): string | null {
  if (style.get('display') === 'none') return 'display:none'
  if (Number.parseFloat(style.get('opacity') ?? '1') === 0) return 'opacity:0'
  return null
}

/** 收集子树里的 backendNodeId；同时记下「最深层仍有子节点」——那说明搜索被深度上限截断了。 */
function collectSubtree(node: DescribedNode, depth: number, maxDepth: number, out: Set<number>): boolean {
  if (typeof node.backendNodeId === 'number') out.add(node.backendNodeId)
  if (depth >= maxDepth) return !!node.children?.length
  let truncated = false
  for (const c of node.children ?? []) truncated = collectSubtree(c, depth + 1, maxDepth, out) || truncated
  return truncated
}

/**
 * 给一个落点做进程侧命中校验。
 *
 * @param page 最小 CDP 面；`cdp` 在 iframe 里必须打给那个 frame 自己的会话。
 * @param selector 目标元素选择器（页内已经确认存在）。
 * @param point 落点（css 像素，相对该文档的视口——与 driver 算出来的坐标同一套）。
 */
export async function hitTest(
  page: HitTestCdp,
  selector: string,
  point: { x: number; y: number },
  opts: HitTestOptions = {},
): Promise<HitTestResult> {
  const maxDepth = Math.max(1, Math.floor(opts.maxDepth ?? HIT_TEST_MAX_DEPTH))
  const vp = opts.viewport

  if (vp && (point.x < 0 || point.y < 0 || point.x >= vp.w || point.y >= vp.h)) {
    return {
      kind: 'blocked',
      evidence: 'process',
      code: 'outside_viewport',
      reason: `落点 (${point.x}, ${point.y}) 在 ${vp.w}×${vp.h} 视口外`,
    }
  }

  // 按需 enable：幂等且便宜；SoftDetach 重连后不需要额外记住「哪些域开过」（设计稿 §4.1）。
  // enable 失败不直接放弃——旧 Chromium 上 DOM.getNodeForLocation 仍可能可用；真正的判据
  // 是下面那条命令能不能答。
  await tryCdp(page, 'DOM.enable')
  await tryCdp(page, 'CSS.enable')
  // `DOM.getDocument` 是目标身份这一条的前置：DOM agent 没见过这份文档时，
  // `DOM.requestNode({objectId})` 会回 `nodeId: 0`（真 Chromium 实测，2026-12-08）——不是报错，
  // 所以少了它就会把每一次校验都静默降级成页内结论。
  await tryCdp(page, 'DOM.getDocument', { depth: 0 })

  // 目标身份：页内对象 → 前端 nodeId → backendNodeId。任何一步答不上来都只是「这一侧测不了」。
  const evaluated = await tryCdp<{ result?: { objectId?: string } }>(page, 'Runtime.evaluate', {
    expression: `document.querySelector(${JSON.stringify(selector)})`,
    returnByValue: false,
  })
  const objectId = evaluated.ok ? evaluated.value?.result?.objectId : undefined
  if (!objectId) return unavailable('拿不到目标节点对象（页面可能刚换过文档）')

  const requested = await tryCdp<{ nodeId?: number }>(page, 'DOM.requestNode', { objectId })
  const nodeId = requested.ok ? requested.value?.nodeId : undefined
  if (typeof nodeId !== 'number' || !nodeId) return unavailable('目标对象换不到前端 nodeId')

  const described = await tryCdp<{ node?: DescribedNode }>(page, 'DOM.describeNode', { nodeId, depth: 0 })
  const target = described.ok ? described.value?.node : undefined
  if (!target || typeof target.backendNodeId !== 'number') return unavailable('目标节点没有 backendNodeId')

  // ── 可见性 / 启用态 ─────────────────────────────────────────────────────────
  // 自己：display / visibility / opacity。祖先：display / opacity（visibility 可被子元素覆盖）。
  const ownStyle = await tryCdp<{ computedStyle?: Array<{ name: string; value: string }> }>(
    page,
    'CSS.getComputedStyleForNode',
    { nodeId },
  )
  if (ownStyle.ok) {
    const hidden = ownHidden(styleMap(ownStyle.value?.computedStyle))
    if (hidden) return { kind: 'blocked', evidence: 'process', code: 'hidden', reason: `目标不可见：${hidden}` }
  }
  let cursor: DescribedNode | undefined = target
  for (let depth = 0; depth < maxDepth && cursor?.parentId; depth++) {
    const parentRes: CdpResult<{ node?: DescribedNode }> = await tryCdp<{ node?: DescribedNode }>(page, 'DOM.describeNode', { nodeId: cursor.parentId, depth: 0 })
    cursor = parentRes.ok ? parentRes.value?.node : undefined
    if (!cursor) break
    const st = await tryCdp<{ computedStyle?: Array<{ name: string; value: string }> }>(
      page,
      'CSS.getComputedStyleForNode',
      { nodeId: cursor.nodeId },
    )
    if (st.ok) {
      const hidden = ancestorHidden(styleMap(st.value?.computedStyle))
      if (hidden) {
        return { kind: 'blocked', evidence: 'process', code: 'hidden', reason: `目标祖先不可见：${hidden}` }
      }
    }
  }

  const attrsRes = await tryCdp<{ attributes?: string[] }>(page, 'DOM.getAttributes', { nodeId })
  const attrs = attrMap(attrsRes.ok ? attrsRes.value?.attributes : undefined)
  const tag = (target.nodeName ?? '').toLowerCase()
  if (attrs.get('aria-disabled') === 'true') {
    return { kind: 'blocked', evidence: 'process', code: 'disabled', reason: `目标不可用（aria-disabled="true"）` }
  }
  if (attrs.has('disabled') && FORM_TAGS.has(tag)) {
    return { kind: 'blocked', evidence: 'process', code: 'disabled', reason: `目标不可用（disabled）` }
  }

  // ── 浏览器进程的命中结果 ────────────────────────────────────────────────────
  // 保持默认的 pointer-events 语义（`ignorePointerEventsNone:false`）：真 Chromium 实测
  // （2026-12-08，fixture `/pe-none`）**这个参数是反的**——传 `true` 会让
  // `pointer-events:none` 的装饰层重新参与命中（回 `#decor`），传 `false` 才跳过它、回真正的
  // 接收者 `<button#target>`。设计稿里写的 `true` 是照参数名的直觉推的，以实测为准：
  // 「透明覆盖层不算遮挡」这条判据要求**尊重** pointer-events，不是忽略它。
  const hit = await tryCdp<{ backendNodeId?: number }>(page, 'DOM.getNodeForLocation', {
    x: Math.round(point.x),
    y: Math.round(point.y),
    includeUserAgentShadowDOM: false,
    ignorePointerEventsNone: false,
  })
  if (!hit.ok) return unavailable('DOM.getNodeForLocation 不可用（旧 Chromium / 命令被拒）')
  const hitBackend = hit.value?.backendNodeId
  if (typeof hitBackend !== 'number' || !hitBackend) return unavailable('落点上没有可描述的命中节点')

  if (hitBackend === target.backendNodeId) return { kind: 'ok', evidence: 'process' }

  // 目标子树内：命中 `pointer-events:none` 装饰层里的子元素也算点在目标上。
  const subtree = await tryCdp<{ node?: DescribedNode }>(page, 'DOM.describeNode', {
    backendNodeId: target.backendNodeId,
    depth: maxDepth,
    pierce: true,
  })
  const inside = new Set<number>()
  let truncated = false
  if (subtree.ok && subtree.value?.node) truncated = collectSubtree(subtree.value.node, 0, maxDepth, inside)
  if (inside.has(hitBackend)) return { kind: 'ok', evidence: 'process' }

  // 近祖先：目标是 `pointer-events:none` 的装饰层时，真正的接收者是它的按钮祖先。
  let up: DescribedNode | undefined = target
  for (let depth = 0; depth < maxDepth && up?.parentId; depth++) {
    const parentRes: CdpResult<{ node?: DescribedNode }> = await tryCdp<{ node?: DescribedNode }>(page, 'DOM.describeNode', { nodeId: up.parentId, depth: 0 })
    up = parentRes.ok ? parentRes.value?.node : undefined
    if (!up) break
    if (up.backendNodeId === hitBackend) return { kind: 'ok', evidence: 'process' }
  }

  // ── 遮挡 ────────────────────────────────────────────────────────────────────
  const hitNode = await tryCdp<{ node?: DescribedNode }>(page, 'DOM.describeNode', { backendNodeId: hitBackend, depth: 0 })
  const node = hitNode.ok ? hitNode.value?.node : undefined
  // `DOM.getAttributes` 只吃 frontend nodeId；拿不到时退化成 describeNode 自带的 attributes。
  const hitAttrs = node && typeof node.nodeId === 'number'
    ? await tryCdp<{ attributes?: string[] }>(page, 'DOM.getAttributes', { nodeId: node.nodeId })
    : { ok: false as const }
  const flatAttrs = hitAttrs.ok && hitAttrs.value?.attributes
    ? hitAttrs.value.attributes
    : node?.attributes
  // 遮挡物常常是一个无 id 的内层 div（横幅里的那块白底）；补一句最近的祖先 id，原因里才认得出
  // 是哪块横幅——与页内 `DESCRIBE` 的做法一致。
  //
  // 不用 `DOM.describeNode` 的 `parentId`：真 Chromium 对「按 backendNodeId 描述的节点」常常不给
  // parentId（2026-12-08 实测），沿它往上走会一步都走不了。改成把节点解析成 JS 对象、在页内读
  // 祖先 id——**只用于人话描述**，不参与通过/阻断判定，所以页内伪造它也骗不到结论。
  let nearId = ''
  if (!attrMap(flatAttrs).get('id')) {
    const resolved = await tryCdp<{ object?: { objectId?: string } }>(page, 'DOM.resolveNode', { backendNodeId: hitBackend })
    const hitObjectId = resolved.ok ? resolved.value?.object?.objectId : undefined
    if (hitObjectId) {
      const chain = await tryCdp<{ result?: { value?: string[] } }>(page, 'Runtime.callFunctionOn', {
        objectId: hitObjectId,
        functionDeclaration:
          'function(){const out=[];for(let n=this;n&&out.length<4;n=n.parentElement){if(n.id)out.push(n.id)}return out}',
        returnByValue: true,
      })
      nearId = (chain.ok ? chain.value?.result?.value?.[0] : undefined) ?? ''
    }
  }
  const html = await tryCdp<{ outerHTML?: string }>(page, 'DOM.getOuterHTML', { backendNodeId: hitBackend })
  const occluder = describeOccluder(
    node ?? { nodeName: 'div' },
    attrMap(flatAttrs),
    stripText(html.ok ? html.value?.outerHTML : undefined),
    nearId,
  )
  const deepNote = truncated ? '；目标子树超过深度上限，保守判为被遮挡' : ''
  return {
    kind: 'blocked',
    evidence: 'process',
    code: 'occluded',
    reason: `落点被 ${occluder.desc}${occluder.text ? ` "${occluder.text}"` : ''} 遮挡${deepNote}`,
    occluder,
  }
}

function unavailable(reason: string): HitTestResult {
  return { kind: 'unavailable', evidence: 'page', reason }
}

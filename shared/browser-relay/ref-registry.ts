/**
 * durable `@eN` 的绑定登记表——跨轻度 DOM 抖动仍能定位，导航后**明确**报失效。
 *
 * Adapted from vercel-labs/agent-browser 0.45.0 (Apache-2.0)：durable element-ref 的失效模型
 * 取自 https://github.com/vercel-labs/agent-browser 。许可证见仓库根的 `THIRD-PARTY-NOTICE`。
 *
 * 编号（`data-stream-el`）与 durable 句柄（`@eN`）并存，不替换：
 *
 * - 数字 `ref:12` 继续走 `cdp-chrome.ts` 的 `expandRef`（选择器展开），行为逐字不变；
 * - 字符串 `ref:'@e12'` 走这里。绑定**只住在后端内存**（`tabId` + token），不写进 recipe；
 * - 解析顺序：绑定还在 → 直接用；文档没变、节点被换 → 按 fingerprint **唯一**重绑并标
 *   `rebound`；不唯一 / 找不到 / 导航后 `documentToken` 变了 → `ref-stale`，**一个输入都不发**。
 *
 * 绝不猜：fingerprint 命中多个时宁可报 stale，也不点「看起来最像」的那个。
 */
import {
  INTERACTIVE_SELECTOR,
  REF_ATTRIBUTE,
  REF_TOKEN_ATTRIBUTE,
  documentTokenExpression,
  durableRefSelector,
  parseRefToken,
} from './page-inventory.ts'

/** 轻量特征：够认「同一个元素」，又不会因为兄弟节点增减而失配。 */
export interface RefFingerprint {
  tag: string
  role?: string
  name: string
  href?: string
}

export interface RefBinding {
  /** `@e12` */
  ref: string
  tabId: number
  /** 缺席 = 顶层文档。OOPIF 的绑定自带 frame，不靠全 tab 编号反查。 */
  frameId?: string
  /** 导航 / 整页重建就变。 */
  documentToken: string
  backendNodeId?: number
  fingerprint: RefFingerprint
  /** 绑定时打的那个临时属性选择器（`[data-stream-ref="e12"]`）。 */
  selector: string
}

/** 这一层需要的页面面：求值 + （可选）进程侧 CDP 拿 `backendNodeId`。 */
export interface RefPage {
  evalExpr<T = unknown>(expression: string): Promise<T>
  processCdp?<T = unknown>(method: string, params?: unknown): Promise<T>
}

export type RefStaleReason = 'document-changed' | 'not-unique' | 'missing' | 'unsupported'

export type RefResolution =
  | { ok: true; selector: string; documentToken: string; rebound?: boolean }
  | { ok: false; status: 'ref-stale'; reason: string; stale: RefStaleReason }

const keyOf = (tabId: number, ref: string): string => `${tabId}:${ref}`

const stale = (reason: RefStaleReason, text: string): RefResolution => ({
  ok: false,
  status: 'ref-stale',
  reason: text,
  stale: reason,
})

/**
 * 页内共用的 fingerprint 函数。与 `page-inventory.ts` 的 `name` 口径一致：
 * `<input>` 用 aria-label / placeholder / title，其余用可见文字。
 */
const FP_FN = `
  const clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim().slice(0, 80);
  const fpOf = (el) => {
    const tag = el.tagName.toLowerCase();
    return {
      tag,
      role: el.getAttribute('role') || undefined,
      name: clean(el.getAttribute('aria-label') || (tag === 'input' ? '' : (el.innerText || el.textContent)) || el.getAttribute('placeholder') || el.getAttribute('title') || ''),
      href: tag === 'a' ? (el.getAttribute('href') || undefined) : undefined,
    };
  };
`

const countExpr = (selector: string): string => `document.querySelectorAll(${JSON.stringify(selector)}).length`

const fingerprintExpr = (selector: string): string =>
  `/* stream-ref fp */ (() => { ${FP_FN} const el = document.querySelector(${JSON.stringify(selector)}); return el && el.isConnected ? fpOf(el) : null; })()`

const stampExpr = (selector: string, token: string): string =>
  `/* stream-ref stamp */ (() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !el.isConnected) return false;
    const TOKEN = ${JSON.stringify(payloadOf(token))};
    el.setAttribute(${JSON.stringify(REF_TOKEN_ATTRIBUTE)}, TOKEN);
    return true;
  })()`

const scanExpr = (want: RefFingerprint, token: string): string =>
  `/* stream-ref scan */ (() => {
    ${FP_FN}
    const WANT = ${JSON.stringify(want)};
    const TOKEN = ${JSON.stringify(payloadOf(token))};
    const visible = (el) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const same = (a, b) => a.tag === b.tag && (a.name || '') === (b.name || '') &&
      (!b.role || a.role === b.role) && (!b.href || a.href === b.href);
    const hits = Array.prototype.slice.call(document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)}))
      .filter(visible).filter((el) => same(fpOf(el), WANT));
    if (hits.length === 1) { hits[0].setAttribute(${JSON.stringify(REF_TOKEN_ATTRIBUTE)}, TOKEN); return { count: 1 }; }
    return { count: hits.length };
  })()`

/** `@e12` → `e12`（属性选择器里的载荷）。 */
function payloadOf(token: string): string {
  const m = /^\s*@?e(\d+)\s*$/.exec(token)
  return m ? `e${m[1]}` : token.replace(/^@/, '')
}

function sameFingerprint(a: RefFingerprint, b: RefFingerprint): boolean {
  if (a.tag !== b.tag) return false
  if ((a.name || '') !== (b.name || '')) return false
  if (b.role && a.role !== b.role) return false
  if (b.href && a.href !== b.href) return false
  return true
}

/** 后端内存里的 durable ref 登记表。一张标签一份命名空间，导航后按 documentToken 清账。 */
export class RefRegistry {
  private bindings = new Map<string, RefBinding>()

  get(tabId: number, ref: string): RefBinding | undefined {
    const parsed = parseRefToken(ref)
    return this.bindings.get(keyOf(tabId, parsed?.token ?? ref))
  }

  bind(binding: RefBinding): void {
    this.bindings.set(keyOf(binding.tabId, binding.ref), binding)
  }

  drop(tabId: number, ref: string): void {
    const parsed = parseRefToken(ref)
    this.bindings.delete(keyOf(tabId, parsed?.token ?? ref))
  }

  clearTab(tabId: number): void {
    for (const key of [...this.bindings.keys()]) if (key.startsWith(`${tabId}:`)) this.bindings.delete(key)
  }

  /**
   * 解析一个 durable token。**所有失败都折成 `ref-stale`**（不抛）：模型面要能读到原因，
   * 而且 stale 意味着「一个输入都没发」。
   */
  async resolve(page: RefPage, opts: { tabId: number; ref: string; n: number; frameId?: string }): Promise<RefResolution> {
    const parsed = parseRefToken(opts.ref)
    if (!parsed) return stale('unsupported', `ref '${opts.ref}' 不是 @eN 形状（要 '@e12' 或 'e12'）`)
    const token = parsed.token
    const documentToken = await this.tokenOf(page)
    const binding = this.get(opts.tabId, token)

    if (binding?.documentToken && documentToken && binding.documentToken !== documentToken) {
      this.drop(opts.tabId, token)
      return stale('document-changed', `页面已导航或整页重建（@${token} 的 documentToken 变了）——重新 cdp_look({inventory:true}) 再动作`)
    }

    // 1) 绑定还在 / 编号属性还在：直接命中。
    const candidates = [binding?.selector, `[${REF_ATTRIBUTE}="${opts.n}"]`].filter((s): s is string => !!s)
    const seen = new Set<string>()
    for (const selector of candidates) {
      if (seen.has(selector)) continue
      seen.add(selector)
      if ((await this.count(page, selector)) !== 1) continue

      const current = await this.fingerprintOf(page, selector)
      // 绑定过的 token 只认特征相同的节点：属性可能被页面整批复制到别的元素上。
      if (binding && current && !sameFingerprint(binding.fingerprint, current)) continue

      const backendNodeId = await this.backendOf(page, selector)
      const rebound =
        !!binding &&
        typeof binding.backendNodeId === 'number' &&
        typeof backendNodeId === 'number' &&
        binding.backendNodeId !== backendNodeId
      if (!(await this.stamp(page, selector, token))) continue

      const next: RefBinding = {
        ref: token,
        tabId: opts.tabId,
        ...(opts.frameId
          ? { frameId: opts.frameId }
          : binding?.frameId
            ? { frameId: binding.frameId }
            : {}),
        documentToken: documentToken || binding?.documentToken || '',
        ...(typeof backendNodeId === 'number' ? { backendNodeId } : {}),
        fingerprint: binding?.fingerprint ?? current ?? { tag: '', name: '' },
        selector: durableRefSelector(token),
      }
      this.bind(next)
      return {
        ok: true,
        selector: next.selector,
        documentToken: next.documentToken,
        ...(rebound ? { rebound: true } : {}),
      }
    }

    if (!binding) {
      return stale(
        'missing',
        `没有 ${token} 的绑定，页面上也找不到 [${REF_ATTRIBUTE}="${opts.n}"]——先 cdp_look({inventory:true}) 再动作`,
      )
    }

    // 2) 文档没变、节点没了：按 fingerprint 唯一重绑。0 个或多个 → stale，绝不猜。
    const found = await this.findByFingerprint(page, binding.fingerprint, token)
    if (found === 1) {
      const selector = durableRefSelector(token)
      const backendNodeId = await this.backendOf(page, selector)
      this.bind({
        ...binding,
        ...(documentToken ? { documentToken } : {}),
        ...(typeof backendNodeId === 'number' ? { backendNodeId } : {}),
        selector,
      })
      return { ok: true, selector, documentToken: documentToken || binding.documentToken, rebound: true }
    }
    if (found > 1) {
      return stale('not-unique', `页面上有 ${found} 个元素符合 ${token} 的特征，不猜——重新 cdp_look({inventory:true})`)
    }
    return stale('missing', `${token} 绑定的元素已不在页面上——重新 cdp_look({inventory:true})`)
  }

  private async tokenOf(page: RefPage): Promise<string> {
    try {
      const t = await page.evalExpr<string>(documentTokenExpression())
      return typeof t === 'string' ? t : ''
    } catch {
      return ''
    }
  }

  private async count(page: RefPage, selector: string): Promise<number> {
    try {
      const n = await page.evalExpr<number>(countExpr(selector))
      return typeof n === 'number' ? n : 0
    } catch {
      return 0
    }
  }

  private async fingerprintOf(page: RefPage, selector: string): Promise<RefFingerprint | null> {
    try {
      const fp = await page.evalExpr<RefFingerprint | null>(fingerprintExpr(selector))
      return fp && typeof fp === 'object' && typeof fp.tag === 'string' ? fp : null
    } catch {
      return null
    }
  }

  private async stamp(page: RefPage, selector: string, token: string): Promise<boolean> {
    try {
      return (await page.evalExpr<boolean>(stampExpr(selector, token))) === true
    } catch {
      return false
    }
  }

  private async findByFingerprint(page: RefPage, want: RefFingerprint, token: string): Promise<number> {
    try {
      const r = await page.evalExpr<{ count?: number }>(scanExpr(want, token))
      return typeof r?.count === 'number' ? r.count : 0
    } catch {
      return 0
    }
  }

  /** 进程侧拿身份；拿不到不是错误——绑定仍可用，只是少了「节点换没换」这一层证据。 */
  private async backendOf(page: RefPage, selector: string): Promise<number | undefined> {
    if (!page.processCdp) return undefined
    try {
      // 同 hit-test：DOM agent 没见过这份文档时 `DOM.requestNode` 会静默回 `nodeId:0`。
      await page.processCdp('DOM.enable').catch(() => undefined)
      await page.processCdp('DOM.getDocument', { depth: 0 }).catch(() => undefined)
      const ev = await page.processCdp<{ result?: { objectId?: string } }>('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        returnByValue: false,
      })
      const objectId = ev?.result?.objectId
      if (!objectId) return undefined
      const req = await page.processCdp<{ nodeId?: number }>('DOM.requestNode', { objectId })
      if (typeof req?.nodeId !== 'number' || !req.nodeId) return undefined
      const desc = await page.processCdp<{ node?: { backendNodeId?: number } }>('DOM.describeNode', {
        nodeId: req.nodeId,
        depth: 0,
      })
      return typeof desc?.node?.backendNodeId === 'number' ? desc.node.backendNodeId : undefined
    } catch {
      return undefined
    }
  }
}

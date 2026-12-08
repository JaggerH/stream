/**
 * 可操作性检查的集成测试：**真的 Chromium + 真的 CDP 中继 + 共享的 PageDriver**。
 *
 * 路径与产品完全一致：`CdpConnection` → `CdpRelayOps` → `makeExtRawPage` →
 * `makeExtPageDriver`。扩展那侧只把同形状的 `{method,params}` 交给 `chrome.debugger`，
 * 定位逻辑与这里共用一份，所以这条链路覆盖到的就是两条 transport 共有的那一份。
 *
 * 没有 Chromium → 整组跳过并打印原因。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CdpConnection } from './cdp-connection.ts'
import { CdpRelayOps, type RelayReply } from './ops.ts'
import { makeExtPageDriver, makeExtRawPage, type ExtPageDriver, type RawPageRelay } from '../../shared/browser-relay/ext-page.ts'
import { launchChromium, chromiumExecutable, type TestChromium } from './__fixtures__/chromium.ts'
import { startActionabilitySite, type ActionabilitySite } from './__fixtures__/actionability-site.ts'
import { hitTest, type HitTestCdp } from '../../shared/browser-relay/hit-test.ts'
import { InteractiveLane } from '../../src/replay/interactive-lane.ts'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** playwright-core 期望的版本号可能比缓存里那份旧；缓存里有任何一份就先用它（CDP 形状一致）。 */
function cachedChromium(): string | null {
  const root = join(homedir(), '.cache/ms-playwright')
  if (!existsSync(root)) return null
  for (const dir of readdirSync(root).filter((d) => d.startsWith('chromium-'))) {
    for (const sub of ['chrome-linux/chrome', 'chrome-linux-arm64/chrome', 'chrome-linux64/chrome']) {
      const p = join(root, dir, sub)
      if (existsSync(p)) return p
    }
  }
  return null
}

const chromePath = (await chromiumExecutable()) ?? cachedChromium()
const hasChromium = chromePath !== null
if (!hasChromium) {
  console.warn('[browser-actionability] 本机没有 Chromium（playwright-core 的浏览器没下载）——集成用例跳过')
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

let browser: TestChromium | null = null
let site: ActionabilitySite | null = null
let cdp: CdpConnection | null = null
let ops: CdpRelayOps | null = null
let nextId = 1

beforeAll(async () => {
  if (!hasChromium) return
  browser = (await launchChromium(chromePath ?? undefined))!
  site = await startActionabilitySite()
  cdp = await CdpConnection.connect(browser.cdpUrl)
  ops = new CdpRelayOps(cdp)
})

afterAll(async () => {
  ops?.dispose()
  ops = null
  cdp = null
  await browser?.close()
  browser = null
  site?.close()
  site = null
})

function reply(r: RelayReply | null): unknown {
  if (!r) throw new Error('no receipt')
  if (r.error) throw new Error(r.error)
  return r.result
}

function relay(tabId: number): RawPageRelay {
  return {
    async sendCommand(_tabId, method, params, expectDomain, sessionId) {
      const result = reply(
        await ops!.dispatch({
          id: nextId++,
          tabId,
          method,
          params,
          ...(expectDomain ? { expectDomain } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
      )
      return result
    },
  }
}

async function open(
  path: string,
  opts?: { processHitTest?: boolean; },
): Promise<{ tabId: number; driver: ExtPageDriver }> {
  const r = reply(await ops!.dispatch({ id: nextId++, op: 'newTab', url: `${site!.base}${path}`, waitUntil: 'load' })) as {
    tabId: number
  }
  const raw = makeExtRawPage(relay(r.tabId), r.tabId)
  return {
    tabId: r.tabId,
    driver: makeExtPageDriver(raw, { humanCursor: false, ...(opts?.processHitTest === undefined ? {} : { processHitTest: opts.processHitTest }) }),
  }
}

async function close(tabId: number): Promise<void> {
  await ops!.dispatch({ id: nextId++, op: 'closeTab', tabId }).catch(() => null)
}

describe.skipIf(!hasChromium)('browser actionability over the relay path (real Chromium)', () => {
  it('被 cookie 横幅遮住的按钮：明确 covered，页面不变；关掉横幅后才点得动', async () => {
    const { tabId, driver } = await open('/overlay')
    try {
      const covered = await driver.clickReceipt('#next')
      expect(covered.ok).toBe(false)
      expect(covered.reason?.code).toBe('covered')
      expect(covered.reason?.reason).toContain('consent-banner')
      expect(await driver.evalJson!('document.title')).toBe('fixture overlay')

      const accept = await driver.clickReceipt('#accept')
      expect(accept).toMatchObject({ ok: true, delivery: 'confirmed' })

      const next = await driver.clickReceipt('#next')
      expect(next).toMatchObject({ ok: true, delivery: 'confirmed' })
      expect(await driver.evalJson!('document.title')).toBe('page 2')
    } finally {
      await close(tabId)
    }
  })

  it('disabled / display:none / opacity:0 都明确失败，日志没有点击记录', async () => {
    const { tabId, driver } = await open('/states')
    try {
      const off = await driver.clickReceipt('#off')
      expect(off).toMatchObject({ ok: false, reason: { code: 'disabled' } })
      const ghost = await driver.clickReceipt('#ghost')
      expect(ghost).toMatchObject({ ok: false, reason: { code: 'not-visible' } })
      const faded = await driver.clickReceipt('#faded')
      expect(faded).toMatchObject({ ok: false, reason: { code: 'not-visible' } })
      expect(await driver.evalJson!('document.getElementById("log").textContent')).toBe('')
    } finally {
      await close(tabId)
    }
  })

  it('视口外的元素先滚进来再点，页面收到点击', async () => {
    const { tabId, driver } = await open('/scroll')
    try {
      const before = (await driver.evalJson!('scrollY')) as number
      const r = await driver.clickReceipt('#deep')
      expect(r.ok).toBe(true)
      expect(r.delivery).toBe('confirmed')
      expect(await driver.evalJson!('document.getElementById("log").textContent')).toBe('deep')
      const after = (await driver.evalJson!('scrollY')) as number
      expect(after).toBeGreaterThan(before)
    } finally {
      await close(tabId)
    }
  })

  it('滚动也进不了视口的固定元素 → outside-viewport，零输入', async () => {
    const { tabId, driver } = await open('/offscreen')
    try {
      const r = await driver.clickReceipt('#fixed-out')
      expect(r).toMatchObject({ ok: false, reason: { code: 'outside-viewport' } })
      expect(await driver.evalJson!('document.getElementById("log").textContent')).toBe('')
    } finally {
      await close(tabId)
    }
  })

  it('填写三个字段并提交：type 回读一致，表单收到完整值', async () => {
    const { tabId, driver } = await open('/form')
    try {
      expect(await driver.typeReceipt('#name', 'Ada')).toMatchObject({ ok: true })
      expect(await driver.typeReceipt('#email', 'ada@example.invalid')).toMatchObject({ ok: true })
      expect(await driver.typeReceipt('#msg', 'hello from the relay')).toMatchObject({ ok: true })
      expect(await driver.clickReceipt('#send')).toMatchObject({ ok: true })
      expect(await driver.evalJson!('document.getElementById("ok").textContent')).toContain('Ada')
    } finally {
      await close(tabId)
    }
  })

  it('页面把输入值改写了 → value-mismatch，不报成功', async () => {
    const { tabId, driver } = await open('/form')
    try {
      const r = await driver.typeReceipt('#upper', 'abc')
      expect(r.ok).toBe(false)
      expect(r.reason?.code).toBe('value-mismatch')
    } finally {
      await close(tabId)
    }
  })

  it('列表整批换节点之后点击仍然到达（churn）', async () => {
    const { tabId, driver } = await open('/churn')
    try {
      await sleep(1100) // 节点在 800ms 时被整批替换
      for (let i = 0; i < 6; i++) {
        const r = await driver.clickReceipt('.row[data-id="3"]')
        expect(r.ok).toBe(true)
        expect(await driver.evalJson!('document.getElementById("clicked").textContent')).toBe('clicked 3')
      }
    } finally {
      await close(tabId)
    }
  })

  it('按下即被搬走的节点 → 不判失败，但 delivery=unconfirmed', async () => {
    const { tabId, driver } = await open('/vanish')
    try {
      const r = await driver.clickReceipt('#vanish')
      expect(r.ok).toBe(true)
      expect(r.delivery).toBe('unconfirmed')
    } finally {
      await close(tabId)
    }
  })
})

/**
 * 进程侧命中校验（B2-T1）：真的 Chromium + 真的 `DOM.getNodeForLocation`。
 * 这一组直接测 `hitTest`，不经过 driver——driver 侧的接线在 B2-T2 的用例里。
 */
describe.skipIf(!hasChromium)('browser-process hit testing (real Chromium)', () => {
  async function openRaw(path: string) {
    const r = reply(await ops!.dispatch({ id: nextId++, op: 'newTab', url: `${site!.base}${path}`, waitUntil: 'load' })) as {
      tabId: number
    }
    const raw = makeExtRawPage(relay(r.tabId), r.tabId)
    return { tabId: r.tabId, raw }
  }

  const centre = async (raw: ReturnType<typeof makeExtRawPage>, selector: string) =>
    (await raw.evalExpr<{ x: number; y: number }>(
      `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return {x:0,y:0};const b=el.getBoundingClientRect();return {x:Math.floor(b.left+b.width/2),y:Math.floor(b.top+b.height/2)}})()`,
    )) ?? { x: 0, y: 0 }

  const asHitCdp = (raw: ReturnType<typeof makeExtRawPage>): HitTestCdp => ({
    cdp: <T>(method: string, params?: unknown) => raw.cdp(method, params) as Promise<T>,
  })

  const viewport = async (raw: ReturnType<typeof makeExtRawPage>) =>
    (await raw.evalExpr<{ w: number; h: number }>('(()=>({w:innerWidth,h:innerHeight}))()')) ?? { w: 0, h: 0 }

  it('cookie 横幅盖住按钮：进程侧命中遮罩并点名它', async () => {
    const { tabId, raw } = await openRaw('/overlay')
    try {
      const p = await centre(raw, '#next')
      const r = await hitTest(asHitCdp(raw), '#next', p, { viewport: await viewport(raw) })
      expect(r.kind).toBe('blocked')
      if (r.kind === 'blocked') {
        expect(r.code).toBe('occluded')
        expect(r.occluder?.id).toBe('consent-banner')
      }
    } finally {
      await close(tabId)
    }
  })

  it('<dialog> top layer 盖住的按钮 → occluded（页内视角之外的那一档）', async () => {
    const { tabId, raw } = await openRaw('/top-layer')
    try {
      const p = await centre(raw, '#under')
      const r = await hitTest(asHitCdp(raw), '#under', p, { viewport: await viewport(raw) })
      expect(r.kind).toBe('blocked')
      if (r.kind === 'blocked') expect(r.code).toBe('occluded')
    } finally {
      await close(tabId)
    }
  })

  it('pointer-events:none 的装饰层不算遮挡 → ok', async () => {
    const { tabId, raw } = await openRaw('/pe-none')
    try {
      const p = await centre(raw, '#target')
      const r = await hitTest(asHitCdp(raw), '#target', p, { viewport: await viewport(raw) })
      expect(r.kind).toBe('ok')
    } finally {
      await close(tabId)
    }
  })

  it('display:none / disabled 由进程侧复核也能给出 hidden / disabled', async () => {
    const { tabId, raw } = await openRaw('/states')
    try {
      const vp = await viewport(raw)
      const ghost = await hitTest(asHitCdp(raw), '#ghost', { x: 5, y: 5 }, { viewport: vp })
      expect(ghost.kind).toBe('blocked')
      if (ghost.kind === 'blocked') expect(ghost.code).toBe('hidden')
      const off = await hitTest(asHitCdp(raw), '#off', await centre(raw, '#off'), { viewport: vp })
      expect(off.kind).toBe('blocked')
      if (off.kind === 'blocked') expect(off.code).toBe('disabled')
    } finally {
      await close(tabId)
    }
  })

  it('页面伪造 elementFromPoint：进程侧仍然说出真相', async () => {
    const { tabId, raw } = await openRaw('/lie')
    try {
      const p = await centre(raw, '#target')
      const pageSays = await raw.evalExpr<boolean>(
        `document.elementFromPoint(${p.x}, ${p.y}).id === 'target'`,
      )
      expect(pageSays).toBe(true) // 页内在撒谎
      const r = await hitTest(asHitCdp(raw), '#target', p, { viewport: await viewport(raw) })
      expect(r.kind).toBe('blocked')
      if (r.kind === 'blocked') expect(r.code).toBe('occluded')
    } finally {
      await close(tabId)
    }
  })
})

/**
 * 进程侧校验接进动作链（B2-T2）：同一个 driver，开关开/关两种模式。
 * 判据是「页面有没有收到输入」——回执里的 `evidence` 只是把结论来源说清楚。
 */
describe.skipIf(!hasChromium)('process-side hit test in the action chain (real Chromium)', () => {
  it('页面伪造 elementFromPoint：进程侧仍拦下，页面零输入', async () => {
    const { tabId, driver } = await open('/lie')
    try {
      const r = await driver.clickReceipt('#target')
      expect(r.ok).toBe(false)
      expect(r.reason).toMatchObject({ code: 'covered', evidence: 'process', processCode: 'occluded' })
      expect(await driver.evalJson!('document.getElementById("log").textContent')).toBe('')
    } finally {
      await close(tabId)
    }
  })

  it('回滚开关关掉：同一页面的页内谎言就拦不住了（旧行为逐字保留）', async () => {
    const { tabId, driver } = await open('/lie', { processHitTest: false })
    try {
      const r = await driver.clickReceipt('#target')
      expect(r.ok).toBe(true)
    } finally {
      await close(tabId)
    }
  })

  it('页内说被遮挡、进程侧说落点就是目标 → 放行并标 pageOverride', async () => {
    const { tabId, driver } = await open('/fake-covered')
    try {
      const r = await driver.clickReceipt('#target')
      expect(r).toMatchObject({ ok: true, pageOverride: true })
      expect(await driver.evalJson!('document.getElementById("log").textContent')).toBe('target')
    } finally {
      await close(tabId)
    }
  })

  it('pointer-events:none 的覆盖层：页内与进程侧都放行，不误杀', async () => {
    const { tabId, driver } = await open('/pe-none')
    try {
      const r = await driver.clickReceipt('#target')
      expect(r.ok).toBe(true)
      expect(r.pageOverride).toBeUndefined()
      expect(await driver.evalJson!('document.getElementById("log").textContent')).toBe('target')
    } finally {
      await close(tabId)
    }
  })
})

/**
 * durable `@eN`（B2-T3）的端到端：真 Chromium 上 snapshot → 点 `@eN` → 轻度抖动 → 再点 →
 * 导航 → 明确 `ref-stale`。lane 只需要中继（act/inventory 不开新标签）。
 */
describe.skipIf(!hasChromium)('durable @eN refs (real Chromium)', () => {
  function laneRelay(tabId: number) {
    const pageRelay = relay(tabId)
    return {
      list: async () => [] as Array<{ tabId: number; url: string; title: string }>,
      closeTab: async () => {},
      sendCommand: (t: number, method: string, params: unknown, expectDomain?: string, sessionId?: string) =>
        pageRelay.sendCommand(t, method, params, expectDomain, sessionId),
    }
  }

  it('snapshot → 点 @eN → 抖动后重绑 → 导航后 ref-stale', async () => {
    const r = reply(await ops!.dispatch({ id: nextId++, op: 'newTab', url: `${site!.base}/churn`, waitUntil: 'load' })) as {
      tabId: number
    }
    const tabId = r.tabId
    try {
      const lane = new InteractiveLane('ref-test', null, laneRelay(tabId))
      const inv = (await lane.inventory(tabId)) as {
        items: Array<{ n: number; ref?: string; name: string }>
        documentToken?: string
      }
      expect(inv.documentToken).toBeTruthy()
      const row = inv.items.find((i) => i.name === 'Row 3')!
      expect(row.ref).toBe(`@e${row.n}`)

      const first = await lane.act({ kind: 'click', tabId, domain: '127.0.0.1', refToken: row.ref! })
      expect(first.status).toBe('done')
      const raw = makeExtRawPage(relay(tabId), tabId)
      expect(await raw.evalExpr('document.getElementById("clicked").textContent')).toBe('clicked 3')

      // 800ms 时整批节点被 clone 替换（属性一起复制过去）——绑定要认出来并标 rebound。
      await sleep(1000)
      const again = await lane.act({ kind: 'click', tabId, domain: '127.0.0.1', refToken: row.ref! })
      expect(again.status).toBe('done')
      expect(again.rebound).toBe(true)
      expect(await raw.evalExpr('document.getElementById("clicked").textContent')).toBe('clicked 3')

      // 导航换文档 → 同一个 token 明确失效，零输入。
      await raw.cdp('Page.navigate', { url: `${site!.base}/states` })
      await sleep(300)
      const stale = await lane.act({ kind: 'click', tabId, domain: '127.0.0.1', refToken: row.ref! })
      expect(stale.status).toBe('ref-stale')
      expect(stale.reason).toContain('inventory')
    } finally {
      await close(tabId)
    }
  })
})

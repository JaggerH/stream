import { describe, it, expect } from 'vitest'
import { REF_TOKEN_ATTRIBUTE, durableRefSelector, parseRefToken, refToken } from './page-inventory.ts'
import { RefRegistry, type RefPage } from './ref-registry.ts'

/**
 * 一张假页面：用选择器在元素表里查，表达式靠实现里的标记认。
 * 这一组测的是「解析顺序与不猜」——不测页内 JS 的写法。
 */
interface El {
  tag: string
  name: string
  role?: string
  href?: string
  backend: number
  attrs: Record<string, string>
}

interface Fake {
  page: RefPage
  els: El[]
  scans: number[]
  setDoc(token: string): void
}

function fakePage(opts: { doc?: string; els?: El[]; scanHits?: El[] } = {}): Fake {
  const els = opts.els ?? []
  const scanHits = opts.scanHits ?? []
  let doc = opts.doc ?? 'doc-one'
  const scans: number[] = []
  const find = (selector: string): El[] => {
    const m = /\[(data-stream-[a-z]+)="([^"]+)"\]/.exec(selector)
    if (!m) return []
    return els.filter((e) => e.attrs[m[1]!] === m[2])
  }
  const fingerprint = (el: El) => ({
    tag: el.tag,
    ...(el.role ? { role: el.role } : {}),
    name: el.name,
    ...(el.href ? { href: el.href } : {}),
  })
  const page: RefPage = {
    async evalExpr<T>(expression: string): Promise<T> {
      if (expression.includes('performance.timeOrigin')) return doc as T
      if (expression.includes('stream-ref scan')) {
        const hits = scanHits
        scans.push(hits.length)
        if (hits.length === 1) {
          const token = /const TOKEN = "([^"]+)"/.exec(expression)?.[1]
          if (token) hits[0]!.attrs[REF_TOKEN_ATTRIBUTE] = token
        }
        return { count: hits.length } as T
      }
      if (expression.includes('stream-ref stamp')) {
        const selector = JSON.parse(/document\.querySelector\(("(?:\\.|[^"\\])*")\)/.exec(expression)![1]!) as string
        const token = /const TOKEN = "([^"]+)"/.exec(expression)?.[1]
        const el = find(selector)[0]
        if (!el || !token) return false as T
        el.attrs[REF_TOKEN_ATTRIBUTE] = token
        return true as T
      }
      if (expression.includes('stream-ref fp')) {
        const selector = JSON.parse(/document\.querySelector\(("(?:\\.|[^"\\])*")\)/.exec(expression)![1]!) as string
        const el = find(selector)[0]
        return (el ? fingerprint(el) : null) as T
      }
      if (expression.includes('.length')) {
        const selector = JSON.parse(/document\.querySelectorAll\(("(?:\\.|[^"\\])*")\)/.exec(expression)![1]!) as string
        return find(selector).length as T
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 60)}`)
    },
    async processCdp<T>(method: string, params?: any): Promise<T> {
      switch (method) {
        case 'Runtime.evaluate': {
          const selector = JSON.parse(/document\.querySelector\(("(?:\\.|[^"\\])*")\)/.exec(String(params?.expression))![1]!) as string
          const el = find(selector)[0]
          return { result: el ? { objectId: `o${el.backend}` } : {} } as T
        }
        case 'DOM.requestNode':
          return { nodeId: Number(String(params?.objectId).slice(1)) } as T
        case 'DOM.describeNode':
          return { node: { backendNodeId: params?.nodeId } } as T
        default:
          throw new Error(`unexpected process CDP method ${method}`)
      }
    },
  }
  return { page, els, scans, setDoc: (t) => (doc = t) }
}

const button = (backend: number, extra: Partial<El> = {}): El => ({
  tag: 'button',
  name: 'Next page',
  role: 'button',
  backend,
  attrs: { 'data-stream-el': '12' },
  ...extra,
})

describe('parseRefToken / durableRefSelector', () => {
  it('@e12 与 e12 是同一个 token；纯数字不是 durable ref', () => {
    expect(parseRefToken('@e12')).toEqual({ token: '@e12', n: 12 })
    expect(parseRefToken('e12')).toEqual({ token: '@e12', n: 12 })
    expect(parseRefToken('  @e7 ')).toEqual({ token: '@e7', n: 7 })
    expect(parseRefToken('12')).toBeNull()
    expect(parseRefToken('@x12')).toBeNull()
    expect(parseRefToken('@e')).toBeNull()
    expect(parseRefToken(null)).toBeNull()
    expect(refToken(12)).toBe('@e12')
    expect(durableRefSelector('@e12')).toBe(`[${REF_TOKEN_ATTRIBUTE}="e12"]`)
  })
})

describe('RefRegistry — 首次解析与直接命中', () => {
  it('首次解析：从 inventory 的编号绑定，打上 durable 属性，并记下 backendNodeId', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    const r = await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.selector).toBe(durableRefSelector('@e12'))
      expect(r.rebound).toBeUndefined()
    }
    expect(f.els[0]!.attrs[REF_TOKEN_ATTRIBUTE]).toBe('e12')
    expect(reg.get(1, '@e12')).toMatchObject({ backendNodeId: 5, documentToken: 'doc-one' })
  })

  it('同文档同节点 → 直接命中，不做 fingerprint 搜索', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    const r = await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    expect(r).toMatchObject({ ok: true, selector: durableRefSelector('@e12') })
    expect(r.ok && r.rebound).toBeFalsy()
    expect(f.scans).toEqual([])
  })

  it('绑定自带 frameId：OOPIF 里的 @eN 不依赖全 tab 编号反查', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    const r = await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12, frameId: 'F1' })
    expect(r.ok).toBe(true)
    expect(reg.get(1, '@e12')?.frameId).toBe('F1')
  })
})

describe('RefRegistry — 轻度抖动重绑 / 明确 stale', () => {
  it('节点被整批换掉、但 fingerprint 唯一命中 → 重绑并标 rebound', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })

    const replacement: El = { tag: 'button', name: 'Next page', role: 'button', backend: 9, attrs: {} }
    const f2 = fakePage({ els: [replacement], scanHits: [replacement] })
    const r = await reg.resolve(f2.page, { tabId: 1, ref: '@e12', n: 12 })
    expect(r).toMatchObject({ ok: true, rebound: true })
    expect(replacement.attrs[REF_TOKEN_ATTRIBUTE]).toBe('e12')
    expect(reg.get(1, '@e12')?.backendNodeId).toBe(9)
  })

  it('节点被替换但 fingerprint 命中多个 → ref-stale，绝不猜', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    const twinA = button(8, { attrs: {} })
    const twinB = button(9, { attrs: {} })
    const f2 = fakePage({ els: [twinA, twinB], scanHits: [twinA, twinB] })
    const r = await reg.resolve(f2.page, { tabId: 1, ref: '@e12', n: 12 })
    expect(r).toMatchObject({ ok: false, status: 'ref-stale', stale: 'not-unique' })
    if (!r.ok) expect(r.reason).toMatch(/唯一|不猜/)
  })

  it('节点没了、fingerprint 也找不到 → ref-stale', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    const f2 = fakePage({ els: [], scanHits: [] })
    const r = await reg.resolve(f2.page, { tabId: 1, ref: '@e12', n: 12 })
    expect(r).toMatchObject({ ok: false, status: 'ref-stale', stale: 'missing' })
  })

  it('导航后（documentToken 变）→ ref-stale，并要求重新 inventory', async () => {
    const f = fakePage({ els: [button(5)] })
    const reg = new RefRegistry()
    await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    f.setDoc('doc-two')
    const r = await reg.resolve(f.page, { tabId: 1, ref: '@e12', n: 12 })
    expect(r).toMatchObject({ ok: false, status: 'ref-stale', stale: 'document-changed' })
    if (!r.ok) expect(r.reason).toContain('inventory')
    expect(reg.get(1, '@e12')).toBeUndefined()
  })

  it('没有绑定、页面上也没有那个编号 → ref-stale', async () => {
    const f = fakePage({ els: [] })
    const reg = new RefRegistry()
    const r = await reg.resolve(f.page, { tabId: 1, ref: '@e99', n: 99 })
    expect(r).toMatchObject({ ok: false, status: 'ref-stale', stale: 'missing' })
  })
})

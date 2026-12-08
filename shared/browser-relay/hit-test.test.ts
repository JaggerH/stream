import { describe, it, expect } from 'vitest'
import { hitTest, type HitTestCdp } from './hit-test.ts'

/**
 * 假 CDP：只实现进程侧命中校验用到的那几条命令，形状对着真 Chromium 抄
 * （`DOM.describeNode` 的 `{node:{nodeId,backendNodeId,parentId,children}}`、
 * `DOM.getNodeForLocation` 的 `{backendNodeId}`）。测的是「我们问了什么、怎么判」，
 * 不是 Chromium 自己。
 */
interface FakeNode {
  nodeId: number
  backendNodeId: number
  tag: string
  id?: string
  text?: string
  attrs?: Record<string, string>
  style?: Record<string, string>
  parent?: FakeNode
  children?: FakeNode[]
}

function makeTree() {
  let nodeId = 1
  let backend = 100
  const n = (tag: string, opts: Partial<FakeNode> & { parent?: FakeNode } = {}): FakeNode => {
    const node: FakeNode = { nodeId: nodeId++, backendNodeId: backend++, tag, ...opts }
    if (opts.parent) {
      node.parent = opts.parent
      ;(opts.parent.children ??= []).push(node)
    }
    return node
  }
  const html = n('html')
  const body = n('body', { parent: html })
  const banner = n('div', { id: 'consent-banner', text: 'We use cookies', parent: body })
  const button = n('button', { id: 'next', text: 'Next page', parent: body })
  const label = n('span', { text: 'Next page', parent: button })
  const wrapper = n('div', { id: 'wrap', parent: body })
  const deep = n('button', { id: 'deep', text: 'Deep', parent: wrapper })
  const nodes = [html, body, banner, button, label, wrapper, deep]
  return { html, body, banner, button, label, wrapper, deep, nodes }
}

function fakeCdp(opts: {
  selectorMap: Record<string, FakeNode>
  nodes: FakeNode[]
  hit?: FakeNode | 'error' | 'none'
}): HitTestCdp & { calls: Array<{ method: string; params: any }> } {
  const calls: Array<{ method: string; params: any }> = []
  const byBackend = new Map(opts.nodes.map((n) => [n.backendNodeId, n]))
  const byNodeId = new Map(opts.nodes.map((n) => [n.nodeId, n]))
  const shape = (node: FakeNode, depth: number): any => ({
    nodeId: node.nodeId,
    backendNodeId: node.backendNodeId,
    nodeName: node.tag.toUpperCase(),
    ...(node.id ? { attributes: ['id', node.id] } : {}),
    ...(node.parent ? { parentId: node.parent.nodeId } : {}),
    ...(depth > 0 && node.children?.length
      ? { children: node.children.map((c) => shape(c, depth - 1)) }
      : {}),
  })
  return {
    calls,
    async cdp<T>(method: string, params?: any): Promise<T> {
      calls.push({ method, params })
      switch (method) {
        case 'DOM.enable':
        case 'CSS.enable':
          return {} as T
        case 'DOM.getDocument':
          return { root: { nodeId: 1, backendNodeId: 100 } } as T
        case 'Runtime.evaluate': {
          const m = /document\.querySelector\((".*")\)/.exec(String(params?.expression ?? ''))
          const sel = m ? (JSON.parse(m[1]!) as string) : ''
          const node = opts.selectorMap[sel]
          return { result: node ? { objectId: `obj:${node.nodeId}` } : {} } as T
        }
        case 'DOM.requestNode': {
          const id = Number(String(params?.objectId ?? '').replace('obj:', ''))
          const node = byNodeId.get(id)
          if (!node) throw new Error('Could not find node with given id')
          return { nodeId: node.nodeId } as T
        }
        case 'DOM.describeNode': {
          const node =
            typeof params?.nodeId === 'number'
              ? byNodeId.get(params.nodeId)
              : typeof params?.backendNodeId === 'number'
                ? byBackend.get(params.backendNodeId)
                : undefined
          if (!node) throw new Error('Could not find node with given id')
          return { node: shape(node, Number(params?.depth ?? 0)) } as T
        }
        case 'DOM.getAttributes': {
          const node = byNodeId.get(params?.nodeId)
          if (!node) throw new Error('Could not find node with given id')
          const flat: string[] = []
          if (node.id) flat.push('id', node.id)
          for (const [k, v] of Object.entries(node.attrs ?? {})) flat.push(k, v)
          return { attributes: flat } as T
        }
        case 'CSS.getComputedStyleForNode': {
          const node = byNodeId.get(params?.nodeId)
          if (!node) throw new Error('Could not find node with given id')
          const style = { display: 'block', visibility: 'visible', opacity: '1', 'pointer-events': 'auto', ...(node.style ?? {}) }
          return { computedStyle: Object.entries(style).map(([name, value]) => ({ name, value })) } as T
        }
        case 'DOM.getNodeForLocation': {
          if (opts.hit === 'error') throw new Error('DOM.getNodeForLocation is not supported')
          if (!opts.hit || opts.hit === 'none') return {} as T
          return { backendNodeId: opts.hit.backendNodeId, frameId: 'F' } as T
        }
        case 'DOM.getOuterHTML': {
          const node = byBackend.get(params?.backendNodeId)
          return { outerHTML: `<${node?.tag ?? 'div'}>${node?.text ?? ''}</${node?.tag ?? 'div'}>` } as T
        }
        case 'DOM.resolveNode': {
          const node = byBackend.get(params?.backendNodeId)
          return { object: node ? { objectId: `obj:${node.nodeId}` } : {} } as T
        }
        case 'Runtime.callFunctionOn':
          return { result: { value: [] } } as T
        default:
          throw new Error(`unexpected CDP method ${method}`)
      }
    },
  }
}

const VIEWPORT = { w: 1280, h: 720 }

function setup(hit?: FakeNode | 'error' | 'none') {
  const t = makeTree()
  const page = fakeCdp({
    selectorMap: { '#next': t.button, '#label': t.label, '#deep': t.deep },
    nodes: t.nodes,
    hit: hit ?? t.button,
  })
  return { t, page }
}

describe('hitTest — 浏览器进程侧命中与遮挡', () => {
  it('命中节点就是目标 → ok', async () => {
    const { t, page } = setup()
    const r = await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
    expect(r).toEqual({ kind: 'ok', evidence: 'process' })
    expect(t.button.backendNodeId).toBeGreaterThan(0)
  })

  it('命中节点的目标是子孙 → ok（点在按钮里的 <span> 上）', async () => {
    const { t, page } = setup()
    const page2 = fakeCdp({ selectorMap: { '#next': t.button }, nodes: t.nodes, hit: t.label })
    const r = await hitTest(page2, '#next', { x: 260, y: 240 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('ok')
    expect(page.calls.length).toBe(0)
  })

  it('命中节点是目标的近祖先 → ok（pointer-events:none 的装饰层，接收者是它的祖先）', async () => {
    const { t } = setup()
    const page = fakeCdp({ selectorMap: { '#label': t.label }, nodes: t.nodes, hit: t.button })
    const r = await hitTest(page, '#label', { x: 260, y: 240 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('ok')
  })

  it('命中遮罩 → occluded，并给出遮挡物描述', async () => {
    const { t } = setup()
    const page = fakeCdp({ selectorMap: { '#next': t.button }, nodes: t.nodes, hit: t.banner })
    const r = await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('blocked')
    if (r.kind === 'blocked') {
      expect(r.evidence).toBe('process')
      expect(r.code).toBe('occluded')
      expect(r.occluder).toMatchObject({ tag: 'div', id: 'consent-banner' })
      expect(r.reason).toContain('consent-banner')
    }
  })

  it('display:none / visibility:hidden / opacity:0 → hidden', async () => {
    for (const style of [{ display: 'none' }, { visibility: 'hidden' }, { opacity: '0' }] as Array<Record<string, string>>) {
      const t = makeTree()
      t.button.style = style
      const page = fakeCdp({ selectorMap: { '#next': t.button }, nodes: t.nodes, hit: t.button })
      const r = await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
      expect(r.kind).toBe('blocked')
      if (r.kind === 'blocked') expect(r.code).toBe('hidden')
    }
  })

  it('祖先 display:none → hidden（目标自己没有盒，进程侧也不该放过）', async () => {
    const { t } = setup()
    t.wrapper.style = { display: 'none' }
    const page = fakeCdp({ selectorMap: { '#deep': t.deep }, nodes: t.nodes, hit: t.deep })
    const r = await hitTest(page, '#deep', { x: 10, y: 10 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('blocked')
    if (r.kind === 'blocked') expect(r.code).toBe('hidden')
  })

  it('点在视口外 → outside_viewport，且不去问浏览器命中（省一跳）', async () => {
    const { page } = setup()
    const r = await hitTest(page, '#next', { x: 1500, y: 10 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('blocked')
    if (r.kind === 'blocked') expect(r.code).toBe('outside_viewport')
    expect(page.calls.some((c) => c.method === 'DOM.getNodeForLocation')).toBe(false)
  })

  it('disabled / aria-disabled → disabled', async () => {
    for (const attrs of [{ disabled: '' }, { 'aria-disabled': 'true' }] as Array<Record<string, string>>) {
      const t = makeTree()
      t.button.attrs = attrs
      const page = fakeCdp({ selectorMap: { '#next': t.button }, nodes: t.nodes, hit: t.button })
      const r = await hitTest(page, '#next', { x: 1, y: 1 }, { viewport: VIEWPORT })
      expect(r.kind).toBe('blocked')
      if (r.kind === 'blocked') expect(r.code).toBe('disabled')
    }
  })

  it('pointer-events:none 的覆盖层不算遮挡：尊重 pointer-events（真 Chromium 上这个参数是反的）', async () => {
    const { page } = setup()
    const r = await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('ok')
    const hit = page.calls.find((c) => c.method === 'DOM.getNodeForLocation')!
    // `ignorePointerEventsNone:true` 会让 pointer-events:none 的装饰层重新参与命中（实测），
    // 所以这里必须是 false。
    expect(hit.params).toMatchObject({ ignorePointerEventsNone: false, includeUserAgentShadowDOM: false })
  })

  it('DOM.getNodeForLocation 报错 → 回退 {evidence:page}，不误杀', async () => {
    const { page } = setup('error')
    const r = await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
    expect(r).toMatchObject({ kind: 'unavailable', evidence: 'page' })
    if (r.kind === 'unavailable') expect(r.reason).toBeTruthy()
  })

  it('拿不到目标对象 → 回退 {evidence:page}', async () => {
    const t = makeTree()
    const page = fakeCdp({ selectorMap: {}, nodes: t.nodes, hit: t.button })
    const r = await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
    expect(r.kind).toBe('unavailable')
    expect(r.evidence).toBe('page')
  })

  it('每次校验都按需 enable DOM / CSS（SoftDetach 重连后不依赖记忆）', async () => {
    const { page } = setup()
    await hitTest(page, '#next', { x: 250, y: 236 }, { viewport: VIEWPORT })
    expect(page.calls.some((c) => c.method === 'DOM.enable')).toBe(true)
    expect(page.calls.some((c) => c.method === 'CSS.enable')).toBe(true)
  })
})

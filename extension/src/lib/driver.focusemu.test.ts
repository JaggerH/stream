import { describe, it, expect, vi } from 'vitest'
type Origin = 'created' | 'probe' | 'adopted'

// 焦点仿真收口（B1-T4）：自建（created/probe）在 attach 时开；用户拖入的 adopted 只在
// 第一次 Input.* 前开（纯读取不改变页面观感）；幂等；focus_emulation=false 一次都不发。

type Tab = { id: number; windowId: number; groupId: number; url: string; title: string; active: boolean }

function makeChrome(config?: Record<string, unknown>) {
  const local: Record<string, unknown> = { config: { baseUrl: '', domains: [], autoSync: true, ...config } }
  const session: Record<string, unknown> = {}
  const tabs = new Map<number, Tab>()
  for (const id of [5, 6]) tabs.set(id, { id, windowId: 1, groupId: -1, url: 'https://a.test/', title: 'A', active: id === 5 })
  const sent: Array<{ method: string; params?: unknown }> = []
  const store = (bag: Record<string, unknown>) => ({
    get: vi.fn(async (key: string | string[]) =>
      Object.fromEntries((Array.isArray(key) ? key : [key]).map((k) => [k, bag[k]])),
    ),
    set: vi.fn(async (obj: Record<string, unknown>) => void Object.assign(bag, obj)),
    remove: vi.fn(async () => {}),
  })
  const chrome = {
    storage: { session: store(session), local: store(local), onChanged: { addListener: vi.fn() } },
    windows: {
      getAll: vi.fn(async () => [{ id: 1 }]),
      get: vi.fn(async (id: number) => ({ id })),
      create: vi.fn(),
      update: vi.fn(async () => ({})),
      remove: vi.fn(async () => {}),
    },
    tabs: {
      get: vi.fn(async (id: number) => {
        const t = tabs.get(id)
        if (!t) throw new Error(`No tab ${id}`)
        return { ...t }
      }),
      query: vi.fn(async (q: { groupId?: number } = {}) => [...tabs.values()].filter((t) => q.groupId == null || t.groupId === q.groupId)),
      create: vi.fn(),
      group: vi.fn(async (o: { groupId?: number; tabIds: number[] }) => {
        for (const id of o.tabIds) tabs.get(id)!.groupId = o.groupId ?? 777
        return o.groupId ?? 777
      }),
      update: vi.fn(async () => ({})),
      ungroup: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      move: vi.fn(async () => ({})),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      onCreated: { addListener: vi.fn() },
    },
    tabGroups: {
      update: vi.fn(async () => ({})),
      get: vi.fn(async () => ({ id: 777, windowId: 1 })),
      query: vi.fn(async () => [{ id: 777, windowId: 1, title: 'Stream' }]),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_t: unknown, method: string, params?: unknown) => {
        sent.push({ method, params })
        return {}
      }),
      onEvent: { addListener: vi.fn() },
      onDetach: { addListener: vi.fn() },
    },
    cookies: { getAll: vi.fn(async () => []) },
    runtime: { onMessage: { addListener: vi.fn() }, lastError: undefined },
    system: { display: { getInfo: vi.fn(async () => []) } },
  }
  return { chrome, sent }
}

async function load(config?: Record<string, unknown>) {
  const m = makeChrome(config)
  vi.stubGlobal('chrome', m.chrome)
  vi.resetModules()
  const mod = await import('./driver.ts')
  const member = async (id: number, origin: Origin) => mod.addTabToGroup(id, origin)
  return { ...mod, sent: m.sent, member }
}

const focusCalls = (sent: Array<{ method: string; params?: unknown }>) => sent.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled')

describe('焦点仿真按标签出身收口', () => {
  it('created / probe：attach 时就发', async () => {
    for (const origin of ['created', 'probe'] as const) {
      const m = await load()
      await m.member(5, origin)
      m.sent.length = 0
      await m.dispatch({ id: 1, tabId: 5, method: 'Runtime.evaluate', params: { expression: '1' } })
      expect(focusCalls(m.sent), origin).toHaveLength(1)
      expect(focusCalls(m.sent)[0]!.params).toEqual({ enabled: true })
    }
  })

  it('adopted：纯读取不发；第一次 Input.* 前才发（幂等）', async () => {
    const m = await load()
    await m.member(6, 'adopted')
    m.sent.length = 0
    await m.dispatch({ id: 1, tabId: 6, method: 'Runtime.evaluate', params: { expression: '1' } })
    expect(focusCalls(m.sent)).toHaveLength(0)

    await m.dispatch({ id: 2, tabId: 6, method: 'Input.dispatchKeyEvent', params: {} })
    expect(focusCalls(m.sent)).toHaveLength(1)
    const iFocus = m.sent.findIndex((c) => c.method === 'Emulation.setFocusEmulationEnabled')
    const iInput = m.sent.findIndex((c) => c.method === 'Input.dispatchKeyEvent')
    expect(iFocus).toBeLessThan(iInput)

    await m.dispatch({ id: 3, tabId: 6, method: 'Input.dispatchMouseEvent', params: {} })
    expect(focusCalls(m.sent)).toHaveLength(1) // 幂等
  })

  it('focus_emulation=false：自建与 adopted 都不发（旧行为）', async () => {
    const m = await load({ focus_emulation: false })
    await m.member(5, 'created')
    await m.member(6, 'adopted')
    m.sent.length = 0
    await m.dispatch({ id: 1, tabId: 5, method: 'Runtime.evaluate', params: { expression: '1' } })
    await m.dispatch({ id: 2, tabId: 6, method: 'Input.dispatchKeyEvent', params: {} })
    expect(focusCalls(m.sent)).toHaveLength(0)
  })
})

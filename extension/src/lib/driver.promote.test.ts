import { describe, it, expect, vi } from 'vitest'

// promoteTab（B1-T4）：人工接管的显式入口 —— 切标签 **且** 抬窗口。
// 只对组内标签生效；组外/不存在一律拒绝且不动作。activateTab 的旧行为不变（只切标签）。

type Tab = { id: number; windowId: number; groupId: number; url: string; title: string; active: boolean }

function makeChrome() {
  const local: Record<string, unknown> = {}
  const session: Record<string, unknown> = {}
  const tabs = new Map<number, Tab>([
    [5, { id: 5, windowId: 3, groupId: -1, url: 'https://a.test/', title: 'A', active: true }],
    [9, { id: 9, windowId: 4, groupId: -1, url: 'https://b.test/', title: 'B', active: false }],
  ])
  const calls = { updated: [] as number[], focused: [] as number[] }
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
      getAll: vi.fn(async () => [{ id: 3 }, { id: 4 }]),
      get: vi.fn(async (id: number) => ({ id })),
      create: vi.fn(),
      update: vi.fn(async (id: number) => {
        calls.focused.push(id)
        return { id }
      }),
      remove: vi.fn(async () => {}),
    },
    tabs: {
      get: vi.fn(async (id: number) => {
        const t = tabs.get(id)
        if (!t) throw new Error(`No tab ${id}`)
        return { ...t }
      }),
      query: vi.fn(async (q: { active?: boolean; groupId?: number } = {}) =>
        [...tabs.values()].filter((t) => (q.groupId == null || t.groupId === q.groupId) && (q.active == null || t.active === q.active)),
      ),
      create: vi.fn(),
      group: vi.fn(async (o: { groupId?: number; tabIds: number[] }) => {
        for (const id of o.tabIds) tabs.get(id)!.groupId = o.groupId ?? 777
        return o.groupId ?? 777
      }),
      update: vi.fn(async (id: number, props: { active?: boolean }) => {
        calls.updated.push(id)
        if (props.active) for (const t of tabs.values()) t.active = t.id === id
        return { id }
      }),
      ungroup: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      move: vi.fn(async () => ({})),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      onCreated: { addListener: vi.fn() },
    },
    tabGroups: {
      update: vi.fn(async () => ({})),
      get: vi.fn(async () => ({ id: 777, windowId: 3 })),
      query: vi.fn(async () => [{ id: 777, windowId: 3, title: 'Stream' }]),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async () => ({})),
      onEvent: { addListener: vi.fn() },
      onDetach: { addListener: vi.fn() },
    },
    cookies: { getAll: vi.fn(async () => []) },
    runtime: { onMessage: { addListener: vi.fn() }, lastError: undefined },
    system: { display: { getInfo: vi.fn(async () => []) } },
  }
  return { chrome, calls, tabs }
}

async function load() {
  const m = makeChrome()
  vi.stubGlobal('chrome', m.chrome)
  vi.resetModules()
  const mod = await import('./driver.ts')
  return { ...mod, ...m }
}

describe('promoteTab：显式人工接管', () => {
  it('组内标签 → tabs.update{active:true} 且 windows.update{focused:true}', async () => {
    const m = await load()
    await m.addTabToGroup(5, 'created')
    const res = await m.dispatch({ id: 1, op: 'promoteTab', tabId: 5 })
    expect(res.error).toBeUndefined()
    expect(res.result).toEqual({ promoted: true })
    expect(m.calls.updated).toEqual([5])
    expect(m.calls.focused).toEqual([3])
  })

  it('组外 / 不存在 → 拒绝且不动作', async () => {
    const m = await load()
    const outside = await m.dispatch({ id: 1, op: 'promoteTab', tabId: 9 })
    expect(outside.error).toMatch(/not in the session tab group/)
    const missing = await m.dispatch({ id: 2, op: 'promoteTab', tabId: 404 })
    expect(missing.error).toMatch(/not in the session tab group/)
    expect(m.calls.updated).toEqual([])
    expect(m.calls.focused).toEqual([])
  })

  it('activateTab 的旧行为不变：只切标签、不抬窗口', async () => {
    const m = await load()
    await m.addTabToGroup(5, 'created')
    const res = await m.dispatch({ id: 1, op: 'activateTab', tabId: 5 })
    expect(res.result).toEqual({ restored: true })
    expect(m.calls.updated).toEqual([5])
    expect(m.calls.focused).toEqual([])
  })
})

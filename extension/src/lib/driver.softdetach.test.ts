import { describe, it, expect, vi, afterEach } from 'vitest'

// chrome.debugger 空闲软断开（B1-T3）：没有租约且空闲超时 → detach；下一条命令透明重连。
// 租约 = 在途命令 / 活跃订阅 / 正在盯 beforeunload 的关标签。用户点「取消」→ BlockedByUser，
// 之后不再自动重连（绝不为了一条后台命令和用户的取消按钮对抗）。

type Tab = { id: number; windowId: number; groupId: number; url: string; title: string; active: boolean }

function makeChrome(opts: { config?: Record<string, unknown> } = {}) {
  const session: Record<string, unknown> = {}
  const local: Record<string, unknown> = { config: { baseUrl: '', domains: [], autoSync: true, ...opts.config } }
  const tabs = new Map<number, Tab>([[5, { id: 5, windowId: 1, groupId: -1, url: 'https://a.test/', title: 'A', active: true }]])
  const attach = vi.fn(async () => {})
  const detach = vi.fn(async () => {})
  const sent: Array<{ method: string; params?: unknown }> = []
  let held: { method: string; resolve: () => void } | null = null
  const sendCommand = vi.fn(async (_target: unknown, method: string, params?: unknown) => {
    sent.push({ method, params })
    if (held && held.method === method) {
      await new Promise<void>((r) => (held!.resolve = r))
    }
    return {}
  })
  const store = (bag: Record<string, unknown>) => ({
    get: vi.fn(async (key: string | string[]) =>
      Object.fromEntries((Array.isArray(key) ? key : [key]).map((k) => [k, bag[k]])),
    ),
    set: vi.fn(async (obj: Record<string, unknown>) => void Object.assign(bag, obj)),
    remove: vi.fn(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) delete bag[k]
    }),
  })
  const onDetach = { addListener: vi.fn() }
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
      create: vi.fn(async (o: { url: string }) => {
        const t: Tab = { id: 99, windowId: 1, groupId: -1, url: o.url, title: '', active: false }
        tabs.set(t.id, t)
        return t
      }),
      group: vi.fn(async (o: { groupId?: number; tabIds: number[] }) => {
        for (const id of o.tabIds) tabs.get(id)!.groupId = o.groupId ?? 777
        return o.groupId ?? 777
      }),
      ungroup: vi.fn(async (id: number) => void (tabs.get(id)!.groupId = -1)),
      update: vi.fn(async () => ({})),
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
      attach,
      detach,
      sendCommand,
      onEvent: { addListener: vi.fn() },
      onDetach,
    },
    cookies: { getAll: vi.fn(async () => []) },
    runtime: { onMessage: { addListener: vi.fn() }, lastError: undefined },
    system: { display: { getInfo: vi.fn(async () => []) } },
  }
  return {
    chrome,
    tabs,
    local,
    attach,
    detach,
    sent,
    hold(method: string) {
      held = { method, resolve: () => {} }
    },
    release() {
      held?.resolve()
      held = null
    },
    detachListener: () => onDetach.addListener.mock.calls[0]![0] as (source: { tabId?: number }, reason?: string) => void,
  }
}

async function load(opts: { config?: Record<string, unknown> } = {}) {
  const m = makeChrome(opts)
  vi.stubGlobal('chrome', m.chrome)
  vi.resetModules()
  const mod = await import('./driver.ts')
  await mod.addTabToGroup(5, 'created')
  return { ...mod, ...m }
}

afterEach(() => {
  vi.useRealTimers()
})

const cmd = { tabId: 5, method: 'Runtime.evaluate', params: { expression: '1' } }

describe('SoftDetach 状态机', () => {
  it('空闲前不 detach；跨过 idle 阈值一定 detach', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await load({ config: { debugger: { idle_ms: 60_000 } } })
    await m.dispatch({ id: 1, ...cmd })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(m.detach).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(m.detach).toHaveBeenCalledWith({ tabId: 5 })
  })

  it('在途命令期间不 detach；命令回来后重新计时', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await load({ config: { debugger: { idle_ms: 60_000 } } })
    m.hold('Runtime.evaluate')
    const pending = m.dispatch({ id: 1, ...cmd })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(m.detach).not.toHaveBeenCalled()
    m.release()
    await pending
    await vi.advanceTimersByTimeAsync(59_000)
    expect(m.detach).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(m.detach).toHaveBeenCalled()
  })

  it('活跃订阅是租约：不 detach；退订后重新计时', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await load({ config: { debugger: { idle_ms: 60_000 } } })
    const sub = (await m.dispatch({ id: 1, op: 'subscribe', tabId: 5, domains: ['Page'] })).result as { subscriptionId: number }
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(m.detach).not.toHaveBeenCalled()
    await m.dispatch({ id: 2, op: 'unsubscribe', subscriptionId: sub.subscriptionId })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(m.detach).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(m.detach).toHaveBeenCalled()
  })

  it('正在盯 beforeunload 的关标签（closingTabs）不 detach', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await load({ config: { debugger: { idle_ms: 60_000 } } })
    let releaseRemove!: () => void
    m.chrome.tabs.remove = vi.fn(() => new Promise<void>((r) => (releaseRemove = r))) as never
    const closing = m.dispatch({ id: 1, op: 'closeTab', tabId: 5 })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(m.detach).not.toHaveBeenCalled()
    releaseRemove()
    await closing
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    // 关完之后标签已经没了；detach 是收尾的空操作，但空闲 detach 不会在关的过程中插进来。
    expect(m.detach.mock.calls.length).toBeGreaterThan(0)
  })

  it('soft detach 后下一条命令透明重连，并重放 lifecycle / auto-attach / 订阅域 enable', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await load({ config: { debugger: { idle_ms: 60_000 } } })
    await m.dispatch({ id: 1, op: 'subscribe', tabId: 5, domains: ['Page'] })
    // 模拟浏览器侧断开（用户可能切走了 devtools），订阅表保留 → 下一条命令重连并重新 enable。
    m.detachListener()({ tabId: 5 }, 'target_closed')
    m.sent.length = 0
    const res = await m.dispatch({ id: 3, ...cmd })
    expect(res.error).toBeUndefined()
    expect(m.attach.mock.calls.length).toBeGreaterThan(1)
    const methods = m.sent.map((c) => c.method)
    expect(methods).toContain('Page.setWebLifecycleState')
    expect(methods).toContain('Target.setAutoAttach')
    expect(methods).toContain('Page.enable')
    expect(methods).toContain('Runtime.evaluate')
  })

  it('用户点「取消」→ BlockedByUser：下一条命令报 debugger-canceled-by-user 且不再 attach', async () => {
    const m = await load()
    await m.dispatch({ id: 1, ...cmd })
    const before = m.attach.mock.calls.length
    m.detachListener()({ tabId: 5 }, 'canceled_by_user')
    const res = await m.dispatch({ id: 2, ...cmd })
    expect(res.error).toMatch(/debugger-canceled-by-user/)
    expect(m.attach.mock.calls.length).toBe(before)
  })

  it('target_closed → Detached，下一条命令正常重连、不报错', async () => {
    const m = await load()
    await m.dispatch({ id: 1, ...cmd })
    m.detachListener()({ tabId: 5 }, 'target_closed')
    const res = await m.dispatch({ id: 2, ...cmd })
    expect(res.error).toBeUndefined()
  })

  it('debugger.soft_detach=false → 永不自动 detach（旧行为）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await load({ config: { debugger: { soft_detach: false, idle_ms: 60_000 } } })
    await m.dispatch({ id: 1, ...cmd })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(m.detach).not.toHaveBeenCalled()
  })

  it('SW 重启（状态表为空）后下一条命令正常 attach；Chrome 回 already attached 按成功处理', async () => {
    const m = await load()
    m.attach.mockRejectedValueOnce(new Error('Another debugger is already attached to the tab'))
    const res = await m.dispatch({ id: 1, ...cmd })
    expect(res.error).toBeUndefined()
  })
})

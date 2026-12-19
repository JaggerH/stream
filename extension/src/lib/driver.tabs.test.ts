import { describe, it, expect, vi } from 'vitest'

// newTab 的落点协议（设计稿 §3.2）：`mode` 显式优先，`background` 是旧字段。
// 旧客户端语义不变：无 mode 时 background:false（或缺席）= 前台，background:true = 后台。
// 新后端一律发 mode，不会再落到兼容映射里。

type Tab = { id: number; url: string; title: string; windowId: number; groupId: number }

function makeChrome() {
  const calls = {
    created: [] as Array<{ url: string; active?: boolean; windowId?: number }>,
    updated: [] as number[],
    focused: [] as number[],
    windowOpts: [] as Array<Record<string, unknown>>,
  }
  let nextTab = 10
  const tabs: Tab[] = []
  const windows = [1]
  const local: Record<string, unknown> = {}
  const chrome = {
    storage: {
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      local: {
        get: vi.fn(async (key: string) => ({ [key]: local[key] })),
        set: vi.fn(async (obj: Record<string, unknown>) => void Object.assign(local, obj)),
        remove: vi.fn(async () => {}),
      },
      onChanged: { addListener: vi.fn() },
    },
    windows: {
      getAll: vi.fn(async () => windows.map((id) => ({ id }))),
      get: vi.fn(async (id: number) => {
        if (!windows.includes(id)) throw new Error(`No window with id: ${id}`)
        return { id }
      }),
      create: vi.fn(async (opts: { url: string; focused?: boolean }) => {
        calls.windowOpts.push(opts)
        const win = Math.max(...windows) + 1
        windows.push(win)
        const t: Tab = { id: nextTab++, url: opts.url, title: 'T', windowId: win, groupId: -1 }
        tabs.push(t)
        return { id: win, tabs: [{ ...t }] }
      }),
      update: vi.fn(async (id: number) => {
        calls.focused.push(id)
        return { id }
      }),
    },
    tabs: {
      create: vi.fn(async (opts: { url: string; active?: boolean; windowId?: number }) => {
        calls.created.push(opts)
        const t: Tab = { id: nextTab++, url: opts.url, title: 'T', windowId: opts.windowId ?? 1, groupId: -1 }
        tabs.push(t)
        return { ...t }
      }),
      get: vi.fn(async (id: number) => {
        const t = tabs.find((x) => x.id === id)
        if (!t) throw new Error(`No tab with id: ${id}`)
        return { ...t }
      }),
      query: vi.fn(async () => tabs.map((t) => ({ ...t }))),
      update: vi.fn(async (id: number) => {
        calls.updated.push(id)
        return { id }
      }),
      group: vi.fn(async (opts: { groupId?: number; tabIds: number[] }) => {
        const gid = opts.groupId ?? 777
        for (const t of tabs) if (opts.tabIds.includes(t.id)) t.groupId = gid
        return gid
      }),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      onCreated: { addListener: vi.fn() },
    },
    tabGroups: {
      update: vi.fn(async () => ({})),
      query: vi.fn(async () => []),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_t: unknown, method: string) =>
        method === 'Runtime.evaluate'
          ? { result: { value: JSON.stringify({ rs: 'complete', href: 'https://a.test/' }) } }
          : {},
      ),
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
  return { dispatch: (await import('./driver.ts')).dispatch, ...m }
}

describe('newTab 落点：mode 优先，background 保持旧语义', () => {
  it('background:true → 后台标签（active:false）', async () => {
    const { dispatch, calls } = await load()
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', background: true })
    expect(res.error).toBeUndefined()
    expect(calls.created.at(-1)?.active).toBe(false)
    expect((res.result as { mode: string }).mode).toBe('background-tab')
  })

  it('background:false（无 mode）→ 前台（旧语义，不能悄悄换义）', async () => {
    const { dispatch, calls } = await load()
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', background: false })
    expect(res.error).toBeUndefined()
    expect(calls.created.at(-1)?.active).toBe(true)
    expect((res.result as { mode: string }).mode).toBe('foreground')
  })

  it('mode:background-tab → 后台标签，即使 background:false', async () => {
    const { dispatch, calls } = await load()
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', background: false, mode: 'background-tab' })
    expect(res.error).toBeUndefined()
    expect(calls.created.at(-1)?.active).toBe(false)
    expect((res.result as { mode: string }).mode).toBe('background-tab')
  })

  it('mode:foreground → 前台，即使 background:true', async () => {
    const { dispatch, calls } = await load()
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', background: true, mode: 'foreground' })
    expect(res.error).toBeUndefined()
    expect(calls.created.at(-1)?.active).toBe(true)
    expect((res.result as { mode: string }).mode).toBe('foreground')
    // newTab 仍然不抬窗口（它只决定标签是否 active）；抬窗只属于 openTab foreground。
    expect(calls.focused).toEqual([])
  })

  it('mode:agent-window（默认开关关闭）→ 当前窗口后台标签，零 windows.create', async () => {
    const { dispatch, calls, chrome } = await load()
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' })
    expect(res.error).toBeUndefined()
    expect(chrome.windows.create).not.toHaveBeenCalled()
    expect(calls.created.at(-1)).toMatchObject({ url: 'https://a.test/', active: false })
    expect((res.result as { mode: string }).mode).toBe('background-tab')
    expect((res.result as { windowId?: number }).windowId).toBe(1)
  })

  it('mode:agent-window（开启 background.agent_window=auto）→ 非聚焦 Agent 窗口，用窗口自带的初始标签', async () => {
    const { dispatch, calls, chrome } = await load()
    await chrome.storage.local.set({ config: { background: { agent_window: 'auto' } } })
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' })
    expect(res.error).toBeUndefined()
    expect(calls.windowOpts[0]).toMatchObject({ focused: false, url: 'https://a.test/' })
    expect(calls.created).toEqual([])
    expect((res.result as { mode: string }).mode).toBe('agent-window')
    expect((res.result as { windowId?: number }).windowId).toBe(2)
  })

  it('mode:agent-window + 回滚开关 agent_lane_placement=foreground → 恢复前台标签', async () => {
    const { dispatch, calls, chrome } = await load()
    await chrome.storage.local.set({ config: { background: { agent_lane_placement: 'foreground' } } })
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' })
    expect(res.error).toBeUndefined()
    expect(chrome.windows.create).not.toHaveBeenCalled()
    expect(calls.created.at(-1)?.active).toBe(true)
    expect((res.result as { mode: string }).mode).toBe('foreground')
  })
})

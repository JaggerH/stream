import { describe, it, expect, vi } from 'vitest'

// 非聚焦 Agent Window（B1-T2）：需要真帧/可信输入的交互标签落在一扇独立窗口里。
// 硬门禁：窗口 `focused:false`、不改用户窗口的活动标签、不 `windows.update({focused:true})`。
// 每个绑定至多一扇；窗口被用户关掉就下一条命令重建；造不出来退回后台标签（绝不静默改前台）。

type Tab = { id: number; windowId: number; groupId: number; url: string; title: string; active: boolean }
type Group = { id: number; title?: string; windowId: number }

function makeChrome() {
  const session: Record<string, unknown> = {}
  const local: Record<string, unknown> = {}
  const windows = new Map<number, string>([[1, 'normal']])
  const tabs = new Map<number, Tab>()
  const groups = new Map<number, Group>()
  let nextTab = 100
  let nextWindow = 10
  let nextGroup = 700
  const calls = {
    windowsCreated: [] as Array<Record<string, unknown>>,
    windowsRemoved: [] as number[],
    tabsCreated: [] as Array<Record<string, unknown>>,
    focused: [] as number[],
    grouped: [] as Array<{ groupId?: number; tabIds: number[]; createProperties?: { windowId?: number } }>,
  }
  tabs.set(5, { id: 5, windowId: 1, groupId: -1, url: 'https://user.test/', title: 'user', active: true })
  const store = (bag: Record<string, unknown>) => ({
    get: vi.fn(async (key: string | string[]) =>
      Object.fromEntries((Array.isArray(key) ? key : [key]).map((k) => [k, bag[k]])),
    ),
    set: vi.fn(async (obj: Record<string, unknown>) => void Object.assign(bag, obj)),
    remove: vi.fn(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) delete bag[k]
    }),
  })
  const groupWindow = (gid: number) => groups.get(gid)?.windowId
  const chrome = {
    storage: { session: store(session), local: store(local), onChanged: { addListener: vi.fn() } },
    windows: {
      getAll: vi.fn(async () => [...windows].map(([id, type]) => ({ id, type, tabs: [...tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })) }))),
      get: vi.fn(async (id: number) => {
        if (!windows.has(id)) throw new Error(`No window with id: ${id}`)
        return { id, type: windows.get(id) }
      }),
      create: vi.fn(async (opts: { url: string; focused?: boolean }) => {
        calls.windowsCreated.push(opts)
        const id = nextWindow++
        windows.set(id, 'normal')
        const t: Tab = { id: nextTab++, windowId: id, groupId: -1, url: opts.url, title: 'T', active: true }
        tabs.set(t.id, t)
        return { id, tabs: [{ ...t }] }
      }),
      update: vi.fn(async (id: number) => {
        calls.focused.push(id)
        return { id }
      }),
      remove: vi.fn(async (id: number) => {
        calls.windowsRemoved.push(id)
        windows.delete(id)
        for (const t of [...tabs.values()]) if (t.windowId === id) tabs.delete(t.id)
      }),
    },
    tabs: {
      create: vi.fn(async (opts: { windowId?: number; url: string; active?: boolean }) => {
        calls.tabsCreated.push(opts)
        const win = opts.windowId ?? [...windows.keys()].find((w) => windows.get(w) === 'normal')!
        const t: Tab = { id: nextTab++, windowId: win, groupId: -1, url: opts.url, title: 'T', active: opts.active === true }
        tabs.set(t.id, t)
        return { ...t }
      }),
      get: vi.fn(async (id: number) => {
        const t = tabs.get(id)
        if (!t) throw new Error(`No tab with id: ${id}`)
        return { ...t }
      }),
      query: vi.fn(async (q: { groupId?: number; windowId?: number } = {}) =>
        [...tabs.values()].filter(
          (t) => (q.groupId == null || t.groupId === q.groupId) && (q.windowId == null || t.windowId === q.windowId),
        ),
      ),
      group: vi.fn(async (opts: { groupId?: number; tabIds: number[]; createProperties?: { windowId?: number } }) => {
        calls.grouped.push(opts)
        let gid: number
        let win: number
        if (opts.groupId != null) {
          gid = opts.groupId
          win = groupWindow(gid)!
        } else {
          gid = nextGroup++
          win = opts.createProperties?.windowId ?? tabs.get(opts.tabIds[0]!)!.windowId
          groups.set(gid, { id: gid, windowId: win })
        }
        for (const id of opts.tabIds) Object.assign(tabs.get(id)!, { groupId: gid, windowId: win })
        return gid
      }),
      move: vi.fn(async (id: number, props: { windowId?: number; index: number }) => {
        const t = tabs.get(id)!
        if (props.windowId != null) Object.assign(t, { windowId: props.windowId, groupId: -1 })
        return t
      }),
      update: vi.fn(async (id: number) => {
        for (const t of tabs.values()) t.active = t.id === id
        return { id }
      }),
      ungroup: vi.fn(async (id: number) => void (tabs.get(id)!.groupId = -1)),
      remove: vi.fn(async (id: number) => void tabs.delete(id)),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      onCreated: { addListener: vi.fn() },
    },
    tabGroups: {
      update: vi.fn(async (gid: number, p: { title?: string }) => {
        Object.assign(groups.get(gid)!, p)
        return groups.get(gid)
      }),
      get: vi.fn(async (gid: number) => {
        const g = groups.get(gid)
        if (!g) throw new Error(`No group with id: ${gid}`)
        return g
      }),
      query: vi.fn(async (q: { title?: string }) => [...groups.values()].filter((g) => q.title == null || g.title === q.title)),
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
  return { chrome, calls, windows, tabs, groups, local, nextTabId: () => nextTab }
}

async function load(opts: { agentWindow?: 'auto' | 'off' } = {}) {
  const m = makeChrome()
  if (opts.agentWindow !== undefined) {
    m.local.config = { baseUrl: '', domains: [], autoSync: true, background: { agent_window: opts.agentWindow } }
  }
  vi.stubGlobal('chrome', m.chrome)
  vi.resetModules()
  const mod = await import('./driver.ts')
  return { ...mod, ...m, mod }
}

const agentTab = (res: { result?: unknown }) => res.result as { tabId: number; mode: string; windowId?: number }

describe('默认关闭独立 Agent 窗口（当前窗口 Stream Tab Group）与开关动态切换', () => {
  it('默认配置下（未设置 storage）：newTab mode=agent-window 与 openTab 均在当前窗口建 background-tab 并入主窗 Stream 组，零 windows.create', async () => {
    const { dispatch, calls, tabs, groups, mod } = await load()

    const interactiveRes = await dispatch({
      id: 1,
      op: 'newTab',
      url: 'https://a.test/',
      waitUntil: 'load',
      mode: 'agent-window',
    })
    expect(interactiveRes.error).toBeUndefined()
    const interactive = agentTab(interactiveRes)
    expect(interactive.mode).toBe('background-tab')
    expect(interactive.windowId).toBe(1)

    const openRes = await dispatch({ id: 2, op: 'openTab', url: 'https://b.test/' })
    expect(openRes.error).toBeUndefined()
    const opened = agentTab(openRes)
    expect(opened.mode).toBe('background-tab')
    expect(opened.windowId).toBe(1)

    // 硬门禁：零 windows.create、零抬窗、不切用户活动标签
    expect(calls.windowsCreated).toEqual([])
    expect(calls.focused).toEqual([])
    expect(tabs.get(5)!.active).toBe(true)
    expect(calls.tabsCreated).toEqual([
      { url: 'https://a.test/', active: false },
      { url: 'https://b.test/', active: false },
    ])

    // 均归入主窗（window 1）的 Stream 标签组，且 interactive lane 记为 created（不因 SW 重启被当 probe 回收）
    const gidA = tabs.get(interactive.tabId)!.groupId
    const gidB = tabs.get(opened.tabId)!.groupId
    expect(gidA).toBeGreaterThan(0)
    expect(gidB).toBe(gidA)
    expect(groups.get(gidA)).toMatchObject({ windowId: 1, title: 'Stream' })
    expect(await mod.tabOrigin(interactive.tabId)).toBe('created')
    expect(await mod.tabOrigin(opened.tabId)).toBe('created')
  })

  it('在 storage 切换 agent_window=auto → openTab 与 interactive newTab 立即切到独立非聚焦窗口；关回 off 立即恢复单窗', async () => {
    const { dispatch, calls, chrome } = await load()

    // 开启独立 Agent 窗口（等价于 Popup 开关点击开启）
    await chrome.storage.local.set({
      config: { baseUrl: '', domains: [], autoSync: true, background: { agent_window: 'auto', agent_lane_placement: 'agent-window' } },
    })
    const openOn = agentTab(await dispatch({ id: 1, op: 'openTab', url: 'https://open-on.test/' }))
    const laneOn = agentTab(await dispatch({ id: 2, op: 'newTab', url: 'https://lane-on.test/', waitUntil: 'load', mode: 'agent-window' }))
    expect(openOn.mode).toBe('agent-window')
    expect(laneOn.mode).toBe('agent-window')
    expect(openOn.windowId).toBeGreaterThan(1)
    expect(laneOn.windowId).toBe(openOn.windowId)
    expect(calls.windowsCreated).toHaveLength(1)
    expect(calls.windowsCreated[0]).toMatchObject({ focused: false })

    // 关闭独立 Agent 窗口（等价于 Popup 开关点击关闭）
    await chrome.storage.local.set({
      config: { baseUrl: '', domains: [], autoSync: true, background: { agent_window: 'off', agent_lane_placement: 'background-tab' } },
    })
    const openOff = agentTab(await dispatch({ id: 3, op: 'openTab', url: 'https://open-off.test/' }))
    const laneOff = agentTab(await dispatch({ id: 4, op: 'newTab', url: 'https://lane-off.test/', waitUntil: 'load', mode: 'agent-window' }))
    expect(openOff.mode).toBe('background-tab')
    expect(laneOff.mode).toBe('background-tab')
    expect(openOff.windowId).toBe(1)
    expect(laneOff.windowId).toBe(1)
    // 没有再新建任何窗口
    expect(calls.windowsCreated).toHaveLength(1)
    expect(calls.focused).toEqual([])
  })
})

describe('Agent Window（开启开关后）：非聚焦、可复用、可重建', () => {
  it('第一次 agent-window：windows.create({focused:false})，不抬窗、不改用户活动标签', async () => {
    const { dispatch, calls, tabs } = await load({ agentWindow: 'auto' })
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' })
    expect(res.error).toBeUndefined()
    expect(calls.windowsCreated).toEqual([expect.objectContaining({ focused: false, url: 'https://a.test/' })])
    expect(calls.tabsCreated).toEqual([]) // 用窗口自带的初始标签
    expect(calls.focused).toEqual([])
    expect(calls.windowsRemoved).toEqual([])
    const r = agentTab(res)
    expect(r.mode).toBe('agent-window')
    expect(tabs.get(r.tabId!)!.windowId).toBe(r.windowId)
    // 用户自己的活动标签没被动过
    expect(tabs.get(5)!.active).toBe(true)
  })

  it('第二次复用同一扇窗：tabs.create({windowId, active:true})，不再造窗', async () => {
    const { dispatch, calls } = await load({ agentWindow: 'auto' })
    const first = agentTab(await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    const second = agentTab(await dispatch({ id: 2, op: 'newTab', url: 'https://b.test/', waitUntil: 'load', mode: 'agent-window' }))
    expect(second.windowId).toBe(first.windowId)
    expect(calls.windowsCreated).toHaveLength(1)
    expect(calls.tabsCreated.at(-1)).toMatchObject({ windowId: first.windowId, active: true })
    expect(calls.focused).toEqual([])
  })

  it('窗口被用户关掉 → 下一条命令重建', async () => {
    const { dispatch, calls, windows } = await load({ agentWindow: 'auto' })
    const first = agentTab(await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    await windows.delete(first.windowId!)
    // 用户关窗：标签也没了
    const second = agentTab(await dispatch({ id: 2, op: 'newTab', url: 'https://b.test/', waitUntil: 'load', mode: 'agent-window' }))
    expect(calls.windowsCreated).toHaveLength(2)
    expect(second.windowId).not.toBe(first.windowId)
  })

  it('每个绑定各自一扇，互不复用', async () => {
    const { dispatch, calls, runtime } = await load({ agentWindow: 'auto' })
    const other = runtime('paired:test', 'Other')
    const a = agentTab(await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    const b = agentTab(await dispatch({ id: 2, op: 'newTab', url: 'https://b.test/', waitUntil: 'load', mode: 'agent-window' }, other))
    expect(calls.windowsCreated).toHaveLength(2)
    expect(b.windowId).not.toBe(a.windowId)
  })

  it('releaseProfile 关掉只装着我们的标签的 Agent Window，用户窗口保留', async () => {
    const { dispatch, calls, windows } = await load({ agentWindow: 'auto' })
    const r = agentTab(await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    const out = await dispatch({ id: 2, op: 'releaseProfile' })
    expect(out.error).toBeUndefined()
    expect(calls.windowsRemoved).toContain(r.windowId)
    expect(windows.has(r.windowId!)).toBe(false)
    expect(windows.has(1)).toBe(true)
    expect((out.result as { closedTabs: number }).closedTabs).toBe(1)
  })

  it('造窗失败 → 退回后台标签，回执 mode:background-tab（绝不静默变前台）', async () => {
    const { dispatch, chrome, calls } = await load({ agentWindow: 'auto' })
    chrome.windows.create = vi.fn(async () => {
      throw new Error('nope')
    }) as unknown as typeof chrome.windows.create
    const res = await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' })
    expect(res.error).toBeUndefined()
    expect(agentTab(res).mode).toBe('background-tab')
    expect(calls.tabsCreated.at(-1)).toMatchObject({ active: false })
    expect(calls.focused).toEqual([])
  })
})

describe('多窗口标签组账本（开启开关后）：每扇窗至多一个 Stream 组', () => {
  /** 模拟用户把一张标签拖出组（真 chrome 触发 onUpdated 的 changeInfo.groupId）。 */
  async function dragOut(chrome: ReturnType<typeof makeChrome>['chrome'], tabId: number) {
    const listener = chrome.tabs.onUpdated.addListener.mock.calls[0]![0] as (
      tabId: number,
      change: { groupId?: number },
    ) => Promise<void> | void
    await listener(tabId, { groupId: -1 })
  }

  it('Agent Window 的标签进那扇窗自己的组；用户主组一个都不多、不搬窗', async () => {
    const { dispatch, groups, tabs, mod } = await load({ agentWindow: 'auto' })
    await mod.addTabToGroup(5, 'created') // 用户窗口里的主组成员
    const agent = agentTab(await dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    const main = tabs.get(5)!.groupId
    const agentGroup = tabs.get(agent.tabId!)!.groupId
    expect(agentGroup).not.toBe(main)
    expect(groups.get(main)!.windowId).toBe(1)
    expect(groups.get(agentGroup)!.windowId).toBe(agent.windowId)
    expect(groups.get(agentGroup)!.title).toBe('Stream')
    expect(tabs.get(5)).toMatchObject({ windowId: 1, groupId: main }) // 没有被挪进 Agent 窗
    const list = (await mod.dispatch({ id: 9, op: 'list' })).result as { tabs: Array<{ tabId: number; grouped: boolean }> }
    expect(list.tabs.map((t) => t.tabId).sort()).toEqual([5, agent.tabId!].sort())
    expect(list.tabs.every((t) => t.grouped)).toBe(true)
  })

  it('从任一组的成员拖出 = 撤销，另一组不受影响', async () => {
    const m = await load({ agentWindow: 'auto' })
    await m.mod.addTabToGroup(5, 'created')
    const agent = agentTab(await m.dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    await dragOut(m.chrome, agent.tabId!)
    expect(await m.mod.tabOrigin(agent.tabId!)).toBeUndefined()
    expect(await m.mod.tabOrigin(5)).toBe('created')
    expect(m.tabs.get(5)!.groupId).not.toBe(-1)

    await dragOut(m.chrome, 5)
    expect(await m.mod.tabOrigin(5)).toBeUndefined()
    expect(m.tabs.get(agent.tabId!)!.groupId).not.toBe(-1) // 之前拖出的那张早就退出账本了
  })

  it('用户关掉 Agent Window → 它的组与成员从账本清掉，主组不动', async () => {
    const m = await load({ agentWindow: 'auto' })
    await m.mod.addTabToGroup(5, 'created')
    const main = m.tabs.get(5)!.groupId
    const agent = agentTab(await m.dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    await m.chrome.windows.remove(agent.windowId!)
    await m.mod.reconcileOnWake()
    expect(await m.mod.tabOrigin(agent.tabId!)).toBeUndefined()
    expect(await m.mod.tabOrigin(5)).toBe('created')
    expect(m.tabs.get(5)).toMatchObject({ windowId: 1, groupId: main })
    expect((await m.mod.groupMembers()).map((x) => x.tabId)).toEqual([5])
  })

  it('账本丢了但两扇窗里各有一个同名组 → 按窗口归属分别认领', async () => {
    const m = await load({ agentWindow: 'auto' })
    await m.mod.addTabToGroup(5, 'created')
    const agent = agentTab(await m.dispatch({ id: 1, op: 'newTab', url: 'https://a.test/', waitUntil: 'load', mode: 'agent-window' }))
    const main = m.tabs.get(5)!.groupId
    const agentGroup = m.tabs.get(agent.tabId!)!.groupId
    // 模拟账本作废（浏览器重启 / storage 被清）：组还在浏览器里，名字认得出。
    await m.chrome.storage.local.remove('tabGroup')
    await m.mod.reconcileOnWake()
    expect(m.tabs.get(5)!.groupId).toBe(main)
    expect(m.tabs.get(agent.tabId!)!.groupId).toBe(agentGroup)
    expect((await m.mod.groupMembers()).map((x) => x.tabId).sort()).toEqual([5, agent.tabId!].sort())
  })
})

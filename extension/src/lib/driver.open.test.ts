import { describe, it, expect, vi } from 'vitest'

// op:openTab = 「打开一个页面」这件事本身：find-or-open，不挂 debugger、不注入脚本。
// 它存在的理由是 newTab 那条路开不了 chrome://* —— attach 一步炸 `Cannot access a chrome:// URL`，
// 而 tab 早就建出来了，留下一个没人管的空窗口（真发生过两次）。

type FakeTab = { id: number; url: string; title: string; windowId: number; groupId?: number }

function makeChrome(state: { tabs: FakeTab[]; windows: number[]; nextId?: number; titleAfter?: number; titleSequence?: string[] }) {
  const calls = {
    updated: [] as number[],
    focused: [] as number[],
    created: [] as string[],
    createdActive: [] as Array<unknown>,
    grouped: [] as Array<{ groupId?: number; tabIds: number[]; createProperties?: { windowId?: number } }>,
    windowUrls: [] as string[],
    windowOpts: [] as Array<Record<string, unknown>>,
    groupTitles: [] as string[],
  }
  let getCount = 0
  const local: Record<string, unknown> = {}
  return {
    calls,
    chrome: {
      storage: {
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
        local: {
          get: vi.fn(async (key: string) => ({ [key]: local[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(local, obj)
          }),
          remove: vi.fn(async () => {}),
        },
        onChanged: { addListener: vi.fn() },
      },
      tabs: {
        query: vi.fn(async (q: { groupId?: number } = {}) =>
          state.tabs.filter((t) => q.groupId == null || t.groupId === q.groupId).map((t) => ({ ...t })),
        ),
        get: vi.fn(async (id: number) => {
          const t = state.tabs.find((x) => x.id === id)
          if (!t) throw new Error(`No tab with id: ${id}`)
          getCount += 1
          // titleSequence：第 N 次 get 给第 N 个 title（用完停在最后一个）——模拟真 Chromium 的
          // 时间线：文档提交前 title 是整条 URL（占位），解析完才换成真 title。
          if (state.titleSequence) {
            const next = state.titleSequence[Math.min(getCount, state.titleSequence.length) - 1]
            if (next !== undefined) t.title = next
          }
          // titleAfter：第 N 次 get 之后才有 title——模拟"刚建出来的 tab 还没标题"
          else if (state.titleAfter != null && getCount >= state.titleAfter) t.title = t.title || 'Extensions'
          return { ...t }
        }),
        create: vi.fn(async (opts: { url: string; active?: boolean; windowId?: number }) => {
          const id = state.nextId ?? 99
          calls.created.push(opts.url)
          calls.createdActive.push(opts.active)
          const windowId = opts.windowId ?? 1
          const tab = { id, url: opts.url, title: '', windowId, active: opts.active === true }
          state.tabs.push(tab)
          return { ...tab }
        }),
        update: vi.fn(async (tabId: number, _p: { active: boolean }) => {
          calls.updated.push(tabId)
          return { id: tabId }
        }),
        group: vi.fn(async (opts: { groupId?: number; tabIds: number[]; createProperties?: { windowId?: number } }) => {
          calls.grouped.push(opts)
          // 新窗里另起的组给另一个 id，好和主组分开
          const gid = opts.groupId ?? (opts.createProperties ? 888 : 777)
          for (const t of state.tabs) if (opts.tabIds.includes(t.id)) t.groupId = gid
          return gid
        }),
        onUpdated: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
      },
      tabGroups: {
        update: vi.fn(async (_id: number, p: { title: string }) => {
          calls.groupTitles.push(p.title)
          return {}
        }),
        query: vi.fn(async () => []),
        onUpdated: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        getAll: vi.fn(async () => state.windows.map((id) => ({ id }))),
        get: vi.fn(async (id: number) => {
          if (!state.windows.includes(id)) throw new Error(`No window with id: ${id}`)
          return { id }
        }),
        // 真 chrome：windows.create 回来的 Window 带着它那张初始标签——调用方要用的就是它。
        create: vi.fn(async (opts: { url: string }) => {
          calls.windowUrls.push(opts.url)
          calls.windowOpts.push(opts)
          const id = state.nextId ?? 99
          const win = state.windows.length ? Math.max(...state.windows) + 1 : 1
          const tab = { id, url: opts.url, title: '', windowId: win }
          state.tabs.push(tab)
          state.windows.push(win)
          return { id: win, tabs: [{ ...tab }] }
        }),
        update: vi.fn(async (windowId: number) => {
          calls.focused.push(windowId)
          return { id: windowId }
        }),
      },
      cookies: { getAll: vi.fn(async () => []) },
      debugger: {
        attach: vi.fn(async () => {
          throw new Error('Cannot access a chrome:// URL')
        }),
        sendCommand: vi.fn(async () => ({})),
        onEvent: { addListener: vi.fn() },
        onDetach: { addListener: vi.fn() },
      },
      runtime: { onMessage: { addListener: vi.fn() }, lastError: undefined },
      system: { display: { getInfo: vi.fn(async () => []) } },
    },
  }
}

async function load(state: { tabs: FakeTab[]; windows: number[]; nextId?: number; titleAfter?: number; titleSequence?: string[] }) {
  const m = makeChrome(state)
  vi.stubGlobal('chrome', m.chrome)
  vi.resetModules()
  const mod = await import('./driver.ts')
  return { dispatch: mod.dispatch, sameUrl: mod.sameUrl, ...m }
}

type Receipt = { tabId: number; title: string; url: string; created: boolean; mode?: string; windowId?: number }

describe('sameUrl', () => {
  it('ignores the trailing slash — chrome://extensions IS chrome://extensions/', async () => {
    const { sameUrl } = await load({ tabs: [], windows: [1] })
    expect(sameUrl('chrome://extensions', 'chrome://extensions/')).toBe(true)
    expect(sameUrl('https://a.test/x/', 'https://a.test/x')).toBe(true)
    expect(sameUrl('https://a.test', 'https://a.test/')).toBe(true)
  })
  it('ignores scheme/host case but keeps path case (the server does)', async () => {
    const { sameUrl } = await load({ tabs: [], windows: [1] })
    expect(sameUrl('HTTPS://A.test/x', 'https://a.TEST/x')).toBe(true)
    expect(sameUrl('https://a.test/X', 'https://a.test/x')).toBe(false)
  })
  it('keeps query and hash significant — #privacy is which screen, not decoration', async () => {
    const { sameUrl } = await load({ tabs: [], windows: [1] })
    expect(sameUrl('chrome://settings/#privacy', 'chrome://settings/')).toBe(false)
    expect(sameUrl('https://a.test/?q=1', 'https://a.test/?q=2')).toBe(false)
    expect(sameUrl('chrome://settings#privacy', 'chrome://settings/#privacy')).toBe(true)
  })
  it('unparsable addresses fall back to exact compare — rather one extra tab than the wrong one', async () => {
    const { sameUrl } = await load({ tabs: [], windows: [1] })
    expect(sameUrl('not a url', 'not a url')).toBe(true)
    expect(sameUrl('not a url', 'https://a.test')).toBe(false)
  })
})

describe('dispatch op:openTab', () => {
  it('reuses an already-open tab WITHOUT stealing focus — the B1 default is background', async () => {
    const { dispatch, calls } = await load({
      tabs: [{ id: 5, url: 'chrome://extensions/', title: 'Extensions', windowId: 3 }],
      windows: [3],
    })
    const res = await dispatch({ id: 1, op: 'openTab', url: 'chrome://extensions' })
    expect(res.error).toBeUndefined()
    expect(res.result).toMatchObject({
      tabId: 5,
      title: 'Extensions',
      url: 'chrome://extensions/',
      created: false,
      mode: 'background-tab',
      windowId: 3,
    })
    // 默认路径的硬门禁：零激活、零抬窗。
    expect(calls.updated).toEqual([])
    expect(calls.focused).toEqual([])
    expect(calls.created).toEqual([])
  })

  it('foreground:true restores the old "switch to it and raise its window" behaviour', async () => {
    const { dispatch, calls } = await load({
      tabs: [{ id: 5, url: 'chrome://extensions/', title: 'Extensions', windowId: 3 }],
      windows: [3],
    })
    const res = await dispatch({ id: 1, op: 'openTab', url: 'chrome://extensions', foreground: true })
    expect(res.error).toBeUndefined()
    expect(res.result).toMatchObject({ tabId: 5, created: false, mode: 'foreground' })
    expect(calls.updated).toEqual([5])
    expect(calls.focused).toEqual([3])
  })

  it('creates a background tab in the current window Stream group by default (no Agent Window), and says created:true', async () => {
    const { dispatch, calls, chrome } = await load({
      tabs: [{ id: 5, url: 'https://other.test/', title: 'Other', windowId: 1 }],
      windows: [1],
      nextId: 7,
      titleAfter: 2,
    })
    const res = await dispatch({ id: 2, op: 'openTab', url: 'chrome://extensions' })
    const r = res.result as Receipt
    expect(r.tabId).toBe(7)
    expect(r.created).toBe(true)
    expect(r.mode).toBe('background-tab')
    expect(r.windowId).toBe(1)
    // 默认不新建独立窗口：当前窗口建 active:false 后台标签并归入主窗 Stream 组，零抬窗。
    expect(chrome.windows.create).not.toHaveBeenCalled()
    expect(calls.created).toEqual(['chrome://extensions'])
    expect(calls.createdActive).toEqual([false])
    expect(calls.focused).toEqual([])
    expect(calls.grouped).toEqual([{ tabIds: [7] }])
    expect(calls.groupTitles).toEqual(['Stream'])
    // 这条命令的全部意义就在于此：chrome:// 页面开得了，因为压根没碰 debugger。
    expect(chrome.debugger.attach).not.toHaveBeenCalled()
  })

  it('foreground:true creates an active tab and raises its window', async () => {
    const { dispatch, calls } = await load({ tabs: [], windows: [1], nextId: 7, titleAfter: 1 })
    const res = await dispatch({ id: 2, op: 'openTab', url: 'https://a.test', foreground: true })
    expect(res.error).toBeUndefined()
    expect(res.result).toMatchObject({ tabId: 7, created: true, mode: 'foreground' })
    expect(calls.createdActive).toEqual([true])
    expect(calls.focused).toEqual([1])
  })

  it('receipt keeps every old field and only ADDS mode / windowId', async () => {
    const { dispatch } = await load({ tabs: [], windows: [1], nextId: 9, titleAfter: 1 })
    const r = (await dispatch({ id: 9, op: 'openTab', url: 'https://a.test' })).result as Record<string, unknown>
    expect(r).toMatchObject({ tabId: 9, url: 'https://a.test', created: true, mode: 'background-tab', windowId: 1 })
    expect(Object.keys(r).sort()).toEqual(['created', 'mode', 'tabId', 'title', 'url', 'windowId'])
  })

  it('waits for a title to show up (the caller needs it to build app:chrome.exe/<title>)', async () => {
    const { dispatch } = await load({ tabs: [], windows: [1], nextId: 8, titleAfter: 3 })
    const r = (await dispatch({ id: 3, op: 'openTab', url: 'chrome://extensions' })).result as Receipt
    expect(r.title).toBe('Extensions')
  })

  it('waits out the URL placeholder — a title that equals the tab url is Chromium parking, not a title', async () => {
    // 文档提交前 title 是整条 URL（占位），负载下解析被推迟得越晚占位越常见——把占位当真 title
    // 回出去，调用方拼出的 a11y 地址就是错的。与 src/cdp-binding/ops.ts 的 openReceipt 同一条判据。
    const { dispatch } = await load({
      tabs: [], windows: [1], nextId: 8,
      titleSequence: ['chrome://extensions', 'chrome://extensions', 'Extensions'],
    })
    const r = (await dispatch({ id: 3, op: 'openTab', url: 'chrome://extensions' })).result as Receipt
    expect(r.title).toBe('Extensions')
  })

  it('returns a receipt with a title FIELD even when the page never titled itself', async () => {
    // 超时不是失败：字段一定在（可为空串），让调用方自己决定退不退。
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 })
    try {
      const { dispatch } = await load({ tabs: [], windows: [1], nextId: 9 })
      const r = (await dispatch({ id: 4, op: 'openTab', url: 'https://slow.test' })).result as Receipt
      expect(r).toEqual({ tabId: 9, title: '', url: 'https://slow.test', created: true, mode: 'background-tab', windowId: 1 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('creates a window first when Chrome has none (--no-startup-window is the normal wake-up)', async () => {
    const { dispatch, chrome, calls } = await load({ tabs: [], windows: [], nextId: 10, titleAfter: 1 })
    const r = (await dispatch({ id: 5, op: 'openTab', url: 'https://a.test' })).result as Receipt
    expect(chrome.windows.create).toHaveBeenCalled()
    // 那扇窗自带一张标签——**用它**，别再 tabs.create 一张。否则窗口那张 about:blank 就是一张
    // 谁也不认领、组外、没人回收的孤儿标签（用户看得见它，而它不在 Stream 组里）。
    expect(calls.windowUrls).toEqual(['https://a.test'])
    expect(chrome.tabs.create).not.toHaveBeenCalled()
    // 造窗本身就是不聚焦的（focused:false），后台默认也不会再补一次抬窗。
    expect(calls.windowOpts[0]?.focused).toBe(false)
    expect(calls.focused).toEqual([])
    expect(r.tabId).toBe(10)
    expect(r.mode).toBe('background-tab')
  })

  // ── 归属：扩展自己开的标签，一律进会话组 ──
  // 判据是「这张标签是不是我们开的」，不是「它可不可被驱动」。用户在标签栏里看到的每一张
  // Stream 开出来的页面都该在 Stream 组里，不管它是 https 还是 chrome://——组是**归属与可见**
  // 的边界（拖出即撤销），不可驱动只是 chrome:// 自身的限制，与归属无关。
  it('puts the tab it created into the current window session group', async () => {
    const { dispatch, calls, chrome } = await load({ tabs: [], windows: [1], nextId: 11, titleAfter: 1 })
    await dispatch({ id: 6, op: 'openTab', url: 'chrome://extensions' })
    expect(calls.grouped).toEqual([{ tabIds: [11] }])
    expect(await chrome.storage.local.set.mock.calls.length).toBeGreaterThan(0)
    // 归属不等于挂 debugger：这条命令依旧一个字节都不注入。
    expect(chrome.debugger.attach).not.toHaveBeenCalled()
  })

  it('回滚开关 background.open_tab=false → openTab 恢复前台（旧行为）', async () => {
    const { dispatch, chrome, calls } = await load({ tabs: [], windows: [1], nextId: 7, titleAfter: 1 })
    await chrome.storage.local.set({ config: { background: { open_tab: false } } })
    const res = await dispatch({ id: 1, op: 'openTab', url: 'https://a.test' })
    expect(res.error).toBeUndefined()
    expect((res.result as Receipt).mode).toBe('foreground')
    expect(calls.createdActive).toEqual([true])
    expect(calls.focused).toEqual([1])
  })

  it('开启开关 background.agent_window=auto → openTab 落入独立非聚焦 Agent 窗口', async () => {
    const { dispatch, chrome, calls } = await load({ tabs: [], windows: [1], nextId: 7, titleAfter: 1 })
    await chrome.storage.local.set({ config: { background: { agent_window: 'auto' } } })
    const res = await dispatch({ id: 1, op: 'openTab', url: 'https://a.test' })
    expect(res.error).toBeUndefined()
    expect((res.result as Receipt).mode).toBe('agent-window')
    expect((res.result as Receipt).windowId).toBe(2)
    expect(chrome.windows.create).toHaveBeenCalledTimes(1)
    expect(calls.windowOpts[0]?.focused).toBe(false)
    expect(calls.created).toEqual([])
    expect(calls.focused).toEqual([])
    expect(calls.grouped).toEqual([{ tabIds: [7], createProperties: { windowId: 2 } }])
  })

  it('显式 background.agent_window=off → openTab 留在当前窗口后台标签，不建 Agent 窗口', async () => {
    const { dispatch, chrome, calls } = await load({ tabs: [], windows: [1], nextId: 7, titleAfter: 1 })
    await chrome.storage.local.set({ config: { background: { agent_window: 'off' } } })
    const res = await dispatch({ id: 1, op: 'openTab', url: 'https://a.test' })
    expect(res.error).toBeUndefined()
    expect((res.result as Receipt).mode).toBe('background-tab')
    expect(chrome.windows.create).not.toHaveBeenCalled()
    expect(calls.createdActive).toEqual([false])
    expect(calls.focused).toEqual([])
  })

  it('groups the tab it created in the window it had to create', async () => {
    const { dispatch, calls } = await load({ tabs: [], windows: [], nextId: 12, titleAfter: 1 })
    await dispatch({ id: 7, op: 'openTab', url: 'https://a.test' })
    expect(calls.grouped).toEqual([{ tabIds: [12] }])
  })

  it('does NOT drag a tab the user already had open into the group — we only activated it', async () => {
    // find-or-open 命中的那张是**用户自己的**标签。把它拽进 Stream 组等于替他做了「拖入=授权」
    // 那个动作；我们只是切过去看一眼。回执里的 created:false 就是这个分界。
    const { dispatch, calls } = await load({
      tabs: [{ id: 5, url: 'https://a.test/', title: 'A', windowId: 3 }],
      windows: [3],
    })
    await dispatch({ id: 8, op: 'openTab', url: 'https://a.test' })
    expect(calls.grouped).toEqual([])
  })
})

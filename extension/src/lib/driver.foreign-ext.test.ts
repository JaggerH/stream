import { describe, it, expect, vi, afterEach } from 'vitest'

const FOREIGN_EXT_ERR = 'Cannot access a chrome-extension:// URL of different extension'

function makeChrome(opts: {
  tab?: { id?: number; url?: string; title?: string; groupId?: number; active?: boolean; windowId?: number }
  attach?: ReturnType<typeof vi.fn>
  sendCommand?: ReturnType<typeof vi.fn>
  captureVisibleTab?: ReturnType<typeof vi.fn>
} = {}) {
  const session: Record<string, unknown> = {}
  const local: Record<string, unknown> = {}
  const eventListeners: Array<(source: { tabId?: number; sessionId?: string }, method: string, params?: unknown) => void> = []
  const tabInfo = {
    id: 5,
    url: 'https://bugs.immunefi.com/?redirect_to=%2Fdashboard%2Fnew-submission',
    title: 'Immunefi',
    groupId: 777,
    active: true,
    windowId: 10,
    ...opts.tab,
  }
  const chromeMock = {
    storage: {
      session: {
        get: vi.fn(async (key: string) => ({ [key]: session[key] })),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          Object.assign(session, obj)
        }),
      },
      local: {
        get: vi.fn(async (key: string | string[]) => {
          if (Array.isArray(key)) return Object.fromEntries(key.map((k) => [k, local[k]]))
          return { [key]: local[key] }
        }),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          Object.assign(local, obj)
        }),
      },
    },
    tabs: {
      group: vi.fn(async (o: { groupId?: number; tabIds: number[] }) => o.groupId ?? 777),
      get: vi.fn(async (tabId: number) => ({ ...tabInfo, id: tabId })),
      create: vi.fn(async () => ({ id: 5, windowId: 10 })),
      remove: vi.fn(async () => {}),
      query: vi.fn(async () => []),
      onUpdated: { addListener: vi.fn() },
      captureVisibleTab: opts.captureVisibleTab ?? vi.fn(async () => 'data:image/jpeg;base64,VkFMSUQ='),
    },
    tabGroups: {
      update: vi.fn(async () => ({})),
      query: vi.fn(async () => []),
      onUpdated: { addListener: vi.fn() },
    },
    windows: { create: vi.fn(), getAll: vi.fn(async () => [{ id: 10 }]) },
    debugger: {
      onEvent: {
        addListener: vi.fn((fn: (source: { tabId?: number; sessionId?: string }, method: string, params?: unknown) => void) => {
          eventListeners.push(fn)
        }),
      },
      onDetach: { addListener: vi.fn() },
      attach: opts.attach ?? vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: opts.sendCommand ?? vi.fn(async () => ({ ok: true })),
    },
  }
  return {
    chromeMock,
    emitDebuggerEvent: (source: { tabId?: number; sessionId?: string }, method: string, params?: unknown) => {
      for (const fn of eventListeners) fn(source, method, params)
    },
  }
}

async function loadDriver(chromeMock: ReturnType<typeof makeChrome>['chromeMock']) {
  vi.stubGlobal('chrome', chromeMock)
  vi.resetModules()
  return import('./driver.ts')
}

afterEach(() => {
  vi.useRealTimers()
})

describe('第三方扩展 iframe 与 chrome.debugger 限制防护', () => {
  it('trackChildSession / frames 跳过 chrome-extension:// 与 chrome:// iframe，不记入子会话也不递归 auto-attach', async () => {
    const sendCommand = vi.fn(async () => ({}))
    const { chromeMock, emitDebuggerEvent } = makeChrome({ sendCommand })
    const mod = await loadDriver(chromeMock)
    await mod.addTabToGroup(5, 'created')

    emitDebuggerEvent({ tabId: 5 }, 'Target.attachedToTarget', {
      sessionId: 'S_EXT',
      targetInfo: { type: 'iframe', targetId: 'T_EXT', url: 'chrome-extension://pwmanager/overlay.html' },
    })
    emitDebuggerEvent({ tabId: 5 }, 'Target.attachedToTarget', {
      sessionId: 'S_CHROME',
      targetInfo: { type: 'iframe', targetId: 'T_CHR', url: 'chrome://settings' },
    })
    emitDebuggerEvent({ tabId: 5 }, 'Target.attachedToTarget', {
      sessionId: 'S_WEB',
      targetInfo: { type: 'iframe', targetId: 'T_WEB', url: 'https://auth.immunefi.com/frame' },
    })

    expect(mod.frameSessionsOf(5)).toEqual([
      { sessionId: 'S_WEB', targetId: 'T_WEB', url: 'https://auth.immunefi.com/frame' },
    ])
    expect(sendCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'S_EXT' }),
      'Target.setAutoAttach',
      expect.anything(),
    )
    expect(sendCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'S_CHROME' }),
      'Target.setAutoAttach',
      expect.anything(),
    )
    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 5, sessionId: 'S_WEB' },
      'Target.setAutoAttach',
      expect.objectContaining({ autoAttach: true, flatten: true }),
    )
  })

  it('Page.captureScreenshot 在 attach 步被第三方扩展 iframe 拦截 + 当前标签激活 → 走 captureVisibleTab 兜底成功返回 base64', async () => {
    const attach = vi.fn(async () => {
      throw new Error(FOREIGN_EXT_ERR)
    })
    const captureVisibleTab = vi.fn(async () => 'data:image/jpeg;base64,RkFMTEJBQ0s=')
    const { chromeMock } = makeChrome({
      tab: { active: true, windowId: 10 },
      attach,
      captureVisibleTab,
    })
    const mod = await loadDriver(chromeMock)
    await mod.addTabToGroup(5, 'created')

    const res = await mod.dispatch({
      id: 1,
      tabId: 5,
      method: 'Page.captureScreenshot',
      params: { format: 'jpeg', quality: 60 },
    })
    expect(res.error).toBeUndefined()
    expect(res.result).toEqual({ data: 'RkFMTEJBQ0s=' })
    expect(captureVisibleTab).toHaveBeenCalledWith(10, { format: 'jpeg', quality: 60 })
  })

  it('Page.captureScreenshot 在 sendCommand 步被第三方扩展 iframe 拦截 → 不浪费重试 captureBeyondViewport，直接走 captureVisibleTab 兜底', async () => {
    let shotAttempts = 0
    const sendCommand = vi.fn(async (_t: unknown, method: string) => {
      if (method === 'Page.captureScreenshot') {
        shotAttempts++
        throw new Error(FOREIGN_EXT_ERR)
      }
      return {}
    })
    const captureVisibleTab = vi.fn(async () => 'data:image/png;base64,UE5HREFUQQ==')
    const { chromeMock } = makeChrome({
      tab: { active: true, windowId: 10 },
      sendCommand,
      captureVisibleTab,
    })
    const mod = await loadDriver(chromeMock)
    await mod.addTabToGroup(5, 'created')

    const res = await mod.dispatch({
      id: 2,
      tabId: 5,
      method: 'Page.captureScreenshot',
      params: {},
    })
    expect(res.error).toBeUndefined()
    expect(res.result).toEqual({ data: 'UE5HREFUQQ==' })
    expect(shotAttempts).toBe(1) // 未盲目重试 captureBeyondViewport
    expect(captureVisibleTab).toHaveBeenCalledWith(10, { format: 'png' })
  })

  it('Page.captureScreenshot 标签未激活（active:false）时绝不调用 captureVisibleTab，返回带诊断说明的清晰错误', async () => {
    const attach = vi.fn(async () => {
      throw new Error(FOREIGN_EXT_ERR)
    })
    const captureVisibleTab = vi.fn(async () => 'data:image/jpeg;base64,WRONG')
    const { chromeMock } = makeChrome({
      tab: { active: false, windowId: 10 },
      attach,
      captureVisibleTab,
    })
    const mod = await loadDriver(chromeMock)
    await mod.addTabToGroup(5, 'created')

    const res = await mod.dispatch({
      id: 3,
      tabId: 5,
      method: 'Page.captureScreenshot',
      params: { format: 'jpeg', quality: 60 },
    })
    expect(captureVisibleTab).not.toHaveBeenCalled()
    expect(res.error).toContain(FOREIGN_EXT_ERR)
    expect(res.error).toContain('bugs.immunefi.com')
    expect(res.error).toMatch(/captureVisibleTab/)
  })

  it('Page.captureScreenshot 带 clip 或域名不匹配时不走 captureVisibleTab 兜底', async () => {
    const attach = vi.fn(async () => {
      throw new Error(FOREIGN_EXT_ERR)
    })
    const captureVisibleTab = vi.fn(async () => 'data:image/jpeg;base64,WRONG')
    const { chromeMock } = makeChrome({
      tab: { active: true, windowId: 10, url: 'https://bugs.immunefi.com/' },
      attach,
      captureVisibleTab,
    })
    const mod = await loadDriver(chromeMock)
    await mod.addTabToGroup(5, 'created')

    const clipped = await mod.dispatch({
      id: 4,
      tabId: 5,
      method: 'Page.captureScreenshot',
      params: { format: 'jpeg', clip: { x: 0, y: 0, width: 100, height: 100, scale: 1 } },
    })
    expect(captureVisibleTab).not.toHaveBeenCalled()
    expect(clipped.error).toContain(FOREIGN_EXT_ERR)

    const wrongDomain = await mod.dispatch({
      id: 5,
      tabId: 5,
      method: 'Page.captureScreenshot',
      params: { format: 'jpeg' },
      expectDomain: 'other.example',
    })
    expect(captureVisibleTab).not.toHaveBeenCalled()
    expect(wrongDomain.error).toMatch(/domain changed/)
  })

  it('Runtime.evaluate 等非截图命令被第三方扩展 iframe 拦截 → 保留原错并补充当前页 URL 与成因/排查提示', async () => {
    const sendCommand = vi.fn(async (_t: unknown, method: string) => {
      if (method === 'Runtime.evaluate') throw new Error(FOREIGN_EXT_ERR)
      return {}
    })
    const { chromeMock } = makeChrome({ sendCommand })
    const mod = await loadDriver(chromeMock)
    await mod.addTabToGroup(5, 'created')

    const res = await mod.dispatch({
      id: 6,
      tabId: 5,
      method: 'Runtime.evaluate',
      params: { expression: 'document.title' },
    })
    expect(res.error).toContain(FOREIGN_EXT_ERR)
    expect(res.error).toContain('bugs.immunefi.com')
    expect(res.error).toMatch(/chrome-extension:\/\/ iframe/)
  })
})

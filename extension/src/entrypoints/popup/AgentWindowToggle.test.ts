import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { getBackgroundSettings, getConfig, isAgentWindowEnabled, setConfig, type Config } from '../../lib/config.ts'
import { AGENT_WINDOW_COPY, AgentWindowToggle, buildAgentWindowPatch } from './AgentWindowToggle.tsx'

function stubStorage(initialConfig?: Partial<Config>) {
  const local: Record<string, unknown> = initialConfig ? { config: initialConfig } : {}
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: local[key] })),
        set: vi.fn(async (obj: Record<string, unknown>) => void Object.assign(local, obj)),
      },
    },
  })
  return local
}

afterEach(() => vi.unstubAllGlobals())

describe('Popup 独立 Agent 窗口开关（AgentWindowToggle）', () => {
  it('默认关闭：渲染 role=switch 且 aria-checked=false，展示单窗标签组副标题', () => {
    const cfg: Config = { baseUrl: 'http://127.0.0.1:8900', domains: [], autoSync: true }
    const html = renderToStaticMarkup(createElement(AgentWindowToggle, { cfg, onConfig: () => {} }))

    expect(html).toContain(AGENT_WINDOW_COPY.title)
    expect(html).toContain(AGENT_WINDOW_COPY.offDescription)
    expect(html).not.toContain(AGENT_WINDOW_COPY.onDescription)
    expect(html).toContain('role="switch"')
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain(`>${AGENT_WINDOW_COPY.offLabel}</button>`)
  })

  it('开启状态：aria-checked=true，展示独立非聚焦窗口与调试黄条隔离副标题', () => {
    const cfg: Config = {
      baseUrl: 'http://127.0.0.1:8900',
      domains: [],
      autoSync: true,
      background: { agent_window: 'auto', agent_lane_placement: 'agent-window' },
    }
    const html = renderToStaticMarkup(createElement(AgentWindowToggle, { cfg, onConfig: () => {} }))

    expect(html).toContain(AGENT_WINDOW_COPY.onDescription)
    expect(html).not.toContain(AGENT_WINDOW_COPY.offDescription)
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain(`>${AGENT_WINDOW_COPY.onLabel}</button>`)
  })

  it('切换读写 chrome.storage.local：立即持久化并同步 background.agent_window 与 agent_lane_placement', async () => {
    const local = stubStorage({
      baseUrl: 'http://127.0.0.1:8900',
      domains: ['x.com'],
      autoSync: true,
    })

    // 初始未写过 background → 默认关闭
    let cfg = await getConfig()
    expect(isAgentWindowEnabled(cfg)).toBe(false)
    expect(await getBackgroundSettings()).toEqual({
      open_tab: true,
      agent_lane_placement: 'background-tab',
      agent_window: 'off',
    })

    // 开启开关 → 写入 agent_window='auto' 且保留其它配置字段
    await setConfig(buildAgentWindowPatch(cfg, true))
    cfg = await getConfig()
    expect(isAgentWindowEnabled(cfg)).toBe(true)
    expect(local.config).toMatchObject({
      baseUrl: 'http://127.0.0.1:8900',
      domains: ['x.com'],
      autoSync: true,
      background: { agent_window: 'auto', agent_lane_placement: 'agent-window' },
    })
    expect(await getBackgroundSettings()).toEqual({
      open_tab: true,
      agent_lane_placement: 'agent-window',
      agent_window: 'auto',
    })

    // 关闭开关 → 写回 agent_window='off' 与 agent_lane_placement='background-tab'
    await setConfig(buildAgentWindowPatch(cfg, false))
    cfg = await getConfig()
    expect(isAgentWindowEnabled(cfg)).toBe(false)
    expect(await getBackgroundSettings()).toEqual({
      open_tab: true,
      agent_lane_placement: 'background-tab',
      agent_window: 'off',
    })
  })
})

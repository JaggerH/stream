import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  matchesSyncedDomain,
  mergeDomains,
  parseDomainInput,
  syncableDomains,
  PROBE_CANDIDATES,
  getConfig,
  setConfig,
  getBackgroundSettings,
  getDebuggerSettings,
  focusEmulationEnabled,
  isAgentWindowEnabled,
  withAgentWindow,
} from './config.ts'

describe('PROBE_CANDIDATES', () => {
  it('同时列出 Stream 后端与独立插件两个口', () => {
    expect(PROBE_CANDIDATES).toContain('http://127.0.0.1:8900')
    expect(PROBE_CANDIDATES).toContain('http://127.0.0.1:8907')
  })

  it('【核心】Stream 那个口排在前面', () => {
    // 不是因为它更可信——两个都要各自证明。是因为绝大多数机器上它就是答案，
    // 让常见情形少一次注定失败的往返。
    expect(PROBE_CANDIDATES.indexOf('http://127.0.0.1:8900'))
      .toBeLessThan(PROBE_CANDIDATES.indexOf('http://127.0.0.1:8907'))
  })

  it('没有重复项——重复只会让失败日志翻倍', () => {
    expect(new Set(PROBE_CANDIDATES).size).toBe(PROBE_CANDIDATES.length)
  })
})

describe('mergeDomains', () => {
  it('unions, normalizes and dedupes; configured order first', () => {
    expect(mergeDomains(['bilibili.com'], ['.Quark.CN', 'https://xhs.com/x', 'bilibili.com'])).toEqual([
      'bilibili.com',
      'quark.cn',
      'xhs.com',
    ])
  })

  it('drops blanks and tolerates a missing second list', () => {
    expect(mergeDomains(['a.com', '', '  '])).toEqual(['a.com'])
  })
})

describe('matchesSyncedDomain', () => {
  it('matches the domain itself and its subdomains (with or without the cookie leading dot)', () => {
    expect(matchesSyncedDomain('.quark.cn', ['quark.cn'])).toBe(true)
    expect(matchesSyncedDomain('pan.quark.cn', ['quark.cn'])).toBe(true)
    expect(matchesSyncedDomain('.drive-pc.quark.cn', ['quark.cn'])).toBe(true)
    expect(matchesSyncedDomain('quark.cn', ['quark.cn'])).toBe(true)
  })

  it('rejects unrelated domains — including suffix look-alikes', () => {
    expect(matchesSyncedDomain('.bilibili.com', ['quark.cn'])).toBe(false)
    expect(matchesSyncedDomain('notquark.cn', ['quark.cn'])).toBe(false) // suffix字符串相同但不是子域
    expect(matchesSyncedDomain('.quark.cn.evil.com', ['quark.cn'])).toBe(false)
  })

  it('returns false for an empty synced list', () => {
    expect(matchesSyncedDomain('.quark.cn', [])).toBe(false)
  })
})

describe('syncableDomains', () => {
  it('unions configured domains with the page candidates auth domains (deduped, order-stable)', () => {
    const out = syncableDomains(['bilibili.com'], [
      { authDomain: 'xueqiu.com' },
      { authDomain: 'bilibili.com' }, // already configured — no dup
      {}, // public candidate — no authDomain
    ])
    expect(out).toEqual(['bilibili.com', 'xueqiu.com'])
  })

  it('returns the configured domains unchanged when no candidate needs login', () => {
    expect(syncableDomains(['bilibili.com'], [{}, {}])).toEqual(['bilibili.com'])
  })
})

describe('parseDomainInput', () => {
  it('strips scheme, path, leading dots and lowercases', () => {
    expect(parseDomainInput('https://Weibo.com/u/123')).toBe('weibo.com')
    expect(parseDomainInput('  .Bilibili.com  ')).toBe('bilibili.com')
    expect(parseDomainInput('xueqiu.com')).toBe('xueqiu.com')
  })

  it('returns empty string for blank input', () => {
    expect(parseDomainInput('   ')).toBe('')
    expect(parseDomainInput('')).toBe('')
  })
})

// 这里曾经有一组 `SYNC_INTERVALS`（周期同步的间隔预设）的测试。周期同步撤掉之后
// 那个常量没有消费方了，测试跟着删——登录态现在由 Stream 自己来取，见 lib/sync.direct.test.ts。

// ── §7.2 的回滚开关：默认值 + 每一项的开/关（持久化在同一份 config 里）──
function stubConfig(config: Record<string, unknown>) {
  const local: Record<string, unknown> = { config }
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

describe('B1 后台落点与回滚开关（§7.2 + 2026-12-19 修订）', () => {
  it('后台落点默认值：open_tab=true / agent_lane_placement=background-tab / agent_window=off', async () => {
    stubConfig({ baseUrl: '', domains: [], autoSync: true })
    expect(await getBackgroundSettings()).toEqual({
      open_tab: true,
      agent_lane_placement: 'background-tab',
      agent_window: 'off',
    })
  })

  it('既有未写过 background 的旧配置升级后自动生效新默认值（不落盘旧默认）', async () => {
    const local = stubConfig({ baseUrl: 'http://127.0.0.1:8900', domains: ['x.com'], autoSync: true })
    await setConfig({ lastSync: 12345 })
    expect((local.config as Record<string, unknown>).background).toBeUndefined()
    expect(await getBackgroundSettings()).toEqual({
      open_tab: true,
      agent_lane_placement: 'background-tab',
      agent_window: 'off',
    })
    expect(isAgentWindowEnabled(await getConfig())).toBe(false)
  })

  it('开启 agent_window=auto 时未显式覆盖的 agent_lane_placement 自动联动为 agent-window', async () => {
    stubConfig({
      baseUrl: '', domains: [], autoSync: true,
      background: { agent_window: 'auto' },
    })
    expect(await getBackgroundSettings()).toEqual({
      open_tab: true,
      agent_lane_placement: 'agent-window',
      agent_window: 'auto',
    })
  })

  it('background.open_tab=false / agent_lane_placement=foreground / agent_window=auto 显式覆盖都生效', async () => {
    stubConfig({
      baseUrl: '', domains: [], autoSync: true,
      background: { open_tab: false, agent_lane_placement: 'foreground', agent_window: 'auto' },
    })
    expect(await getBackgroundSettings()).toEqual({
      open_tab: false,
      agent_lane_placement: 'foreground',
      agent_window: 'auto',
    })
  })

  it('withAgentWindow 切换开关并保留其它 background 字段', () => {
    expect(withAgentWindow(undefined, true)).toEqual({
      agent_window: 'auto',
      agent_lane_placement: 'agent-window',
    })
    expect(withAgentWindow({ open_tab: false }, true)).toEqual({
      open_tab: false,
      agent_window: 'auto',
      agent_lane_placement: 'agent-window',
    })
    expect(withAgentWindow({ open_tab: false, agent_window: 'auto', agent_lane_placement: 'agent-window' }, false)).toEqual({
      open_tab: false,
      agent_window: 'off',
      agent_lane_placement: 'background-tab',
    })
    // 显式钉死 foreground 时不被误改
    expect(withAgentWindow({ agent_lane_placement: 'foreground' }, false)).toEqual({
      agent_lane_placement: 'foreground',
      agent_window: 'off',
    })
  })

  it('debugger 默认：soft_detach=true、idle_ms 不设（60–75s 随机）', async () => {
    stubConfig({ baseUrl: '', domains: [], autoSync: true })
    expect(await getDebuggerSettings()).toEqual({ soft_detach: true })
  })

  it('debugger.soft_detach=false / idle_ms 覆盖', async () => {
    stubConfig({ baseUrl: '', domains: [], autoSync: true, debugger: { soft_detach: false, idle_ms: 120_000 } })
    expect(await getDebuggerSettings()).toEqual({ soft_detach: false, idle_ms: 120_000 })
  })

  it('focus_emulation 默认开，显式 false 关闭', async () => {
    stubConfig({ baseUrl: '', domains: [], autoSync: true })
    expect(await focusEmulationEnabled()).toBe(true)
    stubConfig({ baseUrl: '', domains: [], autoSync: true, focus_emulation: false })
    expect(await focusEmulationEnabled()).toBe(false)
  })
})

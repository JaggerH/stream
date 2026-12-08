import { describe, it, expect } from 'vitest'
import { cdpToolSpecs, ALL_CDP_TIERS } from './tool-specs.ts'

/**
 * **说明书不许撒谎。** 这四段描述是模型驱动一张活页面时手里唯一的手册；里面每一句"你可以用
 * `facility:<name>`"都是一条承诺。承诺给一个**根本不存在这一档**的宿主（DSH 插件只有 chrome），
 * 模型就会去试、拿到一个说明书宣称合法的失败，然后重试或者把原因归到别处。
 *
 * 这类缺陷**没有任何一处会喊**：工具跑得动、schema 合法、日志干净。所以守卫只能立在文本上。
 */
describe('cdpToolSpecs —— 描述按宿主真有的档位生成', () => {
  // `data-stream-el` 不属于这份名单：它是 `ref` 的选择器属性，chrome-only 那份里同样会出现
  // （见 actDescription 里 ref 那句，不挂在任何 tier 开关下面），放进「只属于别的档」的名单
  // 会在下一次把它挪进 chrome-only 缺失回路时炸出一条假红。
  const OTHER_TIER_MARKERS = ['facility:', 'desktop', 'app:<process>', 'window:<id>', 'a11y', 'device:'] as const

  it('chrome-only 宿主：四段描述里不出现 facility: / desktop / app: / device:', () => {
    for (const spec of cdpToolSpecs(['chrome'])) {
      const d = spec.description
      expect(d, `${spec.name} 提到了 facility:`).not.toMatch(/facility:/)
      expect(d, `${spec.name} 提到了 desktop`).not.toMatch(/desktop/i)
      expect(d, `${spec.name} 提到了 app:<process>`).not.toMatch(/app:<process>/)
      expect(d, `${spec.name} 提到了 window:<id>`).not.toMatch(/window:<id>/)
      expect(d, `${spec.name} 提到了 device:`).not.toMatch(/device:/i)
      // 原生窗口那一档的专有名词也不许漏出来（它们只在那一档成立）。
      expect(d, `${spec.name} 提到了 a11y`).not.toMatch(/a11y/i)
    }
  })

  it('chrome-only 宿主：参数表里没有只服务原生窗口的 exe / args', () => {
    const act = cdpToolSpecs(['chrome']).find((s) => s.name === 'cdp_act')!
    const names = act.parameters.map((p) => p.name)
    expect(names).not.toContain('exe')
    expect(names).not.toContain('args')
    // 但 chrome 档自己的参数一个不少。
    expect(names).toEqual(expect.arrayContaining(['target', 'kind', 'domain', 'ref', 'targetUrl', 'confirmed']))
  })

  it('Stream（四档齐全）：四档在描述里都点到名', () => {
    const all = cdpToolSpecs(ALL_CDP_TIERS)
    const joined = all.map((s) => s.description).join('\n')
    for (const marker of OTHER_TIER_MARKERS) expect(joined).toContain(marker)
    // 逐个动词也要对得上自己的面：cdp_look 四档都列，cdp_act 的 target 一栏也是这四档。
    const look = all.find((s) => s.name === 'cdp_look')!.description
    for (const m of ['`chrome`', '`facility:<name>`', '`desktop`', '`device:<deviceId>/chrome[:<tabId>]`']) expect(look).toContain(m)
    const act = all.find((s) => s.name === 'cdp_act')!.description
    const targetSegment = act.split('`target`: ')[1]!.split(' `domain` is the hostname')[0]!
    const targetTokens = targetSegment.replace(/\.$/, '').split(' / ')
    expect(targetTokens).toContain('chrome:<tabId>')
    expect(targetTokens).toContain('facility:<name>')
    expect(targetTokens).toContain('device:<deviceId>/chrome[:<tabId>]')
    expect(cdpToolSpecs(ALL_CDP_TIERS).find((s) => s.name === 'cdp_act')!.parameters.map((p) => p.name)).toContain('exe')
  })

  // 两扇同进程同标题的窗（两个 Chrome profile 各开一扇「扩展程序」）app: 怎么写都是歧义——
  // 说明书得教模型「先列、再按 id 指名」，否则它会反复改标题重试（2026-10-23 Windows 冒烟）。
  it('Stream：说明书教模型先列窗口、再按 window:<id> 指名', () => {
    const all = new Map(cdpToolSpecs(ALL_CDP_TIERS).map((s) => [s.name, s.description]))
    expect(all.get('cdp_pages')).toMatch(/\{id,process,title,pid,foreground\}/)
    expect(all.get('cdp_pages')).toContain('window:<id>')
    for (const name of ['cdp_look', 'cdp_shot', 'cdp_act'] as const) expect(all.get(name)).toContain('window:<id>')
    expect(all.get('cdp_look')).toContain('ambiguous-window')
  })

  it('每一段都保住了跨档通用的那几条硬经验（不许在重构里被摘掉）', () => {
    for (const tiers of [['chrome'] as const, ALL_CDP_TIERS]) {
      const byName = new Map(cdpToolSpecs(tiers).map((s) => [s.name, s.description]))
      // ref 编号是会话脚手架，不是稳定选择器——丢了这句，模型会把 ref 写进 recipe。
      expect(byName.get('cdp_look')).toContain('SESSION SCAFFOLDING')
      // 「点了但什么都没匹配上」必须与「做完了」分开。
      expect(byName.get('cdp_act')).toContain("{status:'not-found'}")
      // 高危动作的二次确认闸。
      expect(byName.get('cdp_act')).toContain("{status:'needs-confirmation'}")
    }
  })

  it('缺 chrome 档直接拒绝——这四个动词的骨架就长在它上面', () => {
    expect(() => cdpToolSpecs(['facility'])).toThrow(/chrome/)
  })
})

describe('cdp_act kind:open —— B1 默认后台，foreground 才前台', () => {
  it('说明书说清默认后台、只有 foreground:true 才前台', () => {
    const act = cdpToolSpecs(['chrome']).find((s) => s.name === 'cdp_act')!.description
    expect(act).toMatch(/BACKGROUND by default/i)
    expect(act).toContain('foreground:true')
    // 回执新增的字段也要在说明书里（只增不改）。
    expect(act).toContain('mode?')
    expect(act).toContain('windowId?')
  })

  it('schema 接受 foreground', () => {
    const act = cdpToolSpecs(['chrome']).find((s) => s.name === 'cdp_act')!
    const p = act.parameters.find((x) => x.name === 'foreground')
    expect(p).toMatchObject({ type: 'boolean', optional: true })
  })
})

describe('人工接管入口不暴露给模型', () => {
  it('说明书里没有 promoteTab（它是人的动作，不是 Agent 的）', () => {
    for (const spec of cdpToolSpecs(ALL_CDP_TIERS)) {
      expect(spec.description).not.toContain('promoteTab')
      expect(spec.parameters.map((p) => p.name)).not.toContain('promoteTab')
    }
    expect(cdpToolSpecs(ALL_CDP_TIERS).map((s) => s.name)).toEqual(['cdp_look', 'cdp_shot', 'cdp_act', 'cdp_pages'])
  })
})

describe('durable @eN ref（B2-T3）', () => {
  it('ref 参数 schema 同时接受 string 与 number（数字路径不变）', () => {
    const ref = cdpToolSpecs(['chrome'])
      .find((s) => s.name === 'cdp_act')!
      .parameters.find((p) => p.name === 'ref')!
    expect(ref).toMatchObject({ type: 'string|number', optional: true })
  })

  it('说明书讲清 @eN、ref-stale 与 inventory 的 documentToken', () => {
    const all = cdpToolSpecs(ALL_CDP_TIERS)
    const act = all.find((s) => s.name === 'cdp_act')!.description
    expect(act).toContain('@eN')
    expect(act).toContain("'ref-stale'")
    expect(act).toContain('inventory:true')
    const look = all.find((s) => s.name === 'cdp_look')!.description
    expect(look).toContain('@eN')
    expect(look).toContain('documentToken')
  })
})

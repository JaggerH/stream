import { describe, it, expect } from 'vitest'
import { parseLadderLit, mineruMemberNames } from './parse-availability.ts'

describe('parseLadderLit — 「这台机器认不认得出图上的字」', () => {
  it('梯子上只有 ocr-mineru、包没装 → 不亮（mineru 是可选包，缺席不是错）', () => {
    expect(parseLadderLit([{ source: 'ocr-mineru' }], { mineruInstalled: false })).toBe(false)
  })
  it('只有 ocr-mineru、包装了 → 亮', () => {
    expect(parseLadderLit([{ source: 'ocr-mineru' }], { mineruInstalled: true })).toBe(true)
  })
  it('系统行的默认成员是带命名空间的 @streamapp/builtin/ocr-mineru：同样按 mineru 可达性判', () => {
    const ns = [{ source: '@streamapp/builtin/ocr-mineru' }]
    expect(parseLadderLit(ns, { mineruInstalled: false })).toBe(false)
    expect(parseLadderLit(ns, { mineruInstalled: true })).toBe(true)
  })
  it('用户自己加的视觉模型成员 → 不看 mineru 也亮', () => {
    expect(parseLadderLit([{ source: 'ocr-vlm' }], { mineruInstalled: false })).toBe(true)
  })
  it('带 token 校验时，ocr-vlm 必须端点/模型/钥匙齐全才亮', () => {
    const vlm = {
      source: '@streamapp/builtin/ocr-vlm',
      name: 'siliconflow',
      params: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-VL-72B-Instruct', tokenName: 'ocr:siliconflow' },
    }
    expect(parseLadderLit([vlm], { mineruInstalled: false, token: () => null })).toBe(false)
    expect(parseLadderLit([vlm], { mineruInstalled: false, token: (n) => (n === 'ocr:siliconflow' ? 'sk-ok' : null) })).toBe(true)
  })
  it('空梯子 → 不亮；非 source 型成员（matches / provider）不算数', () => {
    expect(parseLadderLit([], { mineruInstalled: true })).toBe(false)
    expect(parseLadderLit([{ matches: 'x' }], { mineruInstalled: true })).toBe(false)
  })
})

describe('mineruMemberNames', () => {
  it('提取短名、命名空间名及自定义实例名，忽略 ocr-vlm', () => {
    expect(mineruMemberNames([
      { source: '@streamapp/builtin/ocr-vlm', name: 'gemini' },
      { source: '@streamapp/builtin/ocr-mineru' },
      { source: 'ocr-mineru' },
      { source: '@streamapp/builtin/ocr-mineru', name: 'local-mineru' },
    ])).toEqual(['@streamapp/builtin/ocr-mineru', 'ocr-mineru', 'local-mineru'])
  })
})

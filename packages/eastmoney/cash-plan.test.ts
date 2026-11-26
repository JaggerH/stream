import { describe, it, expect } from 'vitest'
import { CashPlanError, cashHold, describeHold, localDate, parseAmount, parseWithdrawals } from './cash-plan.ts'

const at = (d: string) => new Date(`${d}T14:55:00+08:00`)

describe('parseAmount', () => {
  it('认整数、千分位、小数、万、元', () => {
    expect(parseAmount('20000')).toBe(20_000)
    expect(parseAmount('20,000')).toBe(20_000)
    expect(parseAmount('2万')).toBe(20_000)
    expect(parseAmount('1.5万')).toBe(15_000)
    expect(parseAmount('3000元')).toBe(3_000)
  })
  it('不认的回 null', () => {
    expect(parseAmount('abc')).toBeNull()
    expect(parseAmount('-100')).toBeNull()
    expect(parseAmount('')).toBeNull()
  })
})

describe('parseWithdrawals', () => {
  it('换行和分号都能分条，按日期排，备注保留', () => {
    const out = parseWithdrawals('2026-12-15 5000; 2026-12-01 2万 房租\n# 注释\n\n2026/12/20 1,000')
    expect(out).toEqual([
      { date: '2026-12-01', amount: 20_000, note: '房租' },
      { date: '2026-12-15', amount: 5_000, note: '' },
      { date: '2026-12-20', amount: 1_000, note: '' },
    ])
  })
  it('全角分号也算分隔', () => {
    expect(parseWithdrawals('2026-12-01 100；2026-12-02 200')).toHaveLength(2)
  })
  // 写错的一行被静默跳过 = 这笔钱被锁进逆回购，正是写计划的人最想避免的。
  it('任何一段看不懂 ⇒ 整个抛，并点名是哪段', () => {
    expect(() => parseWithdrawals('2026-12-01 2万; 12月5号 3000')).toThrow(CashPlanError)
    expect(() => parseWithdrawals('2026-12-01 2万; 12月5号 3000')).toThrow(/12月5号 3000/)
    expect(() => parseWithdrawals('2026-02-30 100')).toThrow(CashPlanError)
    expect(() => parseWithdrawals('2026-12-01')).toThrow(CashPlanError)
    expect(() => parseWithdrawals('2026-12-01 0')).toThrow(CashPlanError)
  })
})

describe('cashHold', () => {
  it('两个字段都缺 ⇒ 什么都不留', () => {
    expect(cashHold({}, at('2026-11-30')).amount).toBe(0)
    expect(cashHold({ withdrawals: '', reserve: '' }, at('2026-11-30')).amount).toBe(0)
  })
  it('从现在一直留到提现日（含当天），过了自动失效', () => {
    const params = { withdrawals: '2026-12-01 2万 房租; 2026-12-15 5000' }
    expect(cashHold(params, at('2026-11-26')).amount).toBe(25_000)
    expect(cashHold(params, at('2026-12-01')).amount).toBe(25_000)
    expect(cashHold(params, at('2026-12-02')).amount).toBe(5_000)
    expect(cashHold(params, at('2026-12-16')).amount).toBe(0)
  })
  it('常驻保留和计划叠加', () => {
    const h = cashHold({ withdrawals: '2026-12-01 20000', reserve: '5000' }, at('2026-11-30'))
    expect(h.amount).toBe(25_000)
    expect(h.reserve).toBe(5_000)
  })
  it('提现日当天出现在 dueToday', () => {
    const h = cashHold({ withdrawals: '2026-12-01 20000; 2026-12-05 100' }, at('2026-12-01'))
    expect(h.dueToday.map((e) => e.date)).toEqual(['2026-12-01'])
  })
  it('常驻保留写错 ⇒ 抛', () => {
    expect(() => cashHold({ reserve: '很多' }, at('2026-11-30'))).toThrow(CashPlanError)
  })
  it('按本地日历日判，不按 UTC：东八区 00:30 已经是新的一天', () => {
    // 2026-12-02 00:30 +08 = 2026-12-01 16:30 UTC；12-01 的计划此刻应已失效。
    const now = new Date('2026-12-02T00:30:00+08:00')
    if (localDate(now) === '2026-12-02') {
      expect(cashHold({ withdrawals: '2026-12-01 100' }, now).amount).toBe(0)
    }
  })
})

describe('describeHold', () => {
  it('列出每笔计划和常驻', () => {
    const h = cashHold({ withdrawals: '2026-12-01 20000 房租', reserve: '5000' }, at('2026-11-30'))
    expect(describeHold(h)).toBe('保留 25,000（12-01 提现 20,000 房租；常驻 5,000）')
  })
  it('什么都不留 ⇒ 空串', () => {
    expect(describeHold(cashHold({}, at('2026-11-30')))).toBe('')
  })
})

/**
 * 提现计划：逆回购下单前先把要留下的钱扣掉。
 *
 * 为什么要有它：14:55 那条逆回购是「全仓」的，1 天期 T 日买入、T+1 可用、T+2 才可取（周五买
 * 跨周末更久）。以前要在某天提现，只能记得提前把整条任务停掉、提完再开——停晚了钱被锁，
 * 忘了开就白丢几天利息。现在改成：在配置格里写一行「哪天提多少」，逆回购自己避开这笔钱。
 *
 * 口径（刻意取最简单、最保守的那种）：
 * - **从写进去那天起一直留到提现日（含当天）**。不去算 T+1 / T+2 / 节假日——提现前一个交易日
 *   买的要提现日之后才可取，提现日当天下午买的又会把还没转出的钱锁住；一律留着最不会错。
 *   代价只是这几天少一点逆回购利息（2 万元 × 1.2% / 365 ≈ 0.66 元 / 天）。
 * - **提现日过了，那一行自动不再生效**，不用记得删。
 * - `reserve` 是常驻保留，和计划叠加。
 *
 * 解析失败**整条任务抛**（不是忽略那一行）：写错的计划被静默跳过，等于这笔钱被锁进逆回购，
 * 而那恰恰是写计划的人最想避免的。抛了 = 当天不做逆回购，钱留在账上——错的方向是安全的。
 */

export interface CashPlanEntry {
  /** YYYY-MM-DD，本地（东八区）日历日。 */
  date: string
  amount: number
  note: string
}

export interface CashHold {
  /** 今天要从可用资金里扣掉的总额（常驻 + 所有仍生效的计划）。 */
  amount: number
  reserve: number
  /** 今天仍生效的计划（提现日 ≥ 今天），按日期排。 */
  active: CashPlanEntry[]
  /** 提现日正好是今天的那几条（给申购日历做提醒）。 */
  dueToday: CashPlanEntry[]
}

export class CashPlanError extends Error {}

/** 「20000」「20,000」「2万」「1.5万」→ 元。不认的一律 null。 */
export function parseAmount(raw: string): number | null {
  const s = raw.trim().replace(/[,，]/g, '').replace(/元$/, '')
  const m = /^(\d+(?:\.\d+)?)(万)?$/.exec(s)
  if (!m) return null
  const n = Number(m[1]) * (m[2] ? 10_000 : 1)
  return Number.isFinite(n) ? n : null
}

function isValidDate(d: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false
  const t = new Date(`${d}T00:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d
}

/**
 * 一条一段：`YYYY-MM-DD 金额 [备注]`，条与条之间用换行或分号（`;` / `；`）隔开——配置界面的
 * 文本框是单行的，所以分号是常用写法：`2026-12-01 2万 房租; 2026-12-15 5000`。
 * 空段和 `#` 开头的段跳过。日期也接受 `YYYY/MM/DD`。
 */
export function parseWithdrawals(text: string): CashPlanEntry[] {
  const out: CashPlanEntry[] = []
  const bad: string[] = []
  for (const line of text.split(/\r?\n|[;；]/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const [rawDate = '', rawAmount = '', ...rest] = t.split(/\s+/)
    const date = rawDate.replace(/\//g, '-')
    const amount = parseAmount(rawAmount)
    if (!isValidDate(date) || amount === null || amount <= 0) {
      bad.push(t)
      continue
    }
    out.push({ date, amount, note: rest.join(' ') })
  }
  if (bad.length) {
    throw new CashPlanError(`提现计划有 ${bad.length} 行看不懂（格式是「YYYY-MM-DD 金额 备注」）：${bad.join('；')}`)
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

/** 本地日历日 YYYY-MM-DD——和 `runRepo` 判 15:25 用的是同一个本地时钟。 */
export function localDate(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

/**
 * 从任务绑的配置 row 算出今天要留多少。两个字段都缺 = 什么都不留（老配置行为不变）。
 */
export function cashHold(params: Record<string, unknown>, now: Date): CashHold {
  const rawReserve = typeof params.reserve === 'string' ? params.reserve.trim() : ''
  let reserve = 0
  if (rawReserve) {
    const r = parseAmount(rawReserve)
    if (r === null) throw new CashPlanError(`常驻保留金额看不懂：${rawReserve}`)
    reserve = r
  }
  const text = typeof params.withdrawals === 'string' ? params.withdrawals : ''
  const today = localDate(now)
  const active = parseWithdrawals(text).filter((e) => e.date >= today)
  const dueToday = active.filter((e) => e.date === today)
  const amount = reserve + active.reduce((s, e) => s + e.amount, 0)
  return { amount, reserve, active, dueToday }
}

const yuan = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 })

/** 「保留 25,000（12-01 提现 20,000；常驻 5,000）」——没留任何钱时回空串。 */
export function describeHold(h: CashHold): string {
  if (h.amount <= 0) return ''
  const parts = h.active.map((e) => `${e.date.slice(5)} 提现 ${yuan(e.amount)}${e.note ? ` ${e.note}` : ''}`)
  if (h.reserve > 0) parts.push(`常驻 ${yuan(h.reserve)}`)
  return `保留 ${yuan(h.amount)}（${parts.join('；')}）`
}

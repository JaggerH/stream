/**
 * Deterministic relative-date resolver anchoring natural-language expressions
 * (EN + ZH) to a belief's `session_date` without mutating `session_date`.
 */

interface CalendarDate {
  year: number
  month: number
  day: number
}

const EN_NUMBER_WORDS: Readonly<Record<string, number>> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  couple: 2,
  three: 3,
  few: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  dozen: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
}

const ZH_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  俩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

function parseSessionCalendarDate(sessionDate: string): CalendarDate | null {
  if (typeof sessionDate !== 'string') return null
  const trimmed = sessionDate.trim()
  if (!trimmed) return null

  const ymd = trimmed.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/)
  if (ymd) {
    const year = Number(ymd[1])
    const month = Number(ymd[2])
    const day = Number(ymd[3])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const check = new Date(Date.UTC(year, month - 1, day))
      if (
        check.getUTCFullYear() === year &&
        check.getUTCMonth() + 1 === month &&
        check.getUTCDate() === day
      ) {
        return { year, month, day }
      }
    }
    return null
  }

  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return null
  const dt = new Date(ms)
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  }
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function shiftDays(base: CalendarDate, deltaDays: number): string {
  const dt = new Date(Date.UTC(base.year, base.month - 1, base.day + deltaDays))
  return formatYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
}

function shiftMonths(base: CalendarDate, deltaMonths: number): string {
  const totalMonths = base.year * 12 + (base.month - 1) + deltaMonths
  const targetYear = Math.floor(totalMonths / 12)
  const targetMonthZero = ((totalMonths % 12) + 12) % 12
  const maxDay = new Date(Date.UTC(targetYear, targetMonthZero + 1, 0)).getUTCDate()
  return formatYmd(targetYear, targetMonthZero + 1, Math.min(base.day, maxDay))
}

function parseEnglishCount(token: string): number | null {
  const clean = token.trim().toLowerCase()
  if (/^\d+$/.test(clean)) {
    const n = Number(clean)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  if (clean in EN_NUMBER_WORDS) return EN_NUMBER_WORDS[clean]
  return null
}

function parseChineseCount(token: string): number | null {
  const clean = token.trim()
  if (!clean) return null
  if (/^\d+$/.test(clean)) {
    const n = Number(clean)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  if (clean.length === 1 && clean in ZH_DIGITS) {
    return ZH_DIGITS[clean]
  }
  if (clean === '十') return 10
  const tenMatch = clean.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/)
  if (tenMatch) {
    const tens = tenMatch[1] ? ZH_DIGITS[tenMatch[1]] : 1
    const ones = tenMatch[2] ? ZH_DIGITS[tenMatch[2]] : 0
    return tens * 10 + ones
  }
  return null
}

function applyUnitShift(base: CalendarDate, count: number, unit: 'day' | 'week' | 'month' | 'year', sign: -1 | 1): string {
  if (unit === 'day') return shiftDays(base, sign * count)
  if (unit === 'week') return shiftDays(base, sign * count * 7)
  if (unit === 'month') return shiftMonths(base, sign * count)
  return shiftMonths(base, sign * count * 12)
}

function normalizeEnUnit(raw: string): 'day' | 'week' | 'month' | 'year' | null {
  const u = raw.toLowerCase()
  if (u === 'day' || u === 'days') return 'day'
  if (u === 'week' || u === 'weeks') return 'week'
  if (u === 'month' || u === 'months') return 'month'
  if (u === 'year' || u === 'years') return 'year'
  return null
}

/**
 * Resolve a relative date phrase against `sessionDate` into an ISO calendar date (`YYYY-MM-DD`).
 * Returns `null` when `sessionDate` is invalid or `expression` contains no supported relative phrase.
 */
export function resolveRelativeEventDate(expression: string, sessionDate: string): string | null {
  if (typeof expression !== 'string') return null
  const text = expression.trim()
  if (!text) return null
  const base = parseSessionCalendarDate(sessionDate)
  if (!base) return null

  // Exact multi-word EN phrases first (order matters: check "the day before yesterday" before "yesterday")
  if (/\bthe\s+day\s+before\s+yesterday\b/i.test(text)) return shiftDays(base, -2)
  if (/\bthe\s+day\s+after\s+tomorrow\b/i.test(text)) return shiftDays(base, 2)
  if (/\byesterday\b/i.test(text) || /\bthe\s+previous\s+day\b/i.test(text)) return shiftDays(base, -1)
  if (/\btomorrow\b/i.test(text)) return shiftDays(base, 1)
  if (/\btoday\b/i.test(text)) return shiftDays(base, 0)

  // Exact ZH phrases (order matters: 大前天 before 前天 before 昨天)
  if (/大前天/.test(text)) return shiftDays(base, -3)
  if (/前天/.test(text)) return shiftDays(base, -2)
  if (/昨天|昨日|前一天/.test(text)) return shiftDays(base, -1)
  if (/今天|今日/.test(text)) return shiftDays(base, 0)
  if (/后天/.test(text)) return shiftDays(base, 2)
  if (/明天|明日/.test(text)) return shiftDays(base, 1)

  // EN: "a couple of / a few / N days/weeks/months/years ago|earlier"
  const enAgo = text.match(
    /\b(?:a\s+)?(couple(?:\s+of)?|few|\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty)\s+(days?|weeks?|months?|years?)\s+(?:ago|earlier|back|before)\b/i,
  )
  if (enAgo) {
    const rawNum = enAgo[1].toLowerCase().replace(/\s+of$/, '')
    const count = parseEnglishCount(rawNum)
    const unit = normalizeEnUnit(enAgo[2])
    if (count !== null && unit) {
      return applyUnitShift(base, count, unit, -1)
    }
  }

  // EN: "in N days/weeks/months/years"
  const enIn = text.match(
    /\bin\s+(?:a\s+)?(couple(?:\s+of)?|few|\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty)\s+(days?|weeks?|months?|years?)\b/i,
  )
  if (enIn) {
    const rawNum = enIn[1].toLowerCase().replace(/\s+of$/, '')
    const count = parseEnglishCount(rawNum)
    const unit = normalizeEnUnit(enIn[2])
    if (count !== null && unit) {
      return applyUnitShift(base, count, unit, 1)
    }
  }

  // EN: "last/next week/month/year"
  if (/\blast\s+week\b/i.test(text)) return shiftDays(base, -7)
  if (/\blast\s+month\b/i.test(text)) return shiftMonths(base, -1)
  if (/\blast\s+year\b/i.test(text)) return shiftMonths(base, -12)
  if (/\bnext\s+week\b/i.test(text)) return shiftDays(base, 7)
  if (/\bnext\s+month\b/i.test(text)) return shiftMonths(base, 1)
  if (/\bnext\s+year\b/i.test(text)) return shiftMonths(base, 12)

  // ZH: "N天前 / N周前 / N个星期前 / N个月前 / N年前" (and 后)
  const zhRelative = text.match(
    /(\d+|[一二两俩三四五六七八九十]+)\s*(?:个)?\s*(天|日|周|星期|礼拜|月|年)\s*(前|之前|以前|后|之后|以后)/,
  )
  if (zhRelative) {
    const count = parseChineseCount(zhRelative[1])
    const unitToken = zhRelative[2]
    const dirToken = zhRelative[3]
    const sign: -1 | 1 = dirToken.includes('后') ? 1 : -1
    if (count !== null) {
      if (unitToken === '天' || unitToken === '日') return applyUnitShift(base, count, 'day', sign)
      if (unitToken === '周' || unitToken === '星期' || unitToken === '礼拜') {
        return applyUnitShift(base, count, 'week', sign)
      }
      if (unitToken === '月') return applyUnitShift(base, count, 'month', sign)
      if (unitToken === '年') return applyUnitShift(base, count, 'year', sign)
    }
  }

  // ZH: "上周 / 上个月 / 去年 / 下周 / 下个月 / 明年"
  if (/上周|上个?星期|上个?礼拜/.test(text)) return shiftDays(base, -7)
  if (/上个月|上月/.test(text)) return shiftMonths(base, -1)
  if (/去年/.test(text)) return shiftMonths(base, -12)
  if (/下周|下个?星期|下个?礼拜/.test(text)) return shiftDays(base, 7)
  if (/下个月|下月/.test(text)) return shiftMonths(base, 1)
  if (/明年/.test(text)) return shiftMonths(base, 12)

  return null
}

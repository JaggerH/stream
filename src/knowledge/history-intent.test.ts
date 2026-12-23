import { describe, expect, it } from 'vitest'
import { detectHistoryIntent, resolveRelativeEventDate } from './index.ts'

describe('detectHistoryIntent', () => {
  it('returns false with empty triggers for empty/blank/non-historical queries', () => {
    expect(detectHistoryIntent()).toEqual({ isHistorical: false, matchedTriggers: [] })
    expect(detectHistoryIntent('')).toEqual({ isHistorical: false, matchedTriggers: [] })
    expect(detectHistoryIntent('   ')).toEqual({ isHistorical: false, matchedTriggers: [] })

    const currentStateQueries = [
      'What is my current favorite restaurant?',
      'Where do I currently keep my old sneakers?',
      'How many bikes do I currently own?',
      'What day of the week do I take a cocktail-making class?',
      'How many Instagram followers do I currently have?',
      'What brand of BBQ sauce am I currently obsessed with?',
      '我现在的常住地址是哪里？',
      '我现在养了几只猫？',
      '本周五的会议几点开始？',
    ]
    for (const q of currentStateQueries) {
      const res = detectHistoryIntent(q)
      expect(res.isHistorical, `false positive on: "${q}" (triggers: ${res.matchedTriggers.join(', ')})`).toBe(false)
      expect(res.matchedTriggers).toEqual([])
    }
  })

  it('detects English historical and before-vs-after comparison triggers', () => {
    const cases: Array<[string, string]> = [
      ['Where do I initially keep my old sneakers?', 'initial'],
      ['How many engineers do I lead when I just started my new role as Senior Software Engineer?', 'when i started'],
      ['For the coffee-to-water ratio in my French press, did I switch to more water per tablespoon of coffee, or less?', 'more...or less'],
      ['What was my previous frequent flyer status on United Airlines before I got the current status?', 'previous'],
      ['How many autographed baseballs have I added to my collection in the first three months of collection?', 'first N period'],
      ['What day of the week did I meet with my previous language exchange tutor Juan?', 'previous'],
      ['What new kitchen gadget did I invest in before getting the Air Fryer?', 'before'],
      ['What did I used to drink in the morning?', 'used to'],
      ['What was my original budget?', 'original'],
      ['How did my commute change over time?', 'over time'],
      ['Compare my old setup vs. new setup', 'vs'],
      ['Did I increase or decrease my daily caffeine limit?', 'increase or decrease'],
      ['Who was my last tutor?', 'last role/status'],
      ['How does my pace look compared to April?', 'compared to'],
      ['What was my former title?', 'former'],
      ['Tell me the prior salary figure', 'prior'],
      ['How did it changed from $29 to $39?', 'changed from'],
      ['Show me the price history', 'history'],
    ]

    for (const [q, expectedTrigger] of cases) {
      const res = detectHistoryIntent(q)
      expect(res.isHistorical, `missed historical query: "${q}"`).toBe(true)
      expect(res.matchedTriggers).toContain(expectedTrigger)
    }
  })

  it('detects Chinese historical and comparison triggers', () => {
    const cases: Array<[string, string]> = [
      ['我之前的会员等级是什么？', '之前'],
      ['最开始我把旧球鞋放在哪里？最初是放床底吗？', '最初'],
      ['以前我每周去几次健身房？', '以前'],
      ['变化前的咖啡配比是多少？', '变化前'],
      ['我曾经用过哪个软件？', '曾经'],
      ['原本的计划是什么？', '原本'],
      ['原来的导师是谁？', '原来'],
      ['先前的报价是多少？', '先前'],
      ['上一次体检结果是什么？', '上一次'],
      ['上一个岗位是什么？', '上一个'],
      ['前任经理是谁？', '前任'],
      ['对比一下现在的速度', '对比'],
      ['相比三月有什么变化？', '相比'],
      ['水比例是变多还是变少了？', '变多'],
      ['一开始我带了几名工程师？', '一开始'],
      ['刚开头的时候每天练多久？', '刚开头'],
      ['刚开始工作时住在哪里？', '刚开始'],
      ['最初几个月收集了几个签名球？', '最初几个月'],
      ['前几个月一共跑了几次？', '前几个月'],
      ['我的目标从50级变成多少了？', '从...变'],
    ]

    for (const [q, expectedTrigger] of cases) {
      const res = detectHistoryIntent(q)
      expect(res.isHistorical, `missed ZH query: "${q}"`).toBe(true)
      expect(res.matchedTriggers).toContain(expectedTrigger)
    }
  })
})

describe('resolveRelativeEventDate', () => {
  it('resolves English relative phrases anchored to sessionDate', () => {
    expect(resolveRelativeEventDate('today', '2023-05-19T14:00:00.000Z')).toBe('2023-05-19')
    expect(resolveRelativeEventDate('yesterday', '2023-05-21T22:02:00.000Z')).toBe('2023-05-20')
    expect(resolveRelativeEventDate('the Air Fryer I got yesterday', '2023-05-21T22:02:00.000Z')).toBe('2023-05-20')
    expect(resolveRelativeEventDate('the day before yesterday', '2023-05-21')).toBe('2023-05-19')
    expect(resolveRelativeEventDate('three weeks ago', '2023-05-19')).toBe('2023-04-28')
    expect(resolveRelativeEventDate('5 days ago', '2023-05-19')).toBe('2023-05-14')
    expect(resolveRelativeEventDate('2 months ago', '2023-05-19')).toBe('2023-03-19')
    expect(resolveRelativeEventDate('1 year ago', '2023-05-19')).toBe('2022-05-19')
    expect(resolveRelativeEventDate('last week', '2023-05-19')).toBe('2023-05-12')
    expect(resolveRelativeEventDate('last month', '2023-03-31')).toBe('2023-02-28')
    expect(resolveRelativeEventDate('last month', '2024-03-31')).toBe('2024-02-29')
    expect(resolveRelativeEventDate('a couple of weeks ago', '2023-05-19')).toBe('2023-05-05')
  })

  it('resolves Chinese relative phrases anchored to sessionDate', () => {
    expect(resolveRelativeEventDate('昨天买的', '2023-05-21')).toBe('2023-05-20')
    expect(resolveRelativeEventDate('前天去过', '2023-05-21')).toBe('2023-05-19')
    expect(resolveRelativeEventDate('大前天', '2023-05-21')).toBe('2023-05-18')
    expect(resolveRelativeEventDate('3天前', '2023-05-21')).toBe('2023-05-18')
    expect(resolveRelativeEventDate('三周前', '2023-05-19')).toBe('2023-04-28')
    expect(resolveRelativeEventDate('2个月前', '2023-05-19')).toBe('2023-03-19')
    expect(resolveRelativeEventDate('两个月前', '2023-05-19')).toBe('2023-03-19')
    expect(resolveRelativeEventDate('上周', '2023-05-19')).toBe('2023-05-12')
    expect(resolveRelativeEventDate('上个月', '2023-05-19')).toBe('2023-04-19')
    expect(resolveRelativeEventDate('去年', '2023-05-19')).toBe('2022-05-19')
  })

  it('returns null for unrecognized expressions or invalid sessionDate', () => {
    expect(resolveRelativeEventDate('some random text', '2023-05-19')).toBeNull()
    expect(resolveRelativeEventDate('', '2023-05-19')).toBeNull()
    expect(resolveRelativeEventDate('yesterday', 'not-a-date')).toBeNull()
    expect(resolveRelativeEventDate('yesterday', '2023-02-30')).toBeNull()
  })
})

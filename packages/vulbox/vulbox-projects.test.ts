// packages/vulbox/vulbox-projects.test.ts
//
// Pure mock tests for the read-only vulbox-projects browser recipe:
//   - real shipped recipe passes validateRecipe and package registration;
//   - the in-page evaluate call is extracted from the shipped JSON and driven against a
//     fake fetch (zero real Chrome, zero external network);
//   - login loss and captcha/WAF/403/429 stop immediately without retry/bypass;
//   - filters, clamps, cross-hall dedupe, bounty/date parsing and output fields;
//   - runner maps recipe-reported `needs-login:` / `blocked:` prefixes to typed outcomes.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadRecipePackages, BUILTIN_LAYER_SCAN } from '../../src/replay/recipe-package.ts'
import { validateRecipe } from '../../src/replay/recipe-store.ts'
import { validateParams } from '../../src/mcp/validate-params.ts'
import { RecipeRunner } from '../../src/replay/recipe-runner.ts'
import type { PageDriver } from '../../src/replay/actions.ts'
import type { CanonicalBrowserRecipe } from '../../src/replay/recipe.ts'
import { NeedsLoginError, SiteChallengeError, sessionOutcomeToItems } from '../../src/adapters/replay/adapter.ts'

const RAW = JSON.parse(
  readFileSync(new URL('./vulbox-projects.recipe.json', import.meta.url), 'utf8'),
) as unknown
const RECIPE = RAW as CanonicalBrowserRecipe
const CALL_SRC = (RECIPE.steps[0] as { call: string }).call
const call = new Function(`return (${CALL_SRC})`)() as (
  cursor: string,
  num: number,
  params: Record<string, unknown>,
) => Promise<{ items: Array<Record<string, unknown>> }>

const PACKAGES_DIR = fileURLToPath(new URL('../', import.meta.url))
const NOW = new Date('2026-12-21T00:00:00.000Z')

interface FetchCall {
  url: string
  init?: RequestInit
}

interface MockResponse {
  status?: number
  body: unknown
  contentType?: string
}

type Handler = (url: URL, call: FetchCall) => MockResponse | undefined

function json(body: unknown, status = 200): MockResponse {
  return { status, body, contentType: 'application/json; charset=utf-8' }
}

function html(body: string, status = 200): MockResponse {
  return { status, body, contentType: 'text/html; charset=utf-8' }
}

function basicOk() {
  return json({ code: 200, data: { logged: true, user: { username: 'jagger0101' } } })
}

const series = (ts: string) => Math.floor(Date.parse(ts) / 1000)

const PROJECTS = [
  {
    id: 101,
    task_title: '开源 SRC 项目',
    task_desc: '<p>代码审计与白盒测试，AI 辅助审计</p>',
    goto: 'https://user.vulbox.com/projectHall/projectDetail/38',
    task_website: 'https://target.invalid/scope',
    bonus_range: {
      serious_min: 1000,
      serious_max: 12000,
      high_min: 500,
      high_max: 45000,
      middle_min: 100,
      middle_max: 1000,
      low_min: 0,
      low_max: 100,
    },
    task_bonus_level: '高',
    task_stime: series('2026-12-20T00:00:00.000Z'),
    task_etime: series('2027-01-01T00:00:00.000Z'),
    status: 0,
    task_is_src: 1,
    difficult_name: '高难',
    business_type: 'Web',
    task_skill: '["Web","AI"]',
    tags: [{ key: '类型', value: '开源' }],
    type: 1,
  },
  {
    id: 102,
    task_title: '已结束的普通项目',
    task_desc: '普通业务系统',
    goto: 'https://user.vulbox.com/projectHall/projectDetail/102',
    bonus_range: { serious_min: 100, serious_max: 500 },
    task_stime: series('2026-11-01T00:00:00.000Z'),
    task_etime: 0,
    status: 1,
    task_is_src: 0,
    difficult_name: '低',
    business_type: 'Web',
    task_skill: '["Java"]',
    tags: [],
  },
]

const FLASH = [
  {
    id: 201,
    task_title: '第3679期 闪测',
    status: 3,
    task_skill: ['Web', '移动客户端'],
    rewards: ['fragment'],
    is_joined: false,
    join_available: true,
    audit_application: false,
  },
  {
    id: 202,
    task_title: 'AI 闪测',
    status: 1,
    task_skill: ['Web'],
    rewards: ['fragment'],
    is_joined: false,
    join_available: true,
    audit_application: false,
  },
]

const SRC = [
  {
    id: 101,
    task_title: '开源 SRC 项目',
    task_desc: '代码审计与白盒测试，AI 辅助审计',
    reward_range: '100 ~ 45000',
    difficulty_name: '专家',
    task_stime: '2026-12-01 00:00',
    task_etime: '2027-01-10 08:00',
    task_website: 'https://lsrc.vulbox.com',
    src_url: 'https://src.vulbox.com/project/101',
    src_cant_submit_vul: false,
    activities: [],
  },
  {
    id: 301,
    task_title: '暂停中的企业 SRC',
    task_desc: '暂停收集漏洞',
    reward_range: '1000 ~ 8000',
    difficulty_name: '中',
    task_stime: '2026-11-01 00:00',
    task_etime: '2027-02-01 00:00',
    task_website: 'https://src.vulbox.com',
    src_url: 'https://src.vulbox.com/project/301',
    src_cant_submit_vul: true,
    activities: [],
  },
  {
    id: 302,
    task_title: '白盒 代码审计 企业SRC',
    task_desc: '专属项目，提供源码与测试环境',
    reward_range: '5000 ~ 15000',
    difficulty_name: '高',
    task_stime: '2026-12-10 12:00',
    task_etime: '2027-01-05 12:00',
    task_website: 'https://src.vulbox.com/project/302',
    src_url: 'https://src.vulbox.com/project/302',
    status: 0,
    task_status: 0,
    task_shelf: 1,
    src_cant_submit_vul: false,
    activities: [],
  },
  {
    id: 303,
    task_title: '理想 SRC',
    task_desc: '暂停收集漏洞',
    reward_range: '100 ~ 2000',
    difficulty_name: '中',
    task_stime: '2026-11-01 00:00',
    task_etime: '2027-02-01 00:00',
    task_website: 'https://src.vulbox.com/project/303',
    src_url: 'https://src.vulbox.com/project/303',
    status: 1,
    task_status: 1,
    task_shelf: 1,
    src_cant_submit_vul: false,
    activities: [],
  },
  {
    id: 304,
    task_title: '声网 SRC',
    task_desc: '暂停收集漏洞',
    reward_range: '100 ~ 2000',
    difficulty_name: '中',
    task_stime: '2026-11-01 00:00',
    task_etime: '2027-02-01 00:00',
    task_website: 'https://src.vulbox.com/project/304',
    src_url: 'https://src.vulbox.com/project/304',
    status: 1,
    task_status: 1,
    task_shelf: 1,
    src_cant_submit_vul: false,
    activities: [],
  },
  {
    id: 305,
    task_title: '美高梅 SRC',
    task_desc: '暂停收集漏洞',
    reward_range: '100 ~ 2000',
    difficulty_name: '中',
    task_stime: '2026-11-01 00:00',
    task_etime: '2027-02-01 00:00',
    task_website: 'https://src.vulbox.com/project/305',
    src_url: 'https://src.vulbox.com/project/305',
    status: 1,
    task_status: 1,
    task_shelf: 1,
    src_cant_submit_vul: false,
    activities: [],
  },
  {
    id: 306,
    task_title: '已结束的 SRC',
    task_desc: '活动已结束',
    reward_range: '100 ~ 2000',
    difficulty_name: '中',
    task_stime: '2026-10-01 00:00',
    task_etime: '2026-11-01 00:00',
    task_website: 'https://src.vulbox.com/project/306',
    src_url: 'https://src.vulbox.com/project/306',
    status: 2,
    task_status: 2,
    task_shelf: 1,
    src_cant_submit_vul: false,
    activities: [],
  },
  {
    id: 307,
    task_title: '已下架的 SRC',
    task_desc: '已下架项目',
    reward_range: '100 ~ 2000',
    difficulty_name: '中',
    task_stime: '2026-11-01 00:00',
    task_etime: '2027-02-01 00:00',
    task_website: 'https://src.vulbox.com/project/307',
    src_url: 'https://src.vulbox.com/project/307',
    status: 0,
    task_status: 0,
    task_shelf: 0,
    src_cant_submit_vul: false,
    activities: [],
  },
]

function defaultHandler(url: URL): MockResponse | undefined {
  if (url.pathname === '/web/account/basic-info') return basicOk()
  if (url.pathname === '/web/project/projects') {
    return json({ code: 200, data: { data: PROJECTS, total: PROJECTS.length } })
  }
  if (url.pathname === '/web/project/flash/projects') {
    return json({ code: 200, data: { data: FLASH, total: FLASH.length } })
  }
  if (url.pathname === '/web/project/enterprise/src') {
    return json({ code: 200, data: { data: SRC, total: SRC.length } })
  }
  return undefined
}

let calls: FetchCall[] = []
let originalLocation: PropertyDescriptor | undefined
let originalDocument: PropertyDescriptor | undefined

function installMocks(opts: { handler?: Handler; location?: string; bodyText?: string; title?: string; challengeSelector?: string } = {}) {
  calls = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const record: FetchCall = { url: rawUrl, init }
    calls.push(record)
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' || url.hostname !== 'vapi.vulbox.com') {
      throw new Error(`unexpected outbound request in test: ${rawUrl}`)
    }
    const res = (opts.handler ? opts.handler(url, record) : undefined) ?? defaultHandler(url)
    if (!res) throw new Error(`unexpected URL: ${rawUrl}`)
    const body = typeof res.body === 'string' ? res.body : JSON.stringify(res.body)
    return new Response(body, {
      status: res.status ?? 200,
      headers: { 'content-type': res.contentType ?? 'application/json; charset=utf-8' },
    })
  }
  vi.stubGlobal('fetch', fetchImpl as unknown as typeof fetch)

  if (opts.location !== undefined) {
    vi.stubGlobal('location', { href: opts.location })
  }
  if (opts.bodyText !== undefined || opts.title !== undefined || opts.challengeSelector !== undefined) {
    vi.stubGlobal('document', {
      title: opts.title ?? '漏洞盒子',
      body: { innerText: opts.bodyText ?? '', textContent: opts.bodyText ?? '' },
      querySelector: (sel: string) => (opts.challengeSelector && sel === opts.challengeSelector ? {} : null),
      querySelectorAll: () => [],
    })
  }
}

function fakeDriver(overrides: Partial<PageDriver> = {}): PageDriver {
  return {
    exists: async () => false,
    goto: async () => {},
    scrollOnce: async () => {},
    openItem: async () => {},
    click: async () => true,
    back: async () => {},
    type: async () => true,
    submit: async () => true,
    sleep: async () => {},
    moveMouse: async () => {},
    ...overrides,
  }
}

beforeEach(() => {
  originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation)
  else delete (globalThis as { location?: unknown }).location
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
  else delete (globalThis as { document?: unknown }).document
})

describe('vulbox-projects recipe contract and registration', () => {
  it('passes validateRecipe and is a valid, non-action browser source with defaults', () => {
    expect(() => validateRecipe('vulbox-projects', structuredClone(RAW))).not.toThrow()
    expect(RECIPE.kind).toBe('browser')
    expect(RECIPE.meta?.action).toBeUndefined()
    expect(RECIPE.session).toMatchObject({
      facility: 'vulbox',
      lifecycle: 'one-shot',
      visibility: 'unattended',
      placement: 'background-tab',
    })
    const schema = RECIPE.meta?.params_schema ?? {}
    expect(schema).toHaveProperty('halls')
    expect(schema).toHaveProperty('search')
    expect(schema).toHaveProperty('only_open')
    expect(schema).toHaveProperty('focus_only')
    expect(schema).toHaveProperty('min_max_bounty')
    expect(schema).toHaveProperty('order_by')
    expect(schema).toHaveProperty('page_size')
    expect(schema).toHaveProperty('max_pages')
    expect(() => validateParams(schema, {})).not.toThrow()
    expect(() => validateParams(schema, {
      halls: 'projects,flash,src',
      search: 'AI',
      only_open: true,
      focus_only: false,
      min_max_bounty: 10000,
      order_by: 'time',
      page_size: 20,
      max_pages: 1,
    })).not.toThrow()
  })

  it('registers under @streamapp/vulbox/vulbox-projects with session cookie auth', () => {
    const loaded = loadRecipePackages(PACKAGES_DIR, BUILTIN_LAYER_SCAN)
    expect(loaded.recipes.has('@streamapp/vulbox/vulbox-projects')).toBe(true)
    const manifest = loaded.descriptors.flatMap((d) => d.sources).find((s) => s.id === '@streamapp/vulbox/vulbox-projects')
    expect(manifest).toBeTruthy()
    expect(manifest).toMatchObject({
      adapter: 'replay',
      facility: { key: 'vulbox', label: '漏洞盒子' },
      auth: { type: 'session', facility: 'vulbox', login: 'cookie', cookieDomain: 'vulbox.com' },
    })
    expect(manifest?.capabilities).toEqual(expect.arrayContaining(['timeline', 'search']))
    expect(loaded.recipes.get('@streamapp/vulbox/vulbox-projects')?.meta?.action).toBeUndefined()
  })
})

describe('vulbox-projects in-page call: parsing, filtering, output', () => {
  it('defaults to all 3 halls, parses JSON, dedupes projects+src and computes structured fields', async () => {
    installMocks()
    const out = await call('', 20, {})
    const items = out.items

    // Requests: basic-info first, then projects/flash/src, all GET + credentials include.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/web/account/basic-info',
      '/web/project/projects',
      '/web/project/flash/projects',
      '/web/project/enterprise/src',
    ])
    expect(calls.every((c) => c.init?.method === 'GET' && c.init?.credentials === 'include')).toBe(true)
    const projectsUrl = new URL(calls[1]!.url)
    expect(projectsUrl.searchParams.get('page_size')).toBe('20')
    expect(projectsUrl.searchParams.get('order_by')).toBe('time')
    expect(projectsUrl.searchParams.get('status')).toBe('0')
    expect(projectsUrl.searchParams.get('type')).toBe('-1')
    expect(new URL(calls[2]!.url).searchParams.get('pageSize')).toBe('20')
    expect(new URL(calls[3]!.url).searchParams.get('order_by')).toBe('latest')

    // Default only_open=true excludes projects.status=1, flash.status=3 and src paused.
    expect(items.map((i) => `${i.hall}:${i.project_id}`).sort()).toEqual(['flash:202', 'projects:101', 'src:302'])
    expect(calls.some((c) => /target\.invalid|projectDetail/.test(c.url))).toBe(false)

    const merged = items.find((i) => i.project_id === 101)!
    expect(merged).toMatchObject({
      guid: 'vulbox:project:101',
      hall: 'projects',
      project_id: 101,
      name: '开源 SRC 项目',
      title: '开源 SRC 项目',
      max_bounty_cny: 45000,
      min_bounty_cny: 0,
      bounty_range_text: '￥0-￥45000',
      remaining_days: 11,
      end_time: '2027-01-01T00:00:00.000Z',
      difficulty: '高难',
      status_label: 'open',
      is_src: true,
      focus_matched: true,
      source_halls: ['projects', 'src'],
      dual_source: true,
      url: 'https://user.vulbox.com/projectHall/projectDetail/38',
    })
    expect(merged.summary).toContain('项目大厅')
    expect(merged.summary).toContain('赏金：￥0-￥45000')
    expect(merged.summary).toContain('剩余 11 天')
    expect(merged.scope_summary).toContain('代码审计与白盒测试')
    expect(merged.scope_summary).toContain('业务：Web')
    expect(merged.scope_summary).toContain('技能：Web/AI')
    expect(merged.scope_summary).toContain('标签：类型:开源')
    expect(merged.focus_reasons).toEqual(expect.arrayContaining([
      '命中关键词：开源', '命中关键词：白盒', '命中关键词：代码审计', '命中关键词：AI', '最高赏金≥￥10000',
    ]))
    expect(merged.content).toContain('代码审计与白盒测试')
    expect(merged.publishedAt).toBe('2026-12-20T00:00:00.000Z')

    const flash = items.find((i) => i.hall === 'flash')!
    expect(flash).toMatchObject({
      project_id: 202,
      max_bounty_cny: null,
      bounty_range_text: '碎银',
      remaining_days: null,
      end_time: null,
      status_label: 'open',
      is_src: false,
      url: 'https://www.vulbox.com/flashFesting/hall#flash-202',
      focus_matched: true,
      is_joined: false,
      join_available: true,
      audit_application: false,
    })
    expect(flash.focus_reasons).toEqual(expect.arrayContaining(['命中关键词：AI']))

    const srcOnly = items.find((i) => i.hall === 'src')!
    expect(srcOnly).toMatchObject({
      project_id: 302,
      max_bounty_cny: 15000,
      min_bounty_cny: 5000,
      bounty_range_text: '￥5000-￥15000',
      end_time: '2027-01-05T04:00:00.000Z',
      remaining_days: 15.2,
      status_label: '进行中',
      is_src: true,
      url: 'https://src.vulbox.com/project/302',
    })
    expect(srcOnly.focus_reasons).toEqual(expect.arrayContaining([
      '命中关键词：白盒', '命中关键词：代码审计', '命中关键词：专属', '最高赏金≥￥10000',
    ]))
  })

  it('supports halls string/array, only_open=false, focus_only, min_max_bounty and search', async () => {
    installMocks()
    const closed = await call('', 20, {
      halls: 'projects,flash,src',
      only_open: 'false',
    })
    expect(closed.items.map((i) => `${i.hall}:${i.project_id}`).sort()).toEqual([
      'flash:201', 'flash:202', 'projects:101', 'projects:102', 'src:301', 'src:302',
      'src:303', 'src:304', 'src:305', 'src:306', 'src:307',
    ])
    expect(closed.items.find((i) => i.project_id === 102)).toMatchObject({
      status_label: 'ended',
      remaining_days: null,
      end_time: null,
    })
    expect(closed.items.find((i) => i.project_id === 201)).toMatchObject({
      status_label: 'ended',
      bounty_range_text: '碎银',
    })
    expect(closed.items.find((i) => i.project_id === 301)).toMatchObject({
      status_label: 'paused',
      is_src: true,
    })

    calls = []
    const arrayHall = await call('', 20, { halls: ['src'], only_open: false })
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/web/account/basic-info',
      '/web/project/enterprise/src',
    ])
    expect(arrayHall.items.map((i) => i.project_id).sort()).toEqual([101, 301, 302, 303, 304, 305, 306, 307])

    const focus = await call('', 20, { only_open: false, focus_only: true })
    expect(focus.items.every((i) => i.focus_matched === true)).toBe(true)
    expect(focus.items.map((i) => i.project_id).sort()).toEqual([101, 202, 302])

    const min = await call('', 20, { only_open: false, min_max_bounty: 10000 })
    expect(min.items.map((i) => i.project_id).sort()).toEqual([101, 302])

    const searched = await call('', 20, { search: 'AI' })
    expect(searched.items.map((i) => i.project_id)).toEqual([101, 202])
  })

  it('filters paused enterprise src (status=1/task_status=1) out of only_open and labels statuses accurately', async () => {
    const paused = Array.from({ length: 31 }, (_, i) => ({
      id: 400 + i,
      task_title: `暂停中企业 SRC ${i}`,
      task_desc: '暂停收集漏洞',
      reward_range: '100 ~ 2000',
      task_stime: '2026-11-01 00:00',
      task_etime: '2027-02-01 00:00',
      src_url: `https://src.vulbox.com/project/${400 + i}`,
      status: 1,
      task_status: 1,
      task_shelf: 1,
      src_cant_submit_vul: false,
      activities: [],
    }))
    const open = {
      id: 500,
      task_title: '真实开放企业 SRC',
      task_desc: '正常收集漏洞',
      reward_range: '100 ~ 2000',
      task_stime: '2026-12-01 00:00',
      task_etime: '2027-02-01 00:00',
      src_url: 'https://src.vulbox.com/project/500',
      status: 0,
      task_status: 0,
      task_shelf: 1,
      src_cant_submit_vul: false,
      activities: [],
    }
    const ended = { ...open, id: 501, task_title: '已结束企业 SRC', status: 2, task_status: 2, src_url: 'https://src.vulbox.com/project/501' }
    const offShelf = { ...open, id: 502, task_title: '已下架企业 SRC', task_shelf: 0, src_url: 'https://src.vulbox.com/project/502' }
    const cantSubmit = { ...open, id: 503, task_title: '不可提交企业 SRC', src_cant_submit_vul: true, src_url: 'https://src.vulbox.com/project/503' }
    const rows = [open, ended, offShelf, cantSubmit, ...paused]
    installMocks({
      handler: (url) => {
        if (url.pathname === '/web/account/basic-info') return basicOk()
        if (url.pathname === '/web/project/enterprise/src') return json({ code: 200, data: { data: rows, total: rows.length } })
        return undefined
      },
    })

    const openResult = await call('', 20, { halls: 'src' })
    expect(openResult.items.map((i) => i.project_id)).toEqual([500])
    expect(openResult.items[0]).toMatchObject({ status_label: '进行中', is_src: true })

    calls = []
    installMocks({
      handler: (url) => {
        if (url.pathname === '/web/account/basic-info') return basicOk()
        if (url.pathname === '/web/project/enterprise/src') return json({ code: 200, data: { data: rows, total: rows.length } })
        return undefined
      },
    })
    const allResult = await call('', 20, { halls: 'src', only_open: false })
    expect(allResult.items).toHaveLength(rows.length)
    const byId = new Map(allResult.items.map((i) => [i.project_id, i]))
    expect(byId.get(500)).toMatchObject({ status_label: '进行中' })
    expect(byId.get(501)).toMatchObject({ status_label: '已结束' })
    expect(byId.get(502)).toMatchObject({ status_label: '已下架' })
    expect(byId.get(503)).toMatchObject({ status_label: 'paused' })
    for (let i = 0; i < 31; i++) {
      expect(byId.get(400 + i)).toMatchObject({ status_label: '暂停中' })
    }

    // Default fixture: only_open=true keeps only open src; only_open=false labels every paused/ended/off-shelf row.
    calls = []
    installMocks()
    const srcDefault = await call('', 20, { halls: 'src' })
    expect(srcDefault.items.map((i) => i.project_id).sort()).toEqual([101, 302])
    calls = []
    installMocks()
    const srcFalse = await call('', 20, { halls: 'src', only_open: false })
    const srcById = new Map(srcFalse.items.map((i) => [i.project_id, i]))
    for (const id of [303, 304, 305]) expect(srcById.get(id)).toMatchObject({ status_label: '暂停中' })
    expect(srcById.get(306)).toMatchObject({ status_label: '已结束' })
    expect(srcById.get(307)).toMatchObject({ status_label: '已下架' })
  })

  it('clamps page_size to 10..50, max_pages to 1..3 and maps enterprise order_by', async () => {
    const handler: Handler = (url) => {
      if (url.pathname === '/web/account/basic-info') return basicOk()
      if (url.pathname === '/web/project/projects') {
        // Return exactly page_size rows so the loop continues up to max_pages.
        const n = Number(url.searchParams.get('page_size') ?? '20')
        return json({ code: 200, data: { data: Array.from({ length: n }, (_, i) => ({ id: 1000 + i, task_title: `p${i}`, status: 0 })) } })
      }
      if (url.pathname === '/web/project/flash/projects') {
        const n = Number(url.searchParams.get('pageSize') ?? '20')
        return json({ code: 200, data: { data: Array.from({ length: n }, (_, i) => ({ id: 2000 + i, task_title: `f${i}`, status: 1 })) } })
      }
      if (url.pathname === '/web/project/enterprise/src') {
        const n = Number(url.searchParams.get('page_size') ?? '20')
        return json({ code: 200, data: { data: Array.from({ length: n }, (_, i) => ({ id: 3000 + i, task_title: `s${i}` })) } })
      }
      return undefined
    }
    installMocks({ handler })
    await call('', 20, {
      halls: 'projects,flash,src',
      page_size: 5,
      max_pages: 99,
      only_open: false,
      order_by: 'bonus',
    })
    const urls = calls.map((c) => new URL(c.url))
    const projectPages = urls.filter((u) => u.pathname === '/web/project/projects')
    const flashPages = urls.filter((u) => u.pathname === '/web/project/flash/projects')
    const srcPages = urls.filter((u) => u.pathname === '/web/project/enterprise/src')
    expect(projectPages).toHaveLength(3)
    expect(flashPages).toHaveLength(3)
    expect(srcPages).toHaveLength(3)
    expect(projectPages.every((u) => u.searchParams.get('page_size') === '10')).toBe(true)
    expect(projectPages.every((u) => u.searchParams.get('order_by') === 'bounty')).toBe(true)
    expect(projectPages.every((u) => u.searchParams.get('order_by') !== 'bonus')).toBe(true)
    expect(srcPages.every((u) => u.searchParams.get('order_by') === 'normal')).toBe(true)

    calls = []
    installMocks()
    await call('', 20, { halls: 'projects', page_size: 999, max_pages: 0 })
    const u = new URL(calls[1]!.url)
    expect(u.searchParams.get('page_size')).toBe('50')
    expect(calls.filter((c) => new URL(c.url).pathname === '/web/project/projects')).toHaveLength(1)
  })

  it('maps order_by bonus/bounty to projects order_by=bounty and enterprise src order_by=normal', async () => {
    for (const orderBy of ['bonus', 'bounty'] as const) {
      calls = []
      installMocks()
      await call('', 20, { halls: 'projects,src', order_by: orderBy })
      const urls = calls.map((c) => new URL(c.url))
      const projectsUrl = urls.find((u) => u.pathname === '/web/project/projects')!
      const srcUrl = urls.find((u) => u.pathname === '/web/project/enterprise/src')!
      expect(projectsUrl.searchParams.get('order_by')).toBe('bounty')
      expect(projectsUrl.searchParams.get('order_by')).not.toBe('bonus')
      expect(calls.some((c) => /[?&]order_by=bonus(?:&|$)/.test(c.url))).toBe(false)
      expect(srcUrl.searchParams.get('order_by')).toBe('normal')
    }

    for (const [orderBy, expectedProjects, expectedSrc] of [
      ['normal', 'normal', 'normal'],
      ['time', 'time', 'latest'],
    ] as const) {
      calls = []
      installMocks()
      await call('', 20, { halls: 'projects,src', order_by: orderBy })
      const urls = calls.map((c) => new URL(c.url))
      expect(urls.find((u) => u.pathname === '/web/project/projects')!.searchParams.get('order_by')).toBe(expectedProjects)
      expect(urls.find((u) => u.pathname === '/web/project/enterprise/src')!.searchParams.get('order_by')).toBe(expectedSrc)
    }
  })

  it('rejects invalid input params before making any network call', async () => {
    installMocks()
    await expect(call('', 20, { halls: 'unknown' })).rejects.toThrow(/input-error:.*halls/)
    await expect(call('', 20, { order_by: 'weird' })).rejects.toThrow(/input-error:.*order_by/)
    await expect(call('', 20, { min_max_bounty: 'abc' })).rejects.toThrow(/input-error:.*min_max_bounty/)
    expect(calls).toHaveLength(0)
  })
})

describe('vulbox-projects safety boundaries', () => {
  it('basic-info logged=false or code!=200 stops as needs-login without list calls', async () => {
    installMocks({
      handler: (url) => url.pathname === '/web/account/basic-info'
        ? json({ code: 200, data: { logged: false } })
        : undefined,
    })
    await expect(call('', 20, {})).rejects.toThrow(/^needs-login:.*账号校验未通过/)
    expect(calls).toHaveLength(1)

    calls = []
    installMocks({
      handler: (url) => url.pathname === '/web/account/basic-info'
        ? json({ code: 400, data: { logged: true } })
        : undefined,
    })
    await expect(call('', 20, {})).rejects.toThrow(/^needs-login:/)
    expect(calls).toHaveLength(1)
  })

  it('HTTP 401 or login-page redirect stops as needs-login', async () => {
    installMocks({
      handler: (url) => url.pathname === '/web/account/basic-info'
        ? { status: 401, body: { msg: 'unauthorized' } }
        : undefined,
    })
    await expect(call('', 20, {})).rejects.toThrow(/^needs-login:.*HTTP 401/)
    expect(calls).toHaveLength(1)

    calls = []
    installMocks({ location: 'https://www.vulbox.com/login?redirect=%2Fprojects%2Flist' })
    await expect(call('', 20, {})).rejects.toThrow(/^needs-login:/)
    expect(calls).toHaveLength(0)
  })

  it('HTTP 403/429, API challenge HTML and visible captcha stop as blocked with zero retry', async () => {
    installMocks({
      handler: (url) => url.pathname === '/web/account/basic-info'
        ? { status: 429, body: { msg: 'too many requests' } }
        : undefined,
    })
    await expect(call('', 20, {})).rejects.toThrow(/^blocked:.*HTTP 429/)
    expect(calls).toHaveLength(1)

    calls = []
    installMocks({
      handler: (url) => {
        if (url.pathname === '/web/account/basic-info') return basicOk()
        if (url.pathname === '/web/project/flash/projects') return { status: 403, body: 'forbidden' }
        return undefined
      },
    })
    await expect(call('', 20, { halls: 'flash' })).rejects.toThrow(/^blocked:.*HTTP 403/)
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/web/account/basic-info',
      '/web/project/flash/projects',
    ])

    calls = []
    installMocks({
      handler: (url) => {
        if (url.pathname === '/web/account/basic-info') return basicOk()
        if (url.pathname === '/web/project/flash/projects') {
          return html('<html><body>请完成人机验证 / 滑块验证</body></html>', 200)
        }
        return undefined
      },
    })
    await expect(call('', 20, { halls: 'flash' })).rejects.toThrow(/^blocked:.*非 JSON 挑战页/)
    expect(calls).toHaveLength(2)

    calls = []
    installMocks({
      handler: (url) => {
        if (url.pathname === '/web/account/basic-info') return basicOk()
        if (url.pathname === '/web/project/flash/projects') {
          return html('<!doctype html><html><head><title>Just a moment...</title></head><body></body></html>', 200)
        }
        return undefined
      },
    })
    await expect(call('', 20, { halls: 'flash' })).rejects.toThrow(/^blocked:.*非 JSON 挑战页/)
    expect(calls).toHaveLength(2)

    calls = []
    installMocks({ bodyText: '请完成人机验证后继续', title: '安全验证' })
    await expect(call('', 20, {})).rejects.toThrow(/^blocked:.*验证/)
    expect(calls).toHaveLength(0)

    calls = []
    installMocks({ challengeSelector: '#nc_1_wrapper' })
    await expect(call('', 20, {})).rejects.toThrow(/^blocked:.*nc_1_wrapper/)
    expect(calls).toHaveLength(0)

    calls = []
    installMocks({ location: 'https://www.vulbox.com/verify?from=projects' })
    await expect(call('', 20, {})).rejects.toThrow(/^blocked:.*验证/)
    expect(calls).toHaveLength(0)
  })

  it('runner maps recipe-reported prefixes to needsLogin/challenged (never drift), preserving reasons', async () => {
    const login = await new RecipeRunner().run(RECIPE, {}, fakeDriver({
      evalJson: async () => { throw new Error('Error: needs-login: 账号校验未通过（logged=false）') },
    }))
    expect(login.outcome).toBe('needsLogin')
    expect(login.reason).toContain('账号校验未通过')

    const blocked = await new RecipeRunner().run(RECIPE, {}, fakeDriver({
      evalJson: async () => { throw new Error('Error: blocked: 返回 HTTP 429（风控/限流/挑战）') },
    }))
    expect(blocked.outcome).toBe('challenged')
    expect(blocked.reason).toContain('HTTP 429')

    expect(() => sessionOutcomeToItems(login, 'vulbox-projects', 'vulbox', '漏洞盒子')).toThrow(NeedsLoginError)
    expect(() => sessionOutcomeToItems(login, 'vulbox-projects', 'vulbox', '漏洞盒子')).toThrow(/账号校验未通过/)
    let challenge: unknown
    try {
      sessionOutcomeToItems(blocked, 'vulbox-projects', 'vulbox', '漏洞盒子')
    } catch (e) {
      challenge = e
    }
    expect(challenge).toBeInstanceOf(SiteChallengeError)
    expect((challenge as Error).message).toContain('HTTP 429')
    expect((challenge as Error).message).toContain('无需重新登录')
  })
})

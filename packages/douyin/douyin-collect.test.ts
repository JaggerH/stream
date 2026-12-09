// packages/douyin/douyin-collect.test.ts
//
// 收藏/取消收藏是**写用户账号**的动作 recipe。这里验两件事：
//   ① 它作为一份 recipe 能过仓库自己的装载闸（`meta.action:true` + `effects:['write']`）；
//   ② 把 `steps[0].call` 那串页内 JS **原样**抠出来，在 mock 的 `window.webpackChunkdouyin_web`
//      沙盒里跑——解析/去重、dry_run 不写、逐条游标推进、模块未就绪时的 pending、以及每一类
//      显式报错。抄一份实现到测试里只能证明抄的那份对，所以这里跑的就是出货的那一段。
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validateRecipe } from '../../src/replay/recipe-store.ts'
import type { CanonicalBrowserRecipe } from '../../src/replay/recipe.ts'

interface CollectCall {
  awemeId: string
  collectAction: number
}

interface CallResult {
  items: Array<Record<string, unknown>>
  cursor: string
  pending?: boolean
}

const RAW = JSON.parse(readFileSync(new URL('./douyin-collect.recipe.json', import.meta.url), 'utf8')) as unknown
const RECIPE = RAW as CanonicalBrowserRecipe & { meta: { action?: boolean; effects?: string[] } }
const CALL_SRC = (RECIPE.steps[0] as { call: string }).call

// 和 runner 同一个做法：把 recipe 里的函数表达式字符串求值成一个函数。
// (`new Function` 只解析，不执行函数体；`window` 只在调用时才被读到。)
const call = new Function(`return (${CALL_SRC})`)() as (
  cursor: string,
  num: number,
  params: Record<string, unknown>,
) => Promise<CallResult>

const calls: CollectCall[] = []

function setWindow(w: unknown): void {
  ;(globalThis as unknown as { window: unknown }).window = w
}

/** 装一个 mock 的 webpackChunk global：`req.m[id].toString()` 给模块源码，`req(id)` 给导出。 */
function installChunk(modules: Array<{ id: string; src: string; exports: Record<string, unknown> }>): void {
  const byId = new Map(modules.map((m) => [m.id, m.exports]))
  const factories: Record<string, unknown> = {}
  for (const m of modules) {
    const factory = () => m.exports
    ;(factory as unknown as { toString(): string }).toString = () => m.src
    factories[m.id] = factory
  }
  const req = (id: string): unknown => byId.get(id)
  ;(req as unknown as { m: Record<string, unknown> }).m = factories
  setWindow({
    webpackChunkdouyin_web: {
      // webpack 的形状：`chunk.push([ids, modules, requireCallback])` —— 一个数组参数，
      // 不是三个。搞错这个，mock 永远找不到模块，而 recipe 只是安静地返回 pending。
      push: (entry: unknown[]) => (entry[2] as (r: unknown) => void)(req),
    },
  })
}

/** 模块就绪：一个语义特征正确、默认写回 `{statusCode:0}` 的导出函数。 */
function installWorkingModule(fn?: (a: CollectCall) => Promise<unknown>): void {
  const impl =
    fn ??
    (async (a: CollectCall) => {
      calls.push(a)
      return { statusCode: 0, statusMsg: 'ok' }
    })
  const exported = impl as unknown as { toString(): string }
  exported.toString = () =>
    'async function s(e){ return axios.post("/aweme/v1/web/aweme/collect/", { awemeId: e.awemeId, collectAction: e.collectAction }) }'
  installChunk([
    {
      id: 'some-module-id',
      src: 'function(e){ const P = "/aweme/v1/web/aweme/collect/"; return post(P, { collectAction: e.collectAction }) }',
      exports: { s: exported },
    },
  ])
}

beforeEach(() => {
  calls.length = 0
})

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
})

describe('douyin-collect recipe（装载）', () => {
  it('过仓库的 recipe 装载闸，且是 write 动作', () => {
    expect(() => validateRecipe('douyin-collect', structuredClone(RAW))).not.toThrow()
    expect(RECIPE.sourceId).toBe('douyin-collect')
    expect(RECIPE.meta.action).toBe(true)
    expect(RECIPE.meta.effects).toContain('write')
    expect(RECIPE.output.dedupeBy).toBe('guid')
    const step = RECIPE.steps[0] as { kind: string; cursorField?: string; pendingField?: string; maxPages?: number }
    expect(step.kind).toBe('evaluate')
    expect(step.cursorField).toBe('cursor')
    expect(step.pendingField).toBe('pending')
    expect(step.maxPages).toBe(105)
  })
})

describe('douyin-collect 的页内 call', () => {
  it('混合裸 ID、完整链接与重复项：按原顺序去重，dry_run 一条写请求都不发', async () => {
    installWorkingModule()
    const out = await call('', 1, {
      aweme_ids:
        '7123456789012345678, https://www.douyin.com/video/7234567890123456789\n' +
        '7123456789012345678  https://www.douyin.com/share/video/7334567890123456789',
      action: 'uncollect',
      dry_run: true,
    })
    expect(out.cursor).toBe('')
    expect(out.items.map((i) => i.awemeId)).toEqual([
      '7123456789012345678',
      '7234567890123456789',
      '7334567890123456789',
    ])
    expect(out.items.every((i) => i.status === 'dry_run' && i.statusMsg === 'dry_run' && i.statusCode === 0 && i.ok === true)).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('dry_run 同时兼容布尔 true 与字符串 "true"', async () => {
    installWorkingModule()
    const params = { aweme_ids: '7000000000000000010 7000000000000000011' }
    const asBool = await call('', 1, { ...params, dry_run: true })
    const asString = await call('', 1, { ...params, dry_run: 'true' })
    for (const out of [asBool, asString]) {
      expect(out.cursor).toBe('')
      expect(out.items).toHaveLength(2)
      expect(out.items.every((i) => i.status === 'dry_run')).toBe(true)
    }
    expect(calls).toHaveLength(0)
  })

  it('uncollect 按游标逐条推进（collectAction: 0），最后一条 cursor 为 ""', async () => {
    installWorkingModule()
    const params = { aweme_ids: '7000000000000000001 7000000000000000002', action: 'uncollect' }
    const first = await call('', 1, params)
    expect(first.cursor).toBe('1')
    expect(first.items).toHaveLength(1)
    expect(first.items[0]).toMatchObject({
      guid: '7000000000000000001:uncollect',
      awemeId: '7000000000000000001',
      action: 'uncollect',
      status: 'ok',
      statusCode: 0,
      statusMsg: 'ok',
      ok: true,
    })
    const second = await call(first.cursor, 1, params)
    expect(second.cursor).toBe('')
    expect(second.items[0].awemeId).toBe('7000000000000000002')
    expect(calls).toEqual([
      { awemeId: '7000000000000000001', collectAction: 0 },
      { awemeId: '7000000000000000002', collectAction: 0 },
    ])
  })

  it('collect 传 collectAction: 1；不传 action 时默认 uncollect', async () => {
    installWorkingModule()
    const collect = await call('', 1, { aweme_ids: '7000000000000000003', action: 'collect' })
    expect(collect.cursor).toBe('')
    expect(collect.items[0]).toMatchObject({ action: 'collect', status: 'ok' })
    expect(calls).toEqual([{ awemeId: '7000000000000000003', collectAction: 1 }])

    calls.length = 0
    const dflt = await call('', 1, { aweme_ids: '7000000000000000004' })
    expect(dflt.items[0]).toMatchObject({ action: 'uncollect' })
    expect(calls).toEqual([{ awemeId: '7000000000000000004', collectAction: 0 }])
  })

  it('模块未加载：前 4 轮 pending（w2…w5），第 5 轮抛明确错误', async () => {
    installChunk([])
    const params = { aweme_ids: '7000000000000000005' }
    const cursors: string[] = []
    let cursor = ''
    for (let i = 0; i < 4; i++) {
      const out = await call(cursor, 1, params)
      expect(out.pending).toBe(true)
      expect(out.items).toEqual([])
      cursors.push(out.cursor)
      cursor = out.cursor
    }
    expect(cursors).toEqual(['w2', 'w3', 'w4', 'w5'])
    await expect(call(cursor, 1, params)).rejects.toThrow(/5 轮都没找到站点收藏接口模块/)
  })

  it('站点回非 0 statusCode（snake_case 也认）：显式抛错并带上 awemeId / code / statusMsg', async () => {
    installWorkingModule(async (a) => {
      calls.push(a)
      return { status_code: 42, status_msg: '风控拒绝' }
    })
    await expect(call('', 1, { aweme_ids: '7000000000000000006' })).rejects.toThrow(
      /7000000000000000006.*42.*风控拒绝/,
    )
  })

  it('非法 action 抛 input-error（runner 据此判输入错误，不记 drift）', async () => {
    installWorkingModule()
    await expect(call('', 1, { aweme_ids: '7000000000000000007', action: 'like' })).rejects.toThrow(
      /input-error: douyin-collect: action 只能是/,
    )
    expect(calls).toHaveLength(0)
  })

  it('空 aweme_ids（解析不出任何 ID）抛明确错误', async () => {
    installWorkingModule()
    await expect(call('', 1, { aweme_ids: '  ,\n\t， ' })).rejects.toThrow(/aweme_ids 里没有解析出任何作品 ID/)
    expect(calls).toHaveLength(0)
  })
})

// packages/douyin/douyin-collection.test.ts
//
// 验证 douyin-collection.recipe.json 与 douyin-search.recipe.json：
//   ① 通过仓库装载闸（validateRecipe）与 params_schema 校验（target_count / start_cursor）；
//   ② 保持安全红线（minActionIntervalMs: 2500 不调低）；
//   ③ 直接执行出货 recipe 里的 steps[0].call，验证首屏 3 轮 pending 等待（wait:1..wait:3）、
//      第 4 轮显式抛错、start_cursor 历史分片接力、以及 cursor + has_more 返回契约。
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validateRecipe } from '../../src/replay/recipe-store.ts'
import type { CanonicalBrowserRecipe } from '../../src/replay/recipe.ts'
import { validateParams } from '../../src/mcp/validate-params.ts'

interface CollectionCallResult {
  items: Array<Record<string, unknown>>
  cursor: string
  has_more?: boolean
  pending?: boolean
}

const RAW_COLLECTION = JSON.parse(
  readFileSync(new URL('./douyin-collection.recipe.json', import.meta.url), 'utf8'),
) as unknown
const COLLECTION_RECIPE = RAW_COLLECTION as CanonicalBrowserRecipe
const COLLECTION_CALL_SRC = (COLLECTION_RECIPE.steps[0] as { call: string }).call
const collectionCall = new Function(`return (${COLLECTION_CALL_SRC})`)() as (
  cursor: string,
  num: number,
  params: Record<string, unknown>,
) => Promise<CollectionCallResult>

const RAW_SEARCH = JSON.parse(
  readFileSync(new URL('./douyin-search.recipe.json', import.meta.url), 'utf8'),
) as unknown
const SEARCH_RECIPE = RAW_SEARCH as CanonicalBrowserRecipe
const SEARCH_STEP = SEARCH_RECIPE.steps.find((s) => s.kind === 'evaluate') as {
  kind: 'evaluate'
  call: string
  pendingField?: string
  maxPages?: number
}
const searchCall = new Function(`return (${SEARCH_STEP.call})`)() as (
  cursor: string,
  num: number,
  params: Record<string, unknown>,
) => Promise<CollectionCallResult>

const origPerformance = globalThis.performance

function setPerfResources(urls: string[]): void {
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: {
      getEntriesByType: (type: string) =>
        type === 'resource' ? urls.map((name) => ({ name })) : [],
    },
  })
}

function installSignedClient(
  sendImpl: (path: string, query: Record<string, string>, opts: Record<string, unknown>) => Promise<unknown>,
): void {
  const send = sendImpl as unknown as { toString(): string }
  send.toString = () => 'function send(p, q, cfg){ window.axiosInstance=1; return q }'
  const mod = { send }
  const factory = () => mod
  ;(factory as unknown as { toString(): string }).toString = () =>
    'function(){ window.axiosInstance=1; skipCheckCode=1; }'
  const req = (_id: string) => mod
  ;(req as unknown as { m: Record<string, unknown> }).m = { m1: factory }
  ;(globalThis as unknown as { window: unknown }).window = {
    webpackChunkdouyin_web: {
      push: (entry: unknown[]) => (entry[2] as (r: unknown) => void)(req),
    },
  }
}

beforeEach(() => {
  setPerfResources([])
})

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: origPerformance,
  })
})

describe('douyin-collection recipe 契约与装载闸', () => {
  it('通过 validateRecipe，声明 pendingField / hasMoreField / params_schema 且保持 2500ms 安全间隔', () => {
    expect(() => validateRecipe('douyin-collection', structuredClone(RAW_COLLECTION))).not.toThrow()
    expect(COLLECTION_RECIPE.version).toBeGreaterThanOrEqual(2)
    expect(COLLECTION_RECIPE.policy?.minActionIntervalMs).toBe(2500)
    const step = COLLECTION_RECIPE.steps[0] as {
      kind: string
      cursorField?: string
      hasMoreField?: string
      pendingField?: string
      maxPages?: number
    }
    expect(step.kind).toBe('evaluate')
    expect(step.cursorField).toBe('cursor')
    expect(step.hasMoreField).toBe('has_more')
    expect(step.pendingField).toBe('pending')
    expect(step.maxPages).toBeGreaterThanOrEqual(9)

    const schema = COLLECTION_RECIPE.meta?.params_schema ?? {}
    expect(schema).toHaveProperty('target_count')
    expect(schema).toHaveProperty('start_cursor')
    expect(() => validateParams(schema, {})).not.toThrow()
    expect(() => validateParams(schema, { target_count: 200, start_cursor: '1787688605516703' })).not.toThrow()
    expect(() => validateParams(schema, { target_count: 'bad' })).toThrow(/number/)
  })

  it('douyin-search 同步通过 validateRecipe 且具备 pendingField 与 3 轮首屏等待', async () => {
    expect(() => validateRecipe('douyin-search', structuredClone(RAW_SEARCH))).not.toThrow()
    expect(SEARCH_STEP.pendingField).toBe('pending')
    expect(SEARCH_STEP.maxPages).toBeGreaterThanOrEqual(5)

    const r1 = await searchCall('', 10, { keyword: 'test' })
    expect(r1).toEqual({ items: [], cursor: 'wait:1', pending: true })
    const r2 = await searchCall(r1.cursor, 10, { keyword: 'test' })
    expect(r2).toEqual({ items: [], cursor: 'wait:2', pending: true })
    const r3 = await searchCall(r2.cursor, 10, { keyword: 'test' })
    expect(r3).toEqual({ items: [], cursor: 'wait:3', pending: true })
    await expect(searchCall(r3.cursor, 10, { keyword: 'test' })).rejects.toThrow(/after 3 wait rounds/)
  })
})

describe('douyin-collection 页内 call', () => {
  it('首屏未发 listcollection 时递进等待 3 轮（wait:1→wait:2→wait:3，均带 pending:true），第 4 轮显式抛错', async () => {
    const cursors: string[] = []
    let cursor = ''
    for (let i = 0; i < 3; i++) {
      const out = await collectionCall(cursor, 20, {})
      expect(out.pending).toBe(true)
      expect(out.items).toEqual([])
      cursors.push(out.cursor)
      cursor = out.cursor
    }
    expect(cursors).toEqual(['wait:1', 'wait:2', 'wait:3'])
    await expect(collectionCall(cursor, 20, {})).rejects.toThrow(/after 3 wait rounds/)
  })

  it('等待 2 轮后模板就绪：首轮取 params.start_cursor（缺省为 0），删掉一次性签名头并用 POST 翻页', async () => {
    const sent: Array<{ path: string; query: Record<string, string>; opts: Record<string, unknown> }> = []
    installSignedClient(async (path, query, opts) => {
      sent.push({ path, query, opts })
      if (query.cursor === '1787688605516703') {
        return {
          status_code: 0,
          has_more: 1,
          cursor: '1787000000000000',
          aweme_list: [
            { aweme_id: '7301', desc: '老收藏 1', create_time: 1700000001, author: { nickname: '作者A' } },
          ],
        }
      }
      return {
        status_code: 0,
        has_more: 0,
        cursor: '0',
        aweme_list: [
          { aweme_id: '7302', desc: '老收藏 2', create_time: 1700000002, author: { nickname: '作者B' } },
        ],
      }
    })

    // 前两轮还没见到 listcollection → pending
    const w1 = await collectionCall('', 20, { start_cursor: '1787688605516703' })
    const w2 = await collectionCall(w1.cursor, 20, { start_cursor: '1787688605516703' })
    expect(w2).toEqual({ items: [], cursor: 'wait:2', pending: true })

    // 第 3 轮页面发出了 listcollection 模板
    setPerfResources([
      'https://www.douyin.com/aweme/v1/web/aweme/listcollection/?device_platform=webapp&aid=6383&a_bogus=dropme&timestamp=123&x-secsdk-web-signature=drop2',
    ])
    const p1 = await collectionCall(w2.cursor, 20, { start_cursor: '1787688605516703' })
    expect(p1.pending).toBeUndefined()
    expect(p1.has_more).toBe(true)
    expect(p1.cursor).toBe('1787000000000000')
    expect(p1.items).toHaveLength(1)
    expect(p1.items[0]).toMatchObject({ guid: '7301', title: '老收藏 1', author: '作者A' })
    expect(sent[0].opts).toEqual({ method: 'POST' })
    expect(sent[0].query.cursor).toBe('1787688605516703')
    expect(sent[0].query.count).toBe('20')
    expect(sent[0].query.aid).toBe('6383')
    expect(sent[0].query).not.toHaveProperty('a_bogus')
    expect(sent[0].query).not.toHaveProperty('timestamp')
    expect(sent[0].query).not.toHaveProperty('x-secsdk-web-signature')

    // 下一页见底（has_more: 0）→ cursor 为 '' 且 has_more: false
    const p2 = await collectionCall(p1.cursor, 20, { start_cursor: '1787688605516703' })
    expect(p2.has_more).toBe(false)
    expect(p2.cursor).toBe('')
    expect(p2.items[0]).toMatchObject({ guid: '7302' })
    expect(sent[1].query.cursor).toBe('1787000000000000')
  })
})

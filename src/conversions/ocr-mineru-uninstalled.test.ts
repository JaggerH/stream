import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UserStore } from '../store/user-store.ts'
import { Registry } from '../registry/registry.ts'
import type { SourceManifest } from '../manifest/types.ts'
import { BuiltinAdapter } from '../adapters/builtin/adapter.ts'
import { ProviderDirectory } from '../providers/directory.ts'
import { ProviderStatsStore } from '../providers/stats-store.ts'
import { ProviderExecutor, type MemberResult } from '../providers/executor.ts'
import { SYSTEM_IDENTITIES } from '../providers/system/index.ts'
import { SourceHealthStore } from '../source-health-store.ts'
import { MineruClient } from '../docparse/client.ts'
import { makeOcrMineruFn, makeOcrVlmFn } from '../docparse/sources.ts'
import { makeParseOcrDep } from '../content/images/parse-ocr-dep.ts'
import { ocrArticleImages } from '../content/images/ocr-images.ts'
import { ladderTrace, LadderError } from '../providers/ladder-trace.ts'
import { parseLadderLit, mineruMemberNames } from './parse-availability.ts'
import { ConversionStore } from './store.ts'
import { ConversionRunner } from './runner.ts'
import { makeParseConverter } from './converters/parse.ts'
import { makeExtractConverter, type ExtractResult } from './converters/extract.ts'
import type { ProviderMemberRef } from '../store/types.ts'

const settle = () => new Promise((r) => setTimeout(r, 20))

const BUILTIN_OCR_MINERU = '@streamapp/builtin/ocr-mineru'
const BUILTIN_OCR_VLM = '@streamapp/builtin/ocr-vlm'

function mkManifest(id: string, mode: string): SourceManifest {
  return {
    schema_version: 1,
    adapter: 'builtin',
    type: 'post',
    description: id,
    topics: ['ocr'],
    example_queries: [],
    capabilities: ['anchor'],
    auth: { type: 'none' },
    params_schema: {},
    cadence_hint_seconds: 3600,
    discoverable: false,
    fixed_params: { mode },
    output: 'object',
    id,
  }
}

interface HarnessOpts {
  mineruUrl?: string
  parseMembers?: ProviderMemberRef[]
  tokens?: Record<string, string>
  articleMarkdown?: string
}

/**
 * 端到端装配 parse 梯子 + ConversionRunner + SourceHealthStore（落盘真实 source-health.json），
 * 还原无 `@streamapp/mineru` 宿主机上图片 / PDF / 带图网页的真实解析路径。
 */
function buildHarness(dir: string, opts: HarnessOpts = {}) {
  const userStore = new UserStore(join(dir, 'stream.db'))
  const stats = new ProviderStatsStore(join(dir, 'cache.db'))
  const healthPath = join(dir, 'source-health.json')
  const health = new SourceHealthStore(healthPath)
  const convStore = new ConversionStore(join(dir, 'conv.db'))
  const tokens = opts.tokens ?? {}
  const tokenOf = (name: string) => tokens[name] ?? null

  const registry = new Registry([
    mkManifest(BUILTIN_OCR_MINERU, 'ocr-mineru'),
    mkManifest(BUILTIN_OCR_VLM, 'ocr-vlm'),
  ])
  const builtin = new BuiltinAdapter()
  const mineruClient = new MineruClient(opts.mineruUrl)
  const mineruParseSpy = vi.spyOn(mineruClient, 'parse')
  const mineruFnCalls = vi.fn()
  const rawMineruFn = makeOcrMineruFn(mineruClient)
  builtin.register('ocr-mineru', async (input, params) => {
    mineruFnCalls()
    return rawMineruFn(input, params)
  })
  builtin.register('ocr-vlm', makeOcrVlmFn({ token: tokenOf }))

  userStore.putProvider({
    id: 'parse',
    label: '文档解析 / OCR',
    description: '图片或 PDF → Markdown 文本',
    category: 'transform',
    serves: ['parse'],
    strategy: 'sequential',
    members: opts.parseMembers ?? [{ source: BUILTIN_OCR_MINERU }],
    contract: null,
    options: {},
    system: true,
  })

  const directory = new ProviderDirectory(userStore, SYSTEM_IDENTITIES)
  const executor = new ProviderExecutor({
    directory,
    registry,
    stats,
    health: { record: (id, o) => health.record(id, o), get: (id) => health.get(id) },
    fetchSource: async (sourceId, input, params): Promise<MemberResult> => {
      const m = registry.get(sourceId)
      const raw = await builtin.fetch({ ...(m?.fixed_params ?? {}), ...(params ?? {}), input }, m!)
      if (m?.output === 'object') return Array.isArray(raw) ? ((raw[0] as Record<string, unknown>) ?? null) : (raw as MemberResult)
      return raw
    },
  })

  const mineruInstalled = () => mineruClient.configured()
  const membersOfParse = () => (userStore.getProvider('parse')?.members ?? []) as ReadonlyArray<Record<string, unknown>>
  const parseLadderAvailable = () =>
    parseLadderLit(membersOfParse(), { mineruInstalled: mineruInstalled(), token: tokenOf })
  const parseExcludedMembers = () => (mineruInstalled() ? [] : mineruMemberNames(membersOfParse()))

  const imageFetchSpy = vi.fn(async () => ({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: 'image/png' }))
  const makeOcrDeps = (signal?: AbortSignal) => ({
    fetchBytes: imageFetchSpy,
    ocr: makeParseOcrDep(executor, signal, {
      available: parseLadderAvailable,
      excludeMembers: parseExcludedMembers,
    }),
  })

  const ocrBranch = makeParseConverter({
    available: parseLadderAvailable,
    resolveImages: (media) => (media ?? []).filter((m) => m.kind === 'image' && m.url).map((m) => m.url!),
    ocrImages: makeOcrDeps,
    resolveSource: async (media) => {
      const m = media?.[0]
      if (!m) return null
      if (m.kind === 'link' && /\.pdf$/i.test(m.url)) {
        return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), mime: 'application/pdf' }
      }
      return { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: 'image/png' }
    },
    parse: async (bytes, mime) => {
      const excludeMembers = parseExcludedMembers()
      const res = await executor.invoke('parse', { bytes, mime }, excludeMembers.length ? { excludeMembers } : undefined)
      const ladder = ladderTrace(res ?? null)
      const won = (res && 'value' in res ? res.value : null) as { markdown?: string } | null
      if (!won?.markdown) {
        const why = (res?.misses ?? []).map((m) => `${m.member}: ${m.reason}`).join('；')
        throw new LadderError(`parse: 没有成员产出结果${why ? `（${why}）` : '（梯子上一个成员都没有）'}`, ladder)
      }
      return { markdown: won.markdown, ladder }
    },
  })

  const emittedEvents: Array<{ type: string; body?: string }> = []
  const extract = makeExtractConverter({
    stt: { stages: [], available: () => false, run: async () => ({ ok: false, error: { code: 'branch_unavailable', message: '未配置转写' } }) },
    ocr: ocrBranch,
    article: {
      available: () => true,
      fetch: async () => ({ text: opts.articleMarkdown ?? '正文\n![图1](https://cdn.example/1.png)\n![图2](https://cdn.example/2.png)' }),
      ocrImages: async (md, signal) => (await ocrArticleImages(md, makeOcrDeps(signal))).markdown,
    },
  })

  const runner = new ConversionRunner({
    store: convStore,
    converters: [extract],
    derivations: [],
    costarts: [],
    onSettled: (rec) => {
      if (rec.kind !== 'extract') return
      if ((rec.result as { branch?: string } | undefined)?.branch === 'inline') return
      if (rec.status === 'error' && rec.error?.code === 'branch_unavailable') return
      emittedEvents.push({
        type: rec.status === 'done' ? 'transcribe.done' : 'transcribe.error',
        body: rec.error?.message,
      })
    },
  })

  const readHealthFile = (): Record<string, { state: string; consecutiveError: number }> =>
    existsSync(healthPath) ? JSON.parse(readFileSync(healthPath, 'utf8')) : {}

  return {
    runner,
    executor,
    health,
    healthPath,
    readHealthFile,
    mineruParseSpy,
    mineruFnCalls,
    imageFetchSpy,
    emittedEvents,
    close: () => {
      convStore.close()
      stats.close()
      userStore.close()
    },
  }
}

describe('无 @streamapp/mineru 环境下的 OCR 止血与健康账防护', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocr-mineru-uninstalled-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('未装 MinerU 且无 VLM：多次触发图片/PDF 解析直接返回 branch_unavailable，不重试 ocr-mineru，source-health 失败数为 0 且不刷 transcribe.error', async () => {
    const h = buildHarness(dir)
    try {
      const items = [
        { id: 'img-1', content: { archetype: 'gallery', media: [{ kind: 'image', url: 'https://cdn.example/a.png' }] } },
        { id: 'img-2', content: { archetype: 'gallery', media: [{ kind: 'image', url: 'https://cdn.example/b.png' }] } },
        { id: 'pdf-1', content: { archetype: 'gallery', media: [{ kind: 'link', url: 'https://cdn.example/report.pdf' }] } },
      ]

      for (const item of items) {
        const { record } = h.runner.start('extract', item.id, {
          options: { content: item.content, media: item.content.media },
        })
        await settle()
        const settled = h.runner.get(record.id)!
        expect(settled.status).toBe('error')
        expect(settled.error?.code).toBe('branch_unavailable')
      }

      // 一次都没碰 ocr-mineru，也没发任何 HTTP/图片下载
      expect(h.mineruFnCalls).not.toHaveBeenCalled()
      expect(h.mineruParseSpy).not.toHaveBeenCalled()
      expect(h.imageFetchSpy).not.toHaveBeenCalled()
      // 不刷 transcribe.error
      expect(h.emittedEvents.filter((e) => e.type === 'transcribe.error')).toEqual([])
      // source-health.json 中 ocr-mineru 失败计数为 0，绝不会变 dead
      expect(h.health.get(BUILTIN_OCR_MINERU)?.consecutiveError ?? 0).toBe(0)
      expect(h.health.stateOf(BUILTIN_OCR_MINERU)).toBe('healthy')
      expect(h.readHealthFile()[BUILTIN_OCR_MINERU]?.consecutiveError ?? 0).toBe(0)
    } finally {
      h.close()
    }
  })

  it('未装 MinerU 且无 VLM：抓取带多张配图的网页文章时跳过 article:ocr，不触发 ocr-mineru 风暴，source-health 失败数为 0', async () => {
    const h = buildHarness(dir)
    try {
      for (let i = 0; i < 5; i++) {
        const { record } = h.runner.start('extract', `article-${i}`, {
          options: {
            content: { archetype: 'link', media: [{ kind: 'link', url: `https://blog.example/${i}` }] },
            url: `https://blog.example/${i}`,
          },
        })
        await settle()
        const settled = h.runner.get(record.id)!
        expect(settled.status).toBe('done')
        expect((settled.result as ExtractResult).text).toContain('正文')
        expect((settled.result as ExtractResult).text).not.toContain('MinerU 未安装')
        expect(settled.timing!.stages.map((s) => s.name)).toEqual(['article:fetch'])
      }

      expect(h.imageFetchSpy).not.toHaveBeenCalled()
      expect(h.mineruFnCalls).not.toHaveBeenCalled()
      expect(h.mineruParseSpy).not.toHaveBeenCalled()
      expect(h.health.get(BUILTIN_OCR_MINERU)?.consecutiveError ?? 0).toBe(0)
      expect(h.health.stateOf(BUILTIN_OCR_MINERU)).toBe('healthy')
      expect(h.readHealthFile()[BUILTIN_OCR_MINERU]?.consecutiveError ?? 0).toBe(0)
    } finally {
      h.close()
    }
  })

  it('直接调用 providerExecutor.invoke("parse") 多次：未装 MinerU 干净 decline，不调 MineruClient.parse，source-health 失败计数始终为 0', async () => {
    const h = buildHarness(dir)
    try {
      for (let i = 0; i < 6; i++) {
        const res = await h.executor.invoke('parse', { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' })
        expect(res).toMatchObject({ strategy: 'sequential', value: null, via: null })
      }
      expect(h.mineruParseSpy).not.toHaveBeenCalled()
      expect(h.health.get(BUILTIN_OCR_MINERU)?.consecutiveError ?? 0).toBe(0)
      expect(h.health.stateOf(BUILTIN_OCR_MINERU)).toBe('healthy')
      expect(h.readHealthFile()[BUILTIN_OCR_MINERU]?.consecutiveError ?? 0).toBe(0)
    } finally {
      h.close()
    }
  })

  it('未装 MinerU 但配置了其他 OCR provider（如 siliconflow / gemini）→ 正常路由成功且不污染 ocr-mineru 健康账', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '# 硅基流动识别结果' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const h = buildHarness(dir, {
      parseMembers: [
        {
          source: BUILTIN_OCR_VLM,
          name: 'siliconflow',
          params: {
            baseUrl: 'https://api.siliconflow.cn/v1',
            model: 'Qwen/Qwen2.5-VL-72B-Instruct',
            tokenName: 'ocr:siliconflow',
          },
        },
        { source: BUILTIN_OCR_MINERU },
      ],
      tokens: { 'ocr:siliconflow': 'sk-sf-test' },
    })

    try {
      const { record } = h.runner.start('extract', 'img-sf', {
        options: {
          content: { archetype: 'gallery', media: [{ kind: 'image', url: 'https://cdn.example/shot.png' }] },
          media: [{ kind: 'image', url: 'https://cdn.example/shot.png' }],
        },
      })
      await settle()
      const settled = h.runner.get(record.id)!
      expect(settled.status).toBe('done')
      expect((settled.result as ExtractResult).text).toBe('# 硅基流动识别结果')
      expect(settled.ladder?.via).toBe('siliconflow')
      expect(h.mineruFnCalls).not.toHaveBeenCalled()
      expect(h.health.get(BUILTIN_OCR_MINERU)?.consecutiveError ?? 0).toBe(0)

      // 即使 VLM 偶发失败，也跳过未安装的 ocr-mineru，不把它记成 dead
      fetchMock.mockImplementationOnce(async () => new Response('rate limit', { status: 429 }))
      const { record: failRec } = h.runner.start('extract', 'img-sf-429', {
        options: {
          content: { archetype: 'gallery', media: [{ kind: 'image', url: 'https://cdn.example/shot2.png' }] },
          media: [{ kind: 'image', url: 'https://cdn.example/shot2.png' }],
        },
      })
      await settle()
      expect(h.runner.get(failRec.id)!.status).toBe('error')
      expect(h.mineruFnCalls).not.toHaveBeenCalled()
      expect(h.health.get(BUILTIN_OCR_MINERU)?.consecutiveError ?? 0).toBe(0)
      expect(h.health.stateOf(BUILTIN_OCR_MINERU)).toBe('healthy')
    } finally {
      h.close()
    }
  })

  it('已配置 MinerU（mineruUrl 可用）→ 仍正常路由到 ocr-mineru 成功（不破坏已安装环境）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ markdown: '# MinerU PDF 解析正文' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    )

    const h = buildHarness(dir, { mineruUrl: 'http://127.0.0.1:45848' })
    try {
      const { record } = h.runner.start('extract', 'pdf-ok', {
        options: {
          content: { archetype: 'gallery', media: [{ kind: 'link', url: 'https://cdn.example/doc.pdf' }] },
          media: [{ kind: 'link', url: 'https://cdn.example/doc.pdf' }],
        },
      })
      await settle()
      const settled = h.runner.get(record.id)!
      expect(settled.status).toBe('done')
      expect((settled.result as ExtractResult).text).toBe('# MinerU PDF 解析正文')
      expect(settled.ladder?.via).toBe(BUILTIN_OCR_MINERU)
      expect(h.mineruParseSpy).toHaveBeenCalledTimes(1)
      expect(h.health.get(BUILTIN_OCR_MINERU)?.consecutiveError).toBe(0)
      expect(h.health.stateOf(BUILTIN_OCR_MINERU)).toBe('healthy')
    } finally {
      h.close()
    }
  })
})

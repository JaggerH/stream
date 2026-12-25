import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { resolveMineruUrl, mineruMode, MineruClient } from './client.ts'
import { isUnavailable } from '../../shared/package-sdk/errors.ts'
import { PluginTargets, resolvePluginTarget } from '../plugins/plugin-target.ts'
import { StandbyHooks } from '../plugins/standby/hook.ts'
import type { PluginDescriptor } from '../plugins/types.ts'

const ENV = { ...process.env }
afterEach(() => {
  process.env = { ...ENV }
  vi.restoreAllMocks()
})

describe('resolveMineruUrl', () => {
  // 未接线 = mode:none 的默认态：不传 targets 就是它。
  beforeEach(() => {
    delete process.env.MINERU_URL
    delete process.env.STREAM_PLUGIN_GATEWAY
  })

  it('prefers an explicit url, stripping a trailing slash', () => {
    expect(resolveMineruUrl('https://relay.example.com/')).toBe('https://relay.example.com')
  })

  it('server-side base 未接线（mode:none，桌面无门）→ 空串，不再默认 gateway loopback', () => {
    expect(resolveMineruUrl()).toBe('')
  })

  it('接了实例 targets（compose 形态）→ 容器 DNS target，无需调用方自己穿 descriptors', () => {
    const descriptors: PluginDescriptor[] = [
      { id: 'mineru', backend: { image: 'x', port: 80 } } as PluginDescriptor,
    ]
    const targets = new PluginTargets(new StandbyHooks())
    targets.bind((service) => resolvePluginTarget(service, { descriptors, mode: 'compose' }), null)
    expect(resolveMineruUrl(undefined, targets)).toBe('http://mineru:80')
  })
})

describe('mineruMode', () => {
  it('classifies the loopback gateway as local', () => {
    expect(mineruMode('http://127.0.0.1:8900/_p/mineru')).toBe('local')
    expect(mineruMode('http://localhost:8900/_p/mineru')).toBe('local')
  })
  it('classifies a remote host as cloud', () => {
    expect(mineruMode('https://relay.example.com')).toBe('cloud')
  })
})

describe('MineruClient.parse', () => {
  it('POSTs multipart with a pdf type hint and parses {markdown, json}', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ markdown: '# T\n\n净利润 42', json: { blocks: 1 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    const c = new MineruClient('https://relay.example.com')
    expect(c.mode()).toBe('cloud')
    const res = await c.parse(new Uint8Array([1, 2, 3]), 'application/pdf', 'report.pdf')
    expect(res.markdown).toContain('净利润 42')
    expect(res.json).toEqual({ blocks: 1 })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://relay.example.com/parse')
    const body = init!.body as FormData
    expect(body.get('type')).toBe('pdf')
    expect(body.get('file')).toBeInstanceOf(Blob)
  })

  it('hints image for non-pdf input', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ markdown: 'ocr' }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const c = new MineruClient('http://127.0.0.1:8900/_p/mineru')
    await c.parse(new Uint8Array([1]), 'image/png', 'shot.png')
    expect((fetchMock.mock.calls[0][1]!.body as FormData).get('type')).toBe('image')
  })

  it('MinerU 缺席（base 为空）→ 报「未安装 + 装法」且自述 unavailable，一个 fetch 都不发', async () => {
    delete process.env.MINERU_URL
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const c = new MineruClient()
    expect(c.configured()).toBe(false)
    let caught: unknown
    try {
      await c.parse(new Uint8Array([1]), 'application/pdf', 'x.pdf')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('stream add @streamapp/mineru')
    expect(isUnavailable(caught)).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('configured()：显式 URL / compose DNS / standby 接管均返回 true，且 standby 接管时不触发取址', () => {
    expect(new MineruClient('https://relay.example.com').configured()).toBe(true)

    const descriptors: PluginDescriptor[] = [
      { id: 'mineru', backend: { image: 'x', port: 80 } } as PluginDescriptor,
    ]
    const composeTargets = new PluginTargets(new StandbyHooks())
    composeTargets.bind((service) => resolvePluginTarget(service, { descriptors, mode: 'compose' }), null)
    expect(new MineruClient(undefined, composeTargets).configured()).toBe(true)

    const standby = new StandbyHooks()
    standby.bind({
      withAwake: (_s: string, fn: () => Promise<unknown>) => fn(),
      origin: () => null,
      managed: (s: string) => s === 'mineru',
    } as unknown as Parameters<StandbyHooks['bind']>[0])
    const hostTargets = new PluginTargets(standby)
    const resolver = vi.fn(() => null)
    hostTargets.bind(resolver, null)
    expect(new MineruClient(undefined, hostTargets).configured()).toBe(true)
    expect(resolver).not.toHaveBeenCalled()
  })

  it('throws on a non-ok response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })))
    const c = new MineruClient('https://relay.example.com')
    await expect(c.parse(new Uint8Array([1]), 'application/pdf', 'x.pdf')).rejects.toThrow('HTTP 500')
  })
})

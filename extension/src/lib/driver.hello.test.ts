import { describe, it, expect, vi, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { VERIFY_PREFIX } from './backend-identity.ts'

const EXT_TOKEN = 't0k'

function makeChrome(version?: string) {
  return {
    storage: {
      local: { get: vi.fn(async () => ({ config: { baseUrl: 'http://127.0.0.1:8900' } })), set: vi.fn(async () => {}) },
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
    },
    tabs: { query: vi.fn(async () => []), onUpdated: { addListener: vi.fn() } },
    tabGroups: { onUpdated: { addListener: vi.fn() } },
    debugger: { onEvent: { addListener: vi.fn() }, detach: vi.fn(async () => {}) },
    windows: { create: vi.fn(), getAll: vi.fn(async () => [{ id: 1 }]) },
    runtime: {
      lastError: undefined,
      ...(version ? { getManifest: () => ({ version }) } : {}),
      sendNativeMessage: vi.fn((_h: string, _m: unknown, cb: (r: unknown) => void) => cb({ ok: true, token: EXT_TOKEN })),
    },
  }
}

function honestBackendFetch() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/api/ext/verify')) {
      const { nonce } = JSON.parse(String(init?.body)) as { nonce: string }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          proof: createHmac('sha256', EXT_TOKEN).update(`${VERIFY_PREFIX}${nonce}`).digest('hex'),
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ tabIds: [] }) }
  })
}

const flush = async () => {
  for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 0))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('driver WS hello 握手元数据', () => {
  it('建连时在 query 和 open 后的 hello 帧里带上 extVersion 与 extBuildCommit', async () => {
    const urls: string[] = []
    const sent: Array<Record<string, unknown>> = []
    let onOpen: (() => void) | undefined
    class FakeSocket {
      constructor(url: string) {
        urls.push(url)
      }
      addEventListener(type: string, fn: () => void) {
        if (type === 'open') onOpen = fn
      }
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket)
    vi.stubGlobal('chrome', makeChrome('0.2.0'))
    vi.stubGlobal('fetch', honestBackendFetch())
    vi.stubGlobal('__STREAM_EXT_BUILD_COMMIT__', '489538d')
    vi.resetModules()

    const mod = await import('./driver.ts')
    await mod.startExtCdp()
    await flush()

    expect(urls).toHaveLength(1)
    const parsed = new URL(urls[0]!)
    expect(parsed.searchParams.get('extVersion')).toBe('0.2.0')
    expect(parsed.searchParams.get('extBuildCommit')).toBe('489538d')

    onOpen?.()
    expect(sent[0]).toEqual({ type: 'hello', extVersion: '0.2.0', extBuildCommit: '489538d' })
  })

  it('缺少 getManifest / __STREAM_EXT_BUILD_COMMIT__ 时不抛错，仍正常发 hello', async () => {
    const urls: string[] = []
    const sent: Array<Record<string, unknown>> = []
    let onOpen: (() => void) | undefined
    class FakeSocket {
      constructor(url: string) {
        urls.push(url)
      }
      addEventListener(type: string, fn: () => void) {
        if (type === 'open') onOpen = fn
      }
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket)
    vi.stubGlobal('chrome', makeChrome())
    vi.stubGlobal('fetch', honestBackendFetch())
    vi.resetModules()

    const mod = await import('./driver.ts')
    await mod.startExtCdp()
    await flush()

    expect(urls).toHaveLength(1)
    const parsed = new URL(urls[0]!)
    expect(parsed.searchParams.get('extVersion')).toBeNull()
    expect(parsed.searchParams.get('extBuildCommit')).toBeNull()

    onOpen?.()
    expect(sent[0]).toEqual({ type: 'hello' })
  })
})

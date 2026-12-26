import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ownedFetch = vi.hoisted(() => vi.fn())
vi.mock('../http/owned-outbound.ts', () => ({ ownedFetch }))

import {
  buildSafeFetchHeaders,
  isPrivateHost,
  publicHttpUrl,
  safeFetchResponse,
  safeFetchResponseDetailed,
} from './safe-fetch.ts'

describe('safe-fetch SSRF 守卫（语义不变）', () => {
  it('私网 host 一律拒绝', () => {
    expect(isPrivateHost('localhost')).toBe(true)
    expect(isPrivateHost('127.0.0.1')).toBe(true)
    expect(isPrivateHost('10.0.0.1')).toBe(true)
    expect(isPrivateHost('192.168.1.1')).toBe(true)
    expect(isPrivateHost('172.16.0.1')).toBe(true)
    expect(isPrivateHost('169.254.1.1')).toBe(true)
    expect(isPrivateHost('::1')).toBe(true)
    expect(isPrivateHost('8.8.8.8')).toBe(false)
  })

  it('publicHttpUrl 拒非 http(s) 与私网', () => {
    expect(publicHttpUrl('ftp://x/')).toBeNull()
    expect(publicHttpUrl('http://127.0.0.1/')).toBeNull()
    expect(publicHttpUrl('not a url')).toBeNull()
    expect(publicHttpUrl('http://8.8.8.8/')).not.toBeNull()
    expect(publicHttpUrl('https://example.com/')).not.toBeNull()
  })
})

describe('safe-fetch 迁移守卫', () => {
  it('源码经 ownedFetch 出站，不再直接调用全局 fetch', () => {
    const src = readFileSync(fileURLToPath(new URL('./safe-fetch.ts', import.meta.url)), 'utf8')
    expect(src).toContain('ownedFetch(')
    // 裸 `fetch(` 小写单词边界不会误伤 `ownedFetch(`（大写 F，\b 不落在 d|F 之间）
    expect(src).not.toMatch(/\bfetch\(/)
  })
})

// 调用方的取消信号（转换任务被用户撤销）要能一路传到出站请求上。**但传了它不能把内部超时
// 顶掉**：`signal` 与 `AbortSignal.timeout` 是同一个位置上的两件事，直接赋值等于静默关掉超时，
// 于是一个不返回的服务端能把请求永远挂住——而症状只是"这次特别慢"，没人会想到是超时没了。
describe('safeFetchResponse 的取消信号', () => {
  it('外部 signal abort 能传导到出站请求', async () => {
    let seen: AbortSignal | undefined
    ownedFetch.mockImplementation(async (_u: string, init: RequestInit) => {
      seen = init.signal as AbortSignal
      return new Response('', { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const ctrl = new AbortController()
    await safeFetchResponse('https://e.com/a.png', { signal: ctrl.signal })
    expect(seen!.aborted).toBe(false)
    ctrl.abort()
    expect(seen!.aborted).toBe(true)
  })

  it('传了 signal，内部超时照样生效（外部永不 abort 也不会挂死）', async () => {
    ownedFetch.mockImplementation(
      (_u: string, init: RequestInit) =>
        new Promise((_res, rej) => (init.signal as AbortSignal).addEventListener('abort', () => rej(new Error('aborted')))),
    )
    const ctrl = new AbortController() // 永不 abort
    await expect(safeFetchResponse('https://e.com/a.png', { signal: ctrl.signal, timeoutMs: 20 })).resolves.toBeNull()
  })
})

describe('safeFetchResponse 自定义 userAgent 与安全 headers', () => {
  it('未传 userAgent / headers 时保持默认 User-Agent 与 Accept', async () => {
    let seenHeaders: Record<string, string> | undefined
    ownedFetch.mockImplementation(async (_u: string, init: RequestInit) => {
      seenHeaders = init.headers as Record<string, string>
      return new Response('ok', { status: 200 })
    })
    await safeFetchResponse('https://example.com/feed.xml')
    expect(seenHeaders?.['User-Agent']).toMatch(/^Mozilla\/5\.0/)
    expect(seenHeaders?.Accept).toBe('*/*')
  })

  it('透传自定义 userAgent 与安全 headers，并过滤 host / content-length / 含换行符 header', async () => {
    let seenHeaders: Record<string, string> | undefined
    ownedFetch.mockImplementation(async (_u: string, init: RequestInit) => {
      seenHeaders = init.headers as Record<string, string>
      return new Response('ok', { status: 200 })
    })
    await safeFetchResponse('https://data.sec.gov/rss/10-k.xml', {
      userAgent: 'ExampleIntel/1.0 (ops@example.com)',
      headers: {
        Host: 'spoofed.example.com',
        'content-length': '999',
        'X-Bad-Value': 'ok\r\nX-Injected: yes',
        'X-Bad\nName': 'nope',
        Accept: 'application/atom+xml',
        'X-Custom-Trace': 'trace-123',
      },
    })
    expect(seenHeaders).toEqual({
      'User-Agent': 'ExampleIntel/1.0 (ops@example.com)',
      Accept: 'application/atom+xml',
      'X-Custom-Trace': 'trace-123',
    })
  })

  it('含换行符的 userAgent 会被忽略并回退到默认 UA', () => {
    const headers = buildSafeFetchHeaders('*/*', {
      userAgent: 'BadAgent/1.0\r\nX-Evil: 1',
    })
    expect(headers['User-Agent']).toMatch(/^Mozilla\/5\.0/)
    expect(headers['X-Evil']).toBeUndefined()
  })
})

describe('safeFetchResponseDetailed 失败分类', () => {
  it('区分 503/429/404 HTTP 状态、Content-Length 超限、超时、调用方中止与私网拒绝', async () => {
    expect(await safeFetchResponseDetailed('http://127.0.0.1/feed.xml')).toEqual({
      ok: false,
      reason: 'invalid_url',
    })

    ownedFetch.mockResolvedValueOnce(new Response('busy', { status: 503 }))
    expect(await safeFetchResponseDetailed('https://example.com/feed.xml')).toEqual({
      ok: false,
      reason: 'http_error',
      status: 503,
    })

    ownedFetch.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    expect(await safeFetchResponseDetailed('https://example.com/feed.xml')).toEqual({
      ok: false,
      reason: 'http_error',
      status: 429,
    })

    ownedFetch.mockResolvedValueOnce(
      new Response('big', { status: 200, headers: { 'content-length': '99999999' } }),
    )
    expect(await safeFetchResponseDetailed('https://example.com/feed.xml', { maxBytes: 1000 })).toEqual({
      ok: false,
      reason: 'too_large',
    })

    const etimedout = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
    ownedFetch.mockRejectedValueOnce(etimedout)
    const timed = await safeFetchResponseDetailed('https://example.com/feed.xml')
    expect(timed.ok).toBe(false)
    if (!timed.ok) {
      expect(timed.reason).toBe('timeout')
      expect(timed.code).toBe('ETIMEDOUT')
    }

    const callerCtrl = new AbortController()
    callerCtrl.abort(new Error('caller cancelled'))
    const aborted = await safeFetchResponseDetailed('https://example.com/feed.xml', {
      signal: callerCtrl.signal,
    })
    expect(aborted.ok).toBe(false)
    if (!aborted.ok) expect(aborted.reason).toBe('aborted')
  })
})

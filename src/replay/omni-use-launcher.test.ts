import { readFileSync } from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  makeAnyUseLauncher,
  makeAnyUsePageDriver,
  AnyUseRelayError,
  AnyUseUnavailableError,
  resolveAnyUseLauncherOptions,
  makeOmniUseLauncher,
  makeOmniUsePageDriver,
  OmniUseRelayError,
  OmniUseUnavailableError,
  resolveOmniUseLauncherOptions,
  type OmniUseRawPage,
} from './omni-use-launcher.ts'
import { ChallengedError, WalledError } from './actions.ts'
import { isEnvironmentUnavailable } from '../failure.ts'
import { RecipeRunner } from './recipe-runner.ts'
import type { CanonicalBrowserRecipe } from './recipe.ts'
import type { ResolvedFetch } from './interpret.ts'

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function makeFakeRelay(opts: {
  handler?: (call: RecordedCall) => unknown | Promise<unknown>
  evalValue?: (expression: string, call: RecordedCall) => unknown | Promise<unknown>
} = {}) {
  const calls: RecordedCall[] = []
  let nextTab = 1
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]),
    )
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
    const call: RecordedCall = { url, method: String(init?.method ?? 'GET'), headers, body }
    calls.push(call)

    if (opts.handler) {
      const handled = await opts.handler(call)
      if (handled !== undefined) return handled instanceof Response ? handled : jsonResponse(handled)
    }

    const path = new URL(url).pathname
    if (path === '/v1/act') {
      const kind = String(body.kind ?? '')
      if (kind === 'tab-open') {
        const browser = String(body.target ?? 'browser:chrome').split(':')[1] || 'chrome'
        const tabId = String(nextTab++)
        return jsonResponse({
          ok: true,
          data: {
            kind: 'tab-open',
            sideEffectDelivered: 'yes',
            data: { tabId, target: `browser:${browser}:${tabId}`, url: body.url ?? 'about:blank' },
          },
        })
      }
      if (kind === 'tab-close') {
        return jsonResponse({ ok: true, data: { kind: 'tab-close', sideEffectDelivered: 'yes', data: { closed: true } } })
      }
      if (kind === 'eval') {
        const value = opts.evalValue ? await opts.evalValue(String(body.expression ?? ''), call) : null
        return jsonResponse({ ok: true, data: { kind: 'eval', sideEffectDelivered: 'no', data: { value } } })
      }
      return jsonResponse({ ok: true, data: { kind, sideEffectDelivered: 'yes', data: {} } })
    }
    if (path === '/v1/screenshot') {
      return jsonResponse({
        ok: true,
        data: { data: 'QUJD', mimeType: 'image/jpeg', format: 'jpeg', width: 1, height: 1 },
      })
    }
    if (path === '/v1/targets') return jsonResponse({ ok: true, data: { targets: [] } })
    return jsonResponse({ ok: false, error: { code: 'not_found', message: `unknown route ${path}` } }, 404)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

async function launchWith(relayOpts: Parameters<typeof makeFakeRelay>[0] = {}, launcherOverrides: Record<string, unknown> = {}) {
  const relay = makeFakeRelay(relayOpts)
  const launcher = makeOmniUseLauncher({
    relayUrl: 'http://relay.test/',
    timeoutMs: 1_000,
    fetchImpl: relay.fetchImpl,
    ...launcherOverrides,
  })
  const launched = await launcher.launch('https://entry.test', 'load')
  const rawPage = launched.rawPage as OmniUseRawPage
  return { relay, launcher, launched, rawPage }
}

const fetchArg: ResolvedFetch = {
  url: 'https://api.test/x',
  method: 'POST',
  headers: { 'x-test': '1' },
  body: '{"a":1}',
} as ResolvedFetch

const evaluateFn = async (r: ResolvedFetch) => {
  const resp = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body, credentials: 'include' })
  return { status: resp.status, text: await resp.text() }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('makeOmniUseLauncher — tab lifecycle & transport', () => {
  it('opens via POST /v1/act { target: browser:<browser>, kind: tab-open, url } and closes the captured tab', async () => {
    const relay = makeFakeRelay()
    const launcher = makeOmniUseLauncher({ relayUrl: 'http://relay.test/', fetchImpl: relay.fetchImpl })
    const { rawPage, close } = await launcher.launch('https://entry.test', 'domcontentloaded')

    expect(relay.calls[0]).toMatchObject({
      url: 'http://relay.test/v1/act',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { target: 'browser:chrome', kind: 'tab-open', url: 'https://entry.test' },
    })
    expect(relay.calls[0]!.headers.authorization).toBeUndefined()
    const raw = rawPage as OmniUseRawPage
    expect(raw.rawTabId).toBe('1')
    expect(raw.target).toBe('browser:chrome:1')

    await close()
    await close() // idempotent
    const closes = relay.calls.filter((c) => c.body.kind === 'tab-close')
    expect(closes).toHaveLength(1)
    expect(closes[0]!.body).toEqual({ target: 'browser:chrome:1', kind: 'tab-close' })
  })

  it('uses the configured browser and bearer token, and normalizes a trailing slash', async () => {
    const relay = makeFakeRelay()
    const launcher = makeOmniUseLauncher({
      relayUrl: 'http://relay.test///',
      relayToken: 's3cret',
      browser: 'edge',
      fetchImpl: relay.fetchImpl,
    })
    const { rawPage } = await launcher.launch('https://edge.test')
    expect(relay.calls[0]!.url).toBe('http://relay.test/v1/act')
    expect(relay.calls[0]!.headers.authorization).toBe('Bearer s3cret')
    expect(relay.calls[0]!.body).toMatchObject({ target: 'browser:edge', kind: 'tab-open', url: 'https://edge.test' })
    expect((rawPage as OmniUseRawPage).target).toBe('browser:edge:1')
  })

  it('listTabs reads /v1/targets and adopt rides a tab without opening or closing anything', async () => {
    const relay = makeFakeRelay({
      handler: (call) => {
        if (new URL(call.url).pathname === '/v1/targets') {
          return {
            ok: true,
            data: {
              targets: [
                { target: 'browser:chrome:3', surface: 'browser', url: 'https://x.test/a', title: 'A', active: true },
                { target: 'browser:chrome:not-numeric', surface: 'browser', url: 'https://x.test/b' },
                { target: 'browser:edge:4', surface: 'browser', url: 'https://x.test/c' },
              ],
            },
          }
        }
        if (call.body.kind === 'eval') {
          return { ok: true, data: { kind: 'eval', data: { value: 'https://x.test/adopted' } } }
        }
        return undefined
      },
    })
    const launcher = makeOmniUseLauncher({ relayUrl: 'http://relay.test', fetchImpl: relay.fetchImpl })
    expect(await launcher.listTabs!()).toEqual([
      { tabId: 3, url: 'https://x.test/a', title: 'A', active: true },
    ])
    const { rawPage, close } = await launcher.adopt!(9)
    expect((rawPage as OmniUseRawPage).target).toBe('browser:chrome:9')
    expect(await (rawPage as OmniUseRawPage).evalExpr('location.href')).toBe('https://x.test/adopted')
    await close()
    expect(relay.calls.filter((c) => c.body.kind === 'tab-open')).toHaveLength(0)
    expect(relay.calls.filter((c) => c.body.kind === 'tab-close')).toHaveLength(0)
  })
})

describe('makeOmniUseLauncher — ReplayPage & PageDriver', () => {
  it('evalJson runs /v1/act eval and returns data.data.value', async () => {
    const { relay, rawPage } = await launchWith({
      evalValue: (expr) => (expr === '1 + 1' ? 2 : null),
    })
    expect(await rawPage.evalExpr('1 + 1')).toBe(2)
    const evalCall = relay.calls.find((c) => c.body.kind === 'eval')!
    expect(evalCall.body).toEqual({ target: 'browser:chrome:1', kind: 'eval', expression: '1 + 1' })
  })

  it('page.evaluate compiles fn+arg with the __name shim and inlines JSON', async () => {
    const { relay, launched } = await launchWith({
      evalValue: () => ({ status: 200, text: '{"ok":1}' }),
    })
    const out = await launched.page.evaluate(evaluateFn, fetchArg)
    expect(out).toEqual({ status: 200, text: '{"ok":1}' })
    const evalCall = relay.calls.find((c) => c.body.kind === 'eval')!
    const expression = String(evalCall.body.expression)
    expect(expression).toContain('const __name = (f) => f')
    expect(expression).toContain(JSON.stringify(fetchArg))
    expect(expression).toMatch(/credentials:\s*["']include["']/)
  })

  it('goto / currentUrl / exists / back lower to the relay verbs and in-page expressions', async () => {
    const { relay, rawPage, launched } = await launchWith({
      evalValue: (expr) => {
        if (expr === 'location.href') return 'https://x.test/here'
        if (expr.startsWith('Boolean(document.querySelector(')) return true
        return null
      },
    })
    const driver = launchedRawDriver(launched.rawPage)
    await driver.goto('https://x.test/next', 'load')
    const nav = relay.calls.find((c) => c.body.kind === 'navigate')!
    expect(nav.body).toEqual({ target: 'browser:chrome:1', kind: 'navigate', url: 'https://x.test/next' })

    expect(await driver.currentUrl!()).toBe('https://x.test/here')
    expect(await driver.exists('button.submit')).toBe(true)
    const existsEval = relay.calls.filter((c) => c.body.kind === 'eval').map((c) => String(c.body.expression))
    expect(existsEval).toContain('Boolean(document.querySelector("button.submit"))')

    await driver.back()
    expect(relay.calls.some((c) => c.body.kind === 'eval' && c.body.expression === 'history.back()')).toBe(true)
    void rawPage
  })

  it('scrollOnce maps direction/amount; scrollProbe maps innerHeight to viewportH', async () => {
    const { relay, launched } = await launchWith({
      evalValue: () => ({ scrollY: 120, scrollHeight: 2000, innerHeight: 800 }),
    })
    const driver = launchedRawDriver(launched.rawPage)
    await driver.scrollOnce(640)
    await driver.scrollOnce(-300)
    const scrolls = relay.calls.filter((c) => c.body.kind === 'scroll').map((c) => c.body)
    expect(scrolls).toEqual([
      { target: 'browser:chrome:1', kind: 'scroll', direction: 'down', amount: 640 },
      { target: 'browser:chrome:1', kind: 'scroll', direction: 'up', amount: 300 },
    ])
    expect(await driver.scrollProbe!()).toEqual({ scrollY: 120, viewportH: 800, scrollHeight: 2000 })
  })

  it('click / clickReceipt hit via /v1/act click selector and miss cleanly on not_found', async () => {
    const { relay, launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'click' && call.body.selector === '#missing') {
          return { ok: false, error: { code: 'not_found', message: 'no element matches #missing' } }
        }
        return undefined
      },
    })
    const driver = launchedRawDriver(launched.rawPage)
    expect(await driver.click('#ok')).toBe(true)
    const hit = relay.calls.find((c) => c.body.kind === 'click' && c.body.selector === '#ok')!
    expect(hit.body).toEqual({ target: 'browser:chrome:1', kind: 'click', selector: '#ok' })
    expect(await driver.clickReceipt!('#ok')).toMatchObject({ ok: true, delivery: 'confirmed' })

    expect(await driver.click('#missing')).toBe(false)
    const miss = await driver.clickReceipt!('#missing')
    expect(miss.ok).toBe(false)
    expect(miss.reason?.code).toBe('not-found')
  })

  it('clickReceipt with a position offset uses the in-page fallback (no relay click)', async () => {
    const { relay, launched } = await launchWith({
      evalValue: () => ({ ok: true, point: { x: 15, y: 25 } }),
    })
    const driver = launchedRawDriver(launched.rawPage)
    const receipt = await driver.clickReceipt!('#box', { x: 5, y: 5 })
    expect(receipt).toMatchObject({ ok: true, point: { x: 15, y: 25 } })
    expect(relay.calls.some((c) => c.body.kind === 'click')).toBe(false)
    const evalCall = relay.calls.find((c) => c.body.kind === 'eval')!
    expect(String(evalCall.body.expression)).toContain('#box')
    expect(String(evalCall.body.expression)).toContain('5')
  })

  it('typeReceipt fills via /v1/act fill, verifies read-back, and reports not-found / value-mismatch', async () => {
    const { relay, launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'fill' && call.body.selector === '#absent') {
          return { ok: false, error: { code: 'not_found', message: 'no element matches #absent' } }
        }
        return undefined
      },
      evalValue: (expr) => {
        if (expr.includes('"typed"')) return { ok: true }
        if (expr.includes('"wrong"')) return { ok: false }
        if (expr.includes('"detached"')) return { detached: true }
        return { ok: true }
      },
    })
    const driver = launchedRawDriver(launched.rawPage)
    expect(await driver.type('#name', 'typed')).toBe(true)
    const fill = relay.calls.find((c) => c.body.kind === 'fill')!
    expect(fill.body).toEqual({ target: 'browser:chrome:1', kind: 'fill', selector: '#name', text: 'typed' })

    const mismatch = await driver.typeReceipt!('#name', 'wrong')
    expect(mismatch.ok).toBe(false)
    expect(mismatch.reason?.code).toBe('value-mismatch')

    const detached = await driver.typeReceipt!('#name', 'detached')
    expect(detached.ok).toBe(false)
    expect(detached.reason?.code).toBe('detached')

    expect(await driver.type('#absent', 'x')).toBe(false)
    const missing = await driver.typeReceipt!('#absent', 'x')
    expect(missing.reason?.code).toBe('not-found')

    // readBack:false skips the read-back eval
    const evalsBefore = relay.calls.filter((c) => c.body.kind === 'eval').length
    expect(await driver.typeReceipt!('#secret', 'secret-value', { readBack: false })).toMatchObject({ ok: true })
    expect(relay.calls.filter((c) => c.body.kind === 'eval').length).toBe(evalsBefore)
  })

  it('typeReceipt falls back to the in-page fill when the relay does not support selector fills', async () => {
    const { relay, launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'fill') {
          return { ok: false, error: { code: 'unsupported_capability', message: 'fill requires a snapshot ref' } }
        }
        return undefined
      },
      evalValue: (expr) => (expr.includes('dispatchEvent') ? { ok: true } : { ok: true }),
    })
    const driver = launchedRawDriver(launched.rawPage)
    const receipt = await driver.typeReceipt!('#name', 'Ada')
    expect(receipt).toMatchObject({ ok: true })
    const evalExprs = relay.calls.filter((c) => c.body.kind === 'eval').map((c) => String(c.body.expression))
    expect(evalExprs.some((e) => e.includes('#name') && e.includes('dispatchEvent'))).toBe(true)
  })

  it('submit focuses the selector in-page then sends press Enter', async () => {
    const { relay, launched } = await launchWith({
      evalValue: (expr) => (expr.includes('#search') ? true : false),
    })
    const driver = launchedRawDriver(launched.rawPage)
    expect(await driver.submit('input#search')).toBe(true)
    const pressed = relay.calls.find((c) => c.body.kind === 'press')!
    expect(pressed.body).toEqual({ target: 'browser:chrome:1', kind: 'press', key: 'Enter' })
    expect(await driver.submit('input#absent')).toBe(false)
    expect(relay.calls.filter((c) => c.body.kind === 'press')).toHaveLength(1)
  })

  it('setFiles uploads paths through /v1/act upload and returns file metadata', async () => {
    const { relay, launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'upload') {
          return {
            ok: true,
            data: {
              kind: 'upload',
              sideEffectDelivered: 'yes',
              data: { files: [{ name: 'a.pdf', type: 'application/pdf', size: 42 }] },
            },
          }
        }
        return undefined
      },
    })
    const driver = launchedRawDriver(launched.rawPage)
    const files = await driver.setFiles!('input[type=file]', ['/tmp/a.pdf'])
    expect(files).toEqual([{ name: 'a.pdf', type: 'application/pdf', size: 42 }])
    const upload = relay.calls.find((c) => c.body.kind === 'upload')!
    expect(upload.body).toEqual({
      target: 'browser:chrome:1',
      kind: 'upload',
      selector: 'input[type=file]',
      paths: ['/tmp/a.pdf'],
    })
  })

  it('shotViewport posts /v1/screenshot jpeg and returns base64 (null on failure)', async () => {
    const { relay, launched } = await launchWith()
    const driver = launchedRawDriver(launched.rawPage)
    expect(await driver.shotViewport!()).toBe('QUJD')
    const shot = relay.calls.find((c) => c.url.endsWith('/v1/screenshot'))!
    expect(shot.body).toEqual({ target: 'browser:chrome:1', format: 'jpeg' })

    const failing = await launchWith({
      handler: (call) => (call.url.endsWith('/v1/screenshot')
        ? { ok: false, error: { code: 'internal_error', message: 'no frame' } }
        : undefined),
    })
    const failingDriver = launchedRawDriver(failing.launched.rawPage)
    expect(await failingDriver.shotViewport!()).toBeNull()
  })

  it('moveMouse sends a synthetic mousemove through eval', async () => {
    const { relay, launched } = await launchWith()
    const driver = launchedRawDriver(launched.rawPage)
    await driver.moveMouse(11, 22)
    const evalExpr = String(relay.calls.find((c) => c.body.kind === 'eval')!.body.expression)
    expect(evalExpr).toContain('mousemove')
    expect(evalExpr).toContain('11')
    expect(evalExpr).toContain('22')
  })

  it('driverFactory exposes the shared harvest orchestration methods (readState / readItems)', async () => {
    const { relay, launched } = await launchWith({
      evalValue: (expr) => {
        if (expr.includes('__INITIAL_STATE__')) return [{ id: 'n1' }]
        if (expr.includes('extractCards')) return [{ id: 'card-1', title: 'Hello' }]
        return null
      },
    })
    const driver = launchedRawDriver(launched.rawPage)
    expect(await driver.readState!('__INITIAL_STATE__.feed')).toEqual([{ id: 'n1' }])
    expect(await driver.readItems!('a.card', { id: {}, title: {} })).toEqual([{ id: 'card-1', title: 'Hello' }])
    const evalExprs = relay.calls.filter((c) => c.body.kind === 'eval').map((c) => String(c.body.expression))
    expect(evalExprs.some((e) => e.includes('__INITIAL_STATE__'))).toBe(true)
    expect(evalExprs.some((e) => e.includes('extractCards'))).toBe(true)
  })

  it('makeOmniUsePageDriver works with a hand-built raw page', async () => {
    const raw: OmniUseRawPage = {
      target: 'browser:chrome:9',
      rawTabId: '9',
      evalExpr: (async () => 'ok') as OmniUseRawPage['evalExpr'],
      cdp: async () => ({}),
      act: async () => ({ data: {}, raw: {} }),
      screenshot: async () => 'QQ==',
      page: { evaluate: (async () => 'ok') as OmniUseRawPage['page']['evaluate'] },
    }
    const driver = makeOmniUsePageDriver(raw)
    expect(await driver.currentUrl!()).toBe('ok')
  })
})

function launchedRawDriver(rawPage: unknown) {
  return makeOmniUsePageDriver(rawPage as OmniUseRawPage)
}

describe('makeOmniUseLauncher — error mapping', () => {
  it('maps challenge_detected to ChallengedError with the blocked: prefix', async () => {
    const { launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'eval') {
          return { ok: false, error: { code: 'challenge_detected', message: 'Cloudflare challenge', retryable: false, sideEffectDelivered: 'no' } }
        }
        return undefined
      },
    })
    const err = await launched.page.evaluate(evaluateFn, fetchArg).catch((e) => e)
    expect(err).toBeInstanceOf(ChallengedError)
    expect((err as Error).message).toMatch(/^blocked: /)
    expect((err as Error).message).toContain('challenge_detected')
  })

  it('maps needs_login to WalledError with the needs-login: prefix', async () => {
    const { launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'eval') {
          return { ok: false, error: { code: 'needs_login', message: 'session expired', retryable: false, sideEffectDelivered: 'no' } }
        }
        return undefined
      },
    })
    const err = await launched.page.evaluate(evaluateFn, fetchArg).catch((e) => e)
    expect(err).toBeInstanceOf(WalledError)
    expect((err as Error).message).toMatch(/^needs-login: /)
    expect((err as Error).message).toContain('needs_login')
  })

  it.each([
    ['permission_denied', 'relay token rejected'],
    ['unsupported_capability', 'driver lacks eval'],
    ['target_not_found', 'tab is gone'],
  ])('maps %s into a descriptive OmniUseRelayError', async (code, message) => {
    const { launched } = await launchWith({
      handler: (call) => {
        if (call.body.kind === 'eval') {
          return { ok: false, error: { code, message, retryable: false, sideEffectDelivered: 'no' } }
        }
        return undefined
      },
    })
    const err = await launched.page.evaluate(evaluateFn, fetchArg).catch((e) => e)
    expect(err).toBeInstanceOf(OmniUseRelayError)
    expect((err as OmniUseRelayError).code).toBe(code)
    expect((err as Error).message).toContain(code)
    expect((err as Error).message).toContain(message)
    expect(isEnvironmentUnavailable(err)).toBe(true)
  })

  it('maps an unreachable relay / network error to EnvironmentUnavailableError', async () => {
    const launcher = makeOmniUseLauncher({
      relayUrl: 'http://relay.test',
      fetchImpl: (async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8766')
      }) as unknown as typeof fetch,
    })
    const err = await launcher.launch('https://entry.test').catch((e) => e)
    expect(err).toBeInstanceOf(OmniUseUnavailableError)
    expect(isEnvironmentUnavailable(err)).toBe(true)
    expect((err as Error).message).toContain('unreachable')
    expect((err as Error).message).toContain('ECONNREFUSED')
  })

  it('maps a request timeout (aborted fetch) to EnvironmentUnavailableError', async () => {
    const launcher = makeOmniUseLauncher({
      relayUrl: 'http://relay.test',
      timeoutMs: 10,
      fetchImpl: ((_: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('This operation was aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })) as unknown as typeof fetch,
    })
    const err = await launcher.launch('https://entry.test').catch((e) => e)
    expect(err).toBeInstanceOf(OmniUseUnavailableError)
    expect((err as Error).message).toMatch(/timeout|unreachable/i)
  })

  it('maps a 401 HTTP response without an envelope to permission_denied', async () => {
    const launcher = makeOmniUseLauncher({
      relayUrl: 'http://relay.test',
      fetchImpl: (async () => new Response('Unauthorized', { status: 401 })) as unknown as typeof fetch,
    })
    const err = await launcher.launch('https://entry.test').catch((e) => e)
    expect(err).toBeInstanceOf(OmniUseRelayError)
    expect((err as OmniUseRelayError).code).toBe('permission_denied')
  })
})

describe('RecipeRunner compatibility over omni-use', () => {
  const minimalRecipe = (step?: CanonicalBrowserRecipe['steps'][number]): CanonicalBrowserRecipe => ({
    version: 2,
    kind: 'browser',
    sourceId: 'omni-demo',
    cookieDomain: 'x.test',
    entryUrl: 'https://x.test/',
    loginCheck: { loggedIn: '.me', wall: '.wall' },
    session: { facility: 'omni-demo', lifecycle: 'one-shot', visibility: 'unattended' },
    steps: step ? [step] : [],
    observers: [],
    output: { itemsAt: 'items', dedupeBy: 'guid', targetCount: 1, mapping: { guid: 'id' } },
    allowEmpty: true,
  } as CanonicalBrowserRecipe)

  it('maps relay needs_login / challenge_detected from an evaluate step to needsLogin / challenged', async () => {
    const run = async (code: 'needs_login' | 'challenge_detected') => {
      const relay = makeFakeRelay({
        handler: (call) => {
          if (call.body.kind === 'eval' && String(call.body.expression).includes('MARKER')) {
            return { ok: false, error: { code, message: `${code} from relay`, retryable: false, sideEffectDelivered: 'no' } }
          }
          return undefined
        },
        evalValue: (expr) => {
          if (expr === 'location.href') return 'https://x.test/'
          if (expr.startsWith('Boolean(document.querySelector(')) return expr.includes('.me')
          return null
        },
      })
      const launcher = makeOmniUseLauncher({ relayUrl: 'http://relay.test', fetchImpl: relay.fetchImpl })
      const recipe = minimalRecipe({
        kind: 'evaluate',
        call: 'async () => ({ items: [] }) /* MARKER */',
        itemsAt: 'items',
        pageSize: 1,
        maxPages: 1,
      } as CanonicalBrowserRecipe['steps'][number])
      const { rawPage, close } = await launcher.launch(recipe.entryUrl, recipe.entryWait)
      try {
        return await new RecipeRunner().run(recipe, {}, launcher.driverFactory!(rawPage))
      } finally {
        await close().catch(() => {})
      }
    }
    const login = await run('needs_login')
    expect(login.outcome).toBe('needsLogin')
    expect(login.reason).toContain('needs_login')
    const challenge = await run('challenge_detected')
    expect(challenge.outcome).toBe('challenged')
    expect(challenge.reason).toContain('challenge_detected')
  })

  it('maps a mid-run relay outage to outcome unavailable (never drift)', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      if (calls === 1) {
        return jsonResponse({
          ok: true,
          data: { kind: 'tab-open', sideEffectDelivered: 'yes', data: { tabId: '1', target: 'browser:chrome:1' } },
        })
      }
      throw new Error('connect ECONNREFUSED 127.0.0.1:8766')
    }) as unknown as typeof fetch
    const launcher = makeOmniUseLauncher({ relayUrl: 'http://relay.test', fetchImpl })
    const recipe = minimalRecipe()
    const { rawPage, close } = await launcher.launch(recipe.entryUrl, recipe.entryWait)
    try {
      const outcome = await new RecipeRunner().run(recipe, {}, launcher.driverFactory!(rawPage))
      expect(outcome.outcome).toBe('unavailable')
      expect(outcome.reason).toContain('unreachable')
    } finally {
      await close().catch(() => {})
    }
  })
})

describe('resolveAnyUseLauncherOptions (with omni-use backward compatibility)', () => {
  it('exports makeOmniUseLauncher and companions as exact compatibility aliases of makeAnyUseLauncher', () => {
    expect(makeOmniUseLauncher).toBe(makeAnyUseLauncher)
    expect(makeOmniUsePageDriver).toBe(makeAnyUsePageDriver)
    expect(resolveOmniUseLauncherOptions).toBe(resolveAnyUseLauncherOptions)
    expect(OmniUseRelayError).toBe(AnyUseRelayError)
    expect(OmniUseUnavailableError).toBe(AnyUseUnavailableError)
  })

  it('defaults to any-use and fails loudly when no relay is configured (Chrome extension retired)', () => {
    const home = mkdtempSync(join(tmpdir(), 'any-relays-empty-'))
    try {
      expect(() => resolveAnyUseLauncherOptions({ homeDir: home })).toThrow(/ANY_USE_RELAY_URL|ANY_USE_RELAY_HOST|relays\.json/)
      expect(() => resolveAnyUseLauncherOptions({ env: { STREAM_BROWSER_BACKEND: 'extension' }, homeDir: home }))
        .toThrow(/retired/i)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('prefers ANY_USE_* env vars over legacy OMNI_USE_* env vars when both are set', () => {
    const home = mkdtempSync(join(tmpdir(), 'any-relays-prec-'))
    try {
      const options = resolveAnyUseLauncherOptions({
        env: {
          STREAM_BROWSER_BACKEND: 'any-use',
          ANY_USE_RELAY_URL: 'http://any.test:8766/',
          ANY_USE_RELAY_TOKEN: 'any-tok',
          ANY_USE_BROWSER: 'edge',
          OMNI_USE_RELAY_URL: 'http://omni.test:8766/',
          OMNI_USE_RELAY_TOKEN: 'omni-tok',
          OMNI_USE_TOKEN: 'omni-tok-2',
          OMNI_USE_BROWSER: 'chrome',
        },
        homeDir: home,
      })
      expect(options).toEqual({
        relayUrl: 'http://any.test:8766',
        relayToken: 'any-tok',
        browser: 'edge',
      })

      // STREAM_ANY_USE_* takes precedence over unprefixed ANY_USE_* and legacy STREAM_OMNI_USE_*
      const prefixed = resolveAnyUseLauncherOptions({
        env: {
          STREAM_ANY_USE_RELAY_URL: 'http://stream-any.test:8766',
          ANY_USE_RELAY_URL: 'http://any.test:8766',
          STREAM_OMNI_USE_RELAY_URL: 'http://stream-omni.test:8766',
          STREAM_ANY_USE_RELAY_TOKEN: 'stream-any-tok',
          ANY_USE_RELAY_TOKEN: 'any-tok',
          STREAM_OMNI_USE_RELAY_TOKEN: 'stream-omni-tok',
        },
        homeDir: home,
      })
      expect(prefixed).toEqual({
        relayUrl: 'http://stream-any.test:8766',
        relayToken: 'stream-any-tok',
        browser: 'chrome',
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('resolves ANY_USE_RELAYS JSON host map (and prefers it over OMNI_USE_* / relays.json)', () => {
    const home = mkdtempSync(join(tmpdir(), 'any-relays-env-'))
    try {
      mkdirSync(join(home, '.config', 'any-use'), { recursive: true })
      writeFileSync(
        join(home, '.config', 'any-use', 'relays.json'),
        JSON.stringify({ cortana: { url: 'http://from-file:8766', token: 'file-tok' } }),
      )

      const named = resolveAnyUseLauncherOptions({
        env: {
          ANY_USE_RELAY_HOST: 'cortana',
          ANY_USE_RELAYS: JSON.stringify({ cortana: { url: 'http://from-env-map:8766', token: 'env-tok' } }),
          OMNI_USE_RELAY_URL: 'http://legacy-omni:8766',
          OMNI_USE_RELAYS: JSON.stringify({ cortana: { url: 'http://from-omni-map:8766', token: 'omni-tok' } }),
        },
        homeDir: home,
      })
      expect(named).toEqual({
        relayUrl: 'http://from-env-map:8766',
        relayToken: 'env-tok',
        browser: 'chrome',
      })

      // Sole / default entry in ANY_USE_RELAYS works without ANY_USE_RELAY_HOST
      const sole = resolveAnyUseLauncherOptions({
        env: {
          ANY_USE_RELAYS: JSON.stringify({ default: { url: 'http://default-env:8766', token: 'def-tok' } }),
        },
        homeDir: home,
      })
      expect(sole).toEqual({
        relayUrl: 'http://default-env:8766',
        relayToken: 'def-tok',
        browser: 'chrome',
      })

      // Fallback to OMNI_USE_RELAYS when ANY_USE_* is absent
      const legacyMap = resolveAnyUseLauncherOptions({
        env: {
          OMNI_USE_RELAY_HOST: 'cortana',
          OMNI_USE_RELAYS: JSON.stringify({ cortana: { url: 'http://omni-map:8766', token: 'omap-tok' } }),
        },
        homeDir: home,
      })
      expect(legacyMap).toEqual({
        relayUrl: 'http://omni-map:8766',
        relayToken: 'omap-tok',
        browser: 'chrome',
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('prefers ~/.config/any-use/relays.json over ~/.config/omni-use/relays.json and falls back seamlessly', () => {
    const home = mkdtempSync(join(tmpdir(), 'any-vs-omni-relays-'))
    try {
      mkdirSync(join(home, '.config', 'any-use'), { recursive: true })
      mkdirSync(join(home, '.config', 'omni-use'), { recursive: true })
      writeFileSync(
        join(home, '.config', 'any-use', 'relays.json'),
        JSON.stringify({
          default: { url: 'http://any-default:8766', token: 'any-def-tok' },
          cortana: { url: 'http://any-cortana:8766', token: 'any-ctok' },
        }),
      )
      writeFileSync(
        join(home, '.config', 'omni-use', 'relays.json'),
        JSON.stringify({
          default: { url: 'http://omni-default:8766', token: 'omni-def-tok' },
          cortana: { url: 'http://omni-cortana:8766', token: 'omni-ctok' },
          legacyHost: { url: 'http://omni-legacy:8766', token: 'omni-ltok' },
        }),
      )

      // Both files exist: ~/.config/any-use/relays.json wins for default and shared host
      expect(resolveAnyUseLauncherOptions({ homeDir: home })).toEqual({
        relayUrl: 'http://any-default:8766',
        relayToken: 'any-def-tok',
        browser: 'chrome',
      })
      expect(resolveAnyUseLauncherOptions({ env: { ANY_USE_RELAY_HOST: 'cortana' }, homeDir: home })).toEqual({
        relayUrl: 'http://any-cortana:8766',
        relayToken: 'any-ctok',
        browser: 'chrome',
      })

      // Host only present in ~/.config/omni-use/relays.json falls back cleanly
      expect(resolveAnyUseLauncherOptions({ env: { ANY_USE_RELAY_HOST: 'legacyHost' }, homeDir: home })).toEqual({
        relayUrl: 'http://omni-legacy:8766',
        relayToken: 'omni-ltok',
        browser: 'chrome',
      })

      // When ~/.config/any-use/relays.json is removed, auto-load falls back to ~/.config/omni-use/relays.json
      rmSync(join(home, '.config', 'any-use', 'relays.json'))
      expect(resolveAnyUseLauncherOptions({ homeDir: home })).toEqual({
        relayUrl: 'http://omni-default:8766',
        relayToken: 'omni-def-tok',
        browser: 'chrome',
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reads STREAM_BROWSER_BACKEND=omni-use + URL/token/browser env vars (legacy fallback)', () => {
    const options = resolveOmniUseLauncherOptions({
      env: {
        STREAM_BROWSER_BACKEND: 'omni-use',
        STREAM_OMNI_USE_RELAY_URL: 'http://cortana:8766/',
        STREAM_OMNI_USE_RELAY_TOKEN: 'tok',
        STREAM_OMNI_USE_BROWSER: 'edge',
      },
    })
    expect(options).toEqual({
      relayUrl: 'http://cortana:8766',
      relayToken: 'tok',
      browser: 'edge',
    })
    const clean = resolveOmniUseLauncherOptions({
      env: { STREAM_BROWSER_BACKEND: 'omni-use', STREAM_OMNI_USE_RELAY_URL: 'http://cortana:8766' },
    })
    expect(clean).toEqual({ relayUrl: 'http://cortana:8766', browser: 'chrome' })
  })

  it('reads unprefixed OMNI_USE_RELAY_URL / OMNI_USE_TOKEN / OMNI_USE_BROWSER env vars (legacy fallback)', () => {
    const options = resolveOmniUseLauncherOptions({
      env: {
        OMNI_USE_RELAY_URL: 'http://omni.test:8766',
        OMNI_USE_TOKEN: 'otok',
        OMNI_USE_BROWSER: 'edge',
      },
    })
    expect(options).toEqual({
      relayUrl: 'http://omni.test:8766',
      relayToken: 'otok',
      browser: 'edge',
    })
  })

  it('falls back to ~/.config/omni-use/relays.json when STREAM_OMNI_USE_RELAY_HOST is set', () => {
    const home = mkdtempSync(join(tmpdir(), 'omni-relays-'))
    try {
      mkdirSync(join(home, '.config', 'omni-use'), { recursive: true })
      writeFileSync(
        join(home, '.config', 'omni-use', 'relays.json'),
        JSON.stringify({ cortana: { url: 'http://cortana:8766', token: 'ftok' } }),
      )
      const options = resolveOmniUseLauncherOptions({
        env: { STREAM_BROWSER_BACKEND: 'omni-use', STREAM_OMNI_USE_RELAY_HOST: 'cortana' },
        homeDir: home,
      })
      expect(options).toEqual({
        relayUrl: 'http://cortana:8766',
        relayToken: 'ftok',
        browser: 'chrome',
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('auto-loads a sole / default entry from ~/.config/omni-use/relays.json without a host env', () => {
    const home = mkdtempSync(join(tmpdir(), 'omni-relays-default-'))
    try {
      mkdirSync(join(home, '.config', 'omni-use'), { recursive: true })
      writeFileSync(
        join(home, '.config', 'omni-use', 'relays.json'),
        JSON.stringify({ default: 'http://sole.test:8766' }),
      )
      expect(resolveOmniUseLauncherOptions({ homeDir: home })).toEqual({
        relayUrl: 'http://sole.test:8766',
        browser: 'chrome',
      })
      writeFileSync(
        join(home, '.config', 'omni-use', 'relays.json'),
        JSON.stringify({ relays: { local: { url: 'http://single.test:8766', token: 'stok' } } }),
      )
      expect(resolveOmniUseLauncherOptions({ homeDir: home })).toEqual({
        relayUrl: 'http://single.test:8766',
        relayToken: 'stok',
        browser: 'chrome',
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('throws on an unknown backend or an omni-use backend without a relay address', () => {
    expect(() => resolveOmniUseLauncherOptions({ env: { STREAM_BROWSER_BACKEND: 'nope' } })).toThrow(/unknown browser backend/)
    const home = mkdtempSync(join(tmpdir(), 'omni-relays-missing-'))
    try {
      expect(() => resolveOmniUseLauncherOptions({ env: { STREAM_BROWSER_BACKEND: 'omni-use' }, homeDir: home })).toThrow(/RELAY_URL|RELAY_HOST|relays\.json/)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('real Harvest Recipe (vulbox-projects) end-to-end over a fake omni-use relay', () => {
  it('opens a tab, runs the evaluate step through RecipeRunner, and closes the tab', async () => {
    const recipe = JSON.parse(
      readFileSync(new URL('../../packages/vulbox/vulbox-projects.recipe.json', import.meta.url), 'utf8'),
    ) as CanonicalBrowserRecipe

    const apiCalls: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      apiCalls.push(raw)
      const url = new URL(raw)
      if (url.hostname !== 'vapi.vulbox.com') throw new Error(`unexpected outbound request: ${raw}`)
      const json = (body: unknown) => new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
      if (url.pathname === '/web/account/basic-info') return json({ code: 200, data: { logged: true } })
      if (url.pathname === '/web/project/projects') {
        return json({
          code: 200,
          data: {
            data: [{
              id: 101,
              task_title: '开源 SRC 项目',
              task_desc: '<p>代码审计与白盒测试，AI 辅助审计</p>',
              goto: 'https://user.vulbox.com/projectHall/projectDetail/38',
              bonus_range: { serious_min: 100, serious_max: 5000 },
              task_stime: 1766188800,
              task_etime: 1798761600,
              status: 0,
              task_is_src: 1,
              task_skill: '["Web"]',
              tags: [],
            }],
          },
        })
      }
      if (url.pathname === '/web/project/flash/projects') return json({ code: 200, data: { data: [] } })
      if (url.pathname === '/web/project/enterprise/src') return json({ code: 200, data: { data: [] } })
      throw new Error(`unexpected vapi path: ${raw}`)
    })
    vi.stubGlobal('location', { href: 'https://www.vulbox.com/projects/list' })
    vi.stubGlobal('document', {
      title: '漏洞盒子',
      body: { innerText: '', textContent: '' },
      querySelector: (selector: string) => (selector === 'body' ? {} : null),
      querySelectorAll: () => [],
    })

    const relay = makeFakeRelay({
      evalValue: async (expression) => {
        const value = await new Function(`return (${expression})`)()
        return value
      },
    })
    const launcher = makeOmniUseLauncher({ relayUrl: 'http://relay.test', fetchImpl: relay.fetchImpl })
    const { rawPage, close } = await launcher.launch(recipe.entryUrl, recipe.entryWait)
    const driver = launcher.driverFactory!(rawPage)
    const outcome = await new RecipeRunner().run(recipe, {}, driver)
    await close()

    expect(outcome.outcome).toBe('ok')
    expect(outcome.items).toHaveLength(1)
    expect(outcome.items[0]).toMatchObject({
      guid: 'vulbox:project:101',
      title: '开源 SRC 项目',
      hall: 'projects',
      project_id: 101,
    })
    expect(apiCalls.map((u) => new URL(u).pathname)).toEqual([
      '/web/account/basic-info',
      '/web/project/projects',
      '/web/project/flash/projects',
      '/web/project/enterprise/src',
    ])

    const acts = relay.calls.filter((c) => c.url.endsWith('/v1/act')).map((c) => c.body)
    expect(acts[0]).toEqual({ target: 'browser:chrome', kind: 'tab-open', url: recipe.entryUrl })
    expect(acts.some((b) => b.kind === 'eval' && String(b.expression).includes('vulbox-projects'))).toBe(true)
    expect(acts.at(-1)).toEqual({ target: 'browser:chrome:1', kind: 'tab-close' })
  })
})

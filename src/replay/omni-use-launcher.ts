/**
 * `ReplayLauncher` over an any-use HTTP Relay (https://github.com/JaggerH/any-use) — zero Chrome extension.
 *
 * Every Harvest Recipe (legacy browser/fetch recipes and canonical browser recipes) reads its
 * page through a `ReplayLauncher` + `PageDriver`. The extension launcher drives the user's
 * Chrome via `chrome.debugger`; this launcher drives the same recipes through the six-ish
 * any-use relay verbs (`/v1/targets`, `/v1/act`, `/v1/screenshot`) instead, so a deployment
 * can pick `STREAM_BROWSER_BACKEND=any-use` (or legacy `omni-use`) without touching a single recipe JSON file.
 *
 * The harvest-specific orchestration verbs (`openItem`, `openTarget`, `readItems`, `readState`,
 * `readViewport`, `findCard`) are NOT reimplemented here: they come from
 * `withHarvestMethods` in `harvest-page.ts`, sharing the exact same in-page expressions as
 * the extension driver. This file owns only the transport + translation layer.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ReplayLauncher, ReplayPage } from './browser-fetch.ts'
import type { PageDriver } from './actions.ts'
import { ChallengedError, WalledError } from './actions.ts'
import type { PageDriver as BasePageDriver } from '../../shared/browser-relay/page-driver.ts'
import type { ResolvedFetch } from './interpret.ts'
import { buildExpression, withHarvestMethods } from './harvest-page.ts'
import type { GroupTab } from '../../shared/browser-relay/relay.ts'
import { isActionFailureCode, type ActionFailureCode, type ActionReceipt } from '../../shared/browser-relay/actionability.ts'
import { EnvironmentUnavailableError } from '../../shared/failure/environment.ts'

export type AnyUseBrowser = 'chrome' | 'edge'
/** @deprecated Compatibility alias for {@link AnyUseBrowser}. */
export type OmniUseBrowser = AnyUseBrowser

export interface AnyUseLauncherOptions {
  /** Relay base URL, e.g. `http://cortana:8766` (trailing slash optional). */
  relayUrl: string
  /** Optional bearer token (`Authorization: Bearer <token>`). */
  relayToken?: string
  /** Which browser surface the relay drives. Default `"chrome"`. */
  browser?: AnyUseBrowser
  /** Per-request timeout in ms. Default 30_000. */
  timeoutMs?: number
  /** Injectable fetch (offline unit tests). */
  fetchImpl?: typeof fetch
}
/** @deprecated Compatibility alias for {@link AnyUseLauncherOptions}. */
export type OmniUseLauncherOptions = AnyUseLauncherOptions

type SideEffectDelivered = 'no' | 'maybe' | 'yes'

interface OmniErrorPayload {
  code?: string
  message?: string
  retryable?: boolean;
  sideEffectDelivered?: string
  hint?: string
}

interface OmniEnvelopeSuccess<T> {
  ok: true
  target?: string
  data?: T
}

interface OmniEnvelopeFailure {
  ok: false
  target?: string
  error?: OmniErrorPayload
}

type OmniEnvelope<T> = OmniEnvelopeSuccess<T> | OmniEnvelopeFailure

/** A relay `{ ok:false, error }` envelope, preserved with its machine-readable code. */
export class AnyUseRelayError extends Error {
  readonly retryable: boolean;
  readonly sideEffectDelivered: SideEffectDelivered
  readonly hint?: string
  /** Set for relay/environment failures (missing permission, unsupported verb, gone tab): the
   *  scheduler skips the round instead of recording a source failure/quarantine. */
  readonly environmentUnavailable?: true

  constructor(
    readonly code: string,
    message: string,
    opts: {
      retryable?: boolean;
      sideEffectDelivered?: SideEffectDelivered
      hint?: string
      environmentUnavailable?: boolean
    } = {},
  ) {
    super(message)
    this.name = 'AnyUseRelayError'
    this.retryable = opts.retryable === true
    this.sideEffectDelivered = opts.sideEffectDelivered ?? 'no'
    if (opts.hint) this.hint = opts.hint
    if (opts.environmentUnavailable) this.environmentUnavailable = true
  }
}
/** @deprecated Compatibility alias for {@link AnyUseRelayError}. */
export { AnyUseRelayError as OmniUseRelayError }

/** Relay unreachable / timed out — the harvest environment is not ready, not a source failure. */
export class AnyUseUnavailableError extends EnvironmentUnavailableError {
  readonly code = 'target_offline' as const
  readonly retryable = true
  readonly sideEffectDelivered: SideEffectDelivered = 'no'
  readonly environmentUnavailable = true as const

  constructor(message: string) {
    super(message)
    this.name = 'AnyUseUnavailableError'
  }
}
/** @deprecated Compatibility alias for {@link AnyUseUnavailableError}. */
export { AnyUseUnavailableError as OmniUseUnavailableError }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRelayUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('any-use relay URL must not be empty')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`invalid any-use relay URL "${raw}" (expected http:// or https://)`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`invalid any-use relay URL protocol "${parsed.protocol}" (expected http:// or https://)`)
  }
  return trimmed.replace(/\/+$/, '')
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const t = value.trim()
  return t ? t : undefined
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause
    const causeMsg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return error.message || 'request timed out'
    return causeMsg && !error.message.includes(causeMsg) ? `${error.message}: ${causeMsg}` : error.message
  }
  return String(error)
}

function normalizeSideEffect(value: unknown): SideEffectDelivered {
  return value === 'maybe' || value === 'yes' ? value : 'no'
}

/** Turn an envelope failure payload into the error classes recipe-runner understands. */
function throwEnvelopeError(error: OmniErrorPayload | undefined, context: string): never {
  const code = trimmedString(error?.code) ?? 'internal_error'
  const message = trimmedString(error?.message) ?? 'any-use relay reported an error'
  const hint = trimmedString(error?.hint)
  const detail = `any-use relay (${context}): ${code}: ${message}${hint ? ` — ${hint}` : ''}`
  // The recipe-runner's in-page evaluate catches errors and inspects these prefixes before
  // classifying anything as drift; keep the contract by carrying the prefix in the message.
  if (code === 'challenge_detected') throw new ChallengedError(`blocked: ${detail}`)
  if (code === 'needs_login') throw new WalledError(`needs-login: ${detail}`)
  if (code === 'target_offline') throw new AnyUseUnavailableError(detail)
  const environmentCodes = code === 'permission_denied' || code === 'unsupported_capability' || code === 'target_not_found'
  throw new AnyUseRelayError(code, detail, {
    retryable: error?.retryable === true,
    sideEffectDelivered: normalizeSideEffect(error?.sideEffectDelivered),
    ...(hint ? { hint } : {}),
    ...(environmentCodes ? { environmentUnavailable: true } : {}),
  })
}

export interface AnyActResult {
  kind?: string
  ref?: string
  sideEffectDelivered?: SideEffectDelivered
  message?: string
  /** Unwrapped `data.data` payload of the ActResult. */
  data: Record<string, unknown>
  /** Raw `data` object (the ActResult itself). */
  raw: Record<string, unknown>
}
/** @deprecated Compatibility alias for {@link AnyActResult}. */
export type OmniActResult = AnyActResult

/** The per-tab handle behind a `ReplayPage`; structurally satisfies `ExtRawPage`'s eval/cdp face. */
export interface AnyUseRawPage {
  /** Target URI, e.g. `browser:chrome:1`. */
  target: string
  /** Raw tab id returned by `tab-open` (without the `browser:<browser>:` prefix). */
  rawTabId: string
  /** Present when the relay's tab id is numeric (legacy lane/claim bookkeeping). */
  tabId?: number
  evalExpr<T = unknown>(expression: string): Promise<T>
  /** Relay-backed subset of CDP methods used by `Transport`. */
  cdp(method: string, params?: unknown): Promise<unknown>
  /** Run one relay act on this tab. */
  act(req: Record<string, unknown>): Promise<AnyActResult>
  /** Viewport screenshot base64. */
  screenshot(format?: string): Promise<string>
  /** Build a `ReplayPage` from this raw handle. */
  page: ReplayPage
}
/** @deprecated Compatibility alias for {@link AnyUseRawPage}. */
export type OmniUseRawPage = AnyUseRawPage

interface RelayClient {
  act(target: string, req: Record<string, unknown>): Promise<AnyActResult>
  post<T>(path: string, body: Record<string, unknown>): Promise<OmniEnvelopeSuccess<T>>
  screenshot(target: string, format: string): Promise<string>
}

function unwrapActEnvelope(env: OmniEnvelopeSuccess<unknown>): AnyActResult {
  const raw = isRecord(env.data) ? env.data : {}
  const data = isRecord(raw.data) ? raw.data : raw
  const side = raw.sideEffectDelivered === 'maybe' || raw.sideEffectDelivered === 'yes' || raw.sideEffectDelivered === 'no'
    ? raw.sideEffectDelivered
    : undefined
  return {
    data,
    raw,
    ...(typeof raw.kind === 'string' ? { kind: raw.kind } : {}),
    ...(typeof raw.ref === 'string' ? { ref: raw.ref } : {}),
    ...(side ? { sideEffectDelivered: side } : {}),
    ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
  }
}

function makeRelayClient(options: AnyUseLauncherOptions): RelayClient {
  const baseUrl = normalizeRelayUrl(options.relayUrl)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('any-use launcher: no fetch implementation available')
  const timeoutMs = options.timeoutMs ?? 30_000
  const token = trimmedString(options.relayToken)

  const post = async <T>(path: string, body: Record<string, unknown>): Promise<OmniEnvelopeSuccess<T>> => {
    const url = `${baseUrl}${path}`
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    let response: Response
    let text: string | undefined
    let parsedFallback: unknown
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (typeof response.text === 'function') text = await response.text()
      else if (typeof response.json === 'function') parsedFallback = await response.json()
    } catch (error) {
      const reason = describeError(error)
      const timedOut = controller.signal.aborted || /abort|timed? ?out|timeout/i.test(reason)
      throw new AnyUseUnavailableError(
        `any-use relay ${url} unreachable${timedOut ? ` (timeout after ${timeoutMs}ms)` : ''}: ${reason}`,
      )
    } finally {
      clearTimeout(timer)
    }

    let payload: unknown = parsedFallback
    if (text !== undefined && text.trim() !== '') {
      try {
        payload = JSON.parse(text) as unknown
      } catch {
        const code = response.status === 401 ? 'permission_denied' : 'internal_error'
        throw new AnyUseRelayError(
          code,
          `any-use relay ${path} returned non-JSON (HTTP ${response.status}): ${text.trim().slice(0, 160)}`,
          { environmentUnavailable: response.status === 401 || response.status === 403 },
        )
      }
    }

    if (isRecord(payload) && payload.ok === false) {
      throwEnvelopeError(isRecord(payload.error) ? (payload.error as OmniErrorPayload) : undefined, path)
    }
    if (!response.ok) {
      const bodyMsg = isRecord(payload) && typeof payload.error === 'object' && payload.error
        ? trimmedString((payload.error as OmniErrorPayload).message)
        : trimmedString(text)?.slice(0, 160)
      if (response.status === 401 || response.status === 403) {
        throw new AnyUseRelayError(
          'permission_denied',
          `any-use relay ${path} denied the request (HTTP ${response.status})${bodyMsg ? `: ${bodyMsg}` : ''}`,
          { retryable: false, sideEffectDelivered: 'no', environmentUnavailable: true },
        )
      }
      throw new AnyUseRelayError(
        response.status >= 500 ? 'internal_error' : 'invalid_argument',
        `any-use relay ${path} failed with HTTP ${response.status}${bodyMsg ? `: ${bodyMsg}` : ''}`,
        { retryable: response.status >= 500 || response.status === 429, sideEffectDelivered: 'no' },
      )
    }
    if (!isRecord(payload) || payload.ok !== true) {
      throw new AnyUseRelayError(
        'internal_error',
        `any-use relay ${path} returned an unexpected response (expected envelope {ok:true})`,
      )
    }
    return payload as unknown as OmniEnvelopeSuccess<T>
  }

  const act = async (target: string, req: Record<string, unknown>): Promise<AnyActResult> => {
    const env = await post<unknown>('/v1/act', { target, ...req })
    return unwrapActEnvelope(env)
  }

  const screenshot = async (target: string, format: string): Promise<string> => {
    const env = await post<unknown>('/v1/screenshot', { target, format })
    const result = isRecord(env.data) ? env.data : {}
    const data = typeof result.data === 'string'
      ? result.data
      : typeof result.base64 === 'string'
        ? result.base64
        : ''
    if (!data) throw new AnyUseRelayError('internal_error', `any-use relay screenshot returned no image data for ${target}`)
    const comma = data.indexOf(',')
    return data.startsWith('data:') && comma > 0 ? data.slice(comma + 1) : data
  }

  return { act, post, screenshot }
}

/** Pull the JS value out of an `eval` act result (`envelope.data.data.value`). */
function evalValueOf(result: AnyActResult): unknown {
  if (Object.prototype.hasOwnProperty.call(result.data, 'value')) return result.data.value
  if (Object.prototype.hasOwnProperty.call(result.data, 'result')) return result.data.result
  if (Object.prototype.hasOwnProperty.call(result.raw, 'value')) return result.raw.value
  return null
}

function makeAnyUseRawPage(client: RelayClient, target: string, rawTabId: string): AnyUseRawPage {
  const evalExpr = async <T = unknown>(expression: string): Promise<T> => {
    const result = await client.act(target, { kind: 'eval', expression })
    return evalValueOf(result) as T
  }

  const page: ReplayPage = {
    evaluate: <T>(fn: (arg: ResolvedFetch) => T | Promise<T>, arg: ResolvedFetch): Promise<T> =>
      evalExpr<T>(buildExpression(fn as (a: ResolvedFetch) => unknown, arg)),
  }

  const numericTabId = /^\d+$/.test(rawTabId) ? Number(rawTabId) : undefined

  const rawPage: AnyUseRawPage = {
    target,
    rawTabId,
    ...(numericTabId !== undefined ? { tabId: numericTabId } : {}),
    page,
    evalExpr,
    act: (req) => client.act(target, req),
    screenshot: (format = 'jpeg') => client.screenshot(target, format),
    async cdp(method: string, params?: unknown) {
      const p = isRecord(params) ? params : {}
      if (method === 'Page.navigate') {
        const url = typeof p.url === 'string' ? p.url : ''
        await client.act(target, { kind: 'navigate', url })
        return {}
      }
      if (method === 'Page.captureScreenshot') {
        const format = p.format === 'png' || p.format === 'webp' ? p.format : 'jpeg'
        return { data: await client.screenshot(target, format) }
      }
      if (method === 'Page.getNavigationHistory') {
        const href = await evalExpr<string>('location.href').catch(() => '')
        return { currentIndex: 0, entries: [{ url: String(href ?? '') }] }
      }
      if (method === 'Page.bringToFront' || method === 'Emulation.setFocusEmulationEnabled') return {}
      throw new AnyUseRelayError('unsupported_capability', `any-use rawPage does not support CDP method ${method}`)
    },
  }
  return rawPage
}

function failureReceipt(error: unknown): ActionReceipt | null {
  if (!(error instanceof AnyUseRelayError)) return null
  const map: Record<string, ActionFailureCode> = {
    not_found: 'not-found',
    not_visible: 'not-visible',
    covered: 'covered',
    disabled: 'disabled',
    outside_viewport: 'outside-viewport',
  }
  const code = map[error.code]
  if (!code) return null
  return { ok: false, reason: { code, reason: error.message } }
}

function positionClickExpr(selector: string, position: { x: number; y: number }): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { code: 'not-found', reason: 'no element matches the selector' };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' ||
        parseFloat(cs.opacity || '1') === 0 || !(r.width > 0) || !(r.height > 0)) {
      return { code: 'not-visible', reason: 'element is not visible' };
    }
    try { if (el.matches(':disabled')) return { code: 'disabled', reason: 'element is disabled' }; } catch (e) {}
    if (el.getAttribute('aria-disabled') === 'true') return { code: 'disabled', reason: 'element is aria-disabled' };
    const x = Math.floor(r.left + ${JSON.stringify(position.x)});
    const y = Math.floor(r.top + ${JSON.stringify(position.y)});
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
      return { code: 'outside-viewport', reason: 'target point is outside the viewport' };
    }
    const within = (n, target) => {
      for (let p = n; p; ) {
        if (p === target) return true;
        p = p.parentNode || p.host || null;
      }
      return false;
    };
    const hit = document.elementFromPoint ? document.elementFromPoint(x, y) : el;
    if (hit && !within(hit, el)) {
      return { code: 'covered', reason: 'target point is covered by another element' };
    }
    const target = hit || el;
    for (const type of ['mousemove', 'mousedown', 'mouseup']) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
    }
    if (typeof target.click === 'function') target.click();
    else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
    return { ok: true, point: { x, y } };
  })()`
}

function clickAtExpr(x: number, y: number): string {
  return `(() => {
    const target = (document.elementFromPoint && document.elementFromPoint(${Math.floor(x)}, ${Math.floor(y)})) || document.body;
    if (!target) return { ok: false };
    for (const type of ['mousemove', 'mousedown', 'mouseup']) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: ${Math.floor(x)}, clientY: ${Math.floor(y)}, button: 0 }));
    }
    const clickable = (target.closest && target.closest('a,button,[role="button"],input,label,summary,[onclick]')) || target;
    if (typeof clickable.click === 'function') clickable.click();
    else clickable.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: ${Math.floor(x)}, clientY: ${Math.floor(y)}, button: 0 }));
    return { ok: true };
  })()`
}

function evalFillExpr(selector: string, text: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { code: 'not-found', reason: 'no element matches the selector' };
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity || '1') === 0) {
      return { code: 'not-visible', reason: 'element is not visible' };
    }
    try { if (el.matches(':disabled')) return { code: 'disabled', reason: 'element is disabled' }; } catch (e) {}
    const textValue = ${JSON.stringify(text)};
    const editable = !!el.isContentEditable || (('value' in el) && !el.readOnly);
    if (!editable) return { code: 'not-editable', reason: 'element is not an editable field' };
    try { el.focus(); } catch (e) {}
    if (el.isContentEditable) el.textContent = textValue;
    else el.value = textValue;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  })()`
}

function readBackExpr(selector: string, text: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !el.isConnected) return { detached: true };
    let got = null;
    if (el.isContentEditable) got = String(el.textContent == null ? '' : el.textContent);
    else if ('value' in el) got = String(el.value == null ? '' : el.value);
    return { ok: got === ${JSON.stringify(text)} };
  })()`
}

/**
 * Translation-layer `PageDriver` over an `AnyUseRawPage`, plus the shared harvest orchestration
 * verbs (`withHarvestMethods`). Every selector action goes through `/v1/act`; position-based
 * actions use one in-page eval fallback because the relay's click verb takes a selector.
 */
export function makeAnyUsePageDriver(raw: AnyUseRawPage): PageDriver {
  const clickReceipt = async (selector: string, position?: { x: number; y: number }): Promise<ActionReceipt> => {
    if (position) {
      const res = await raw.evalExpr<{
        ok?: boolean;
        code?: string
        reason?: string
        point?: { x: number; y: number }
      }>(positionClickExpr(selector, position))
      if (res?.ok) return { ok: true, delivery: 'unconfirmed', ...(res.point ? { point: res.point } : {}) }
      const code: ActionFailureCode = isActionFailureCode(res?.code) ? res.code : 'not-found'
      return { ok: false, reason: { code, reason: res?.reason ?? `no element matches ${selector}` } }
    }
    try {
      const res = await raw.act({ kind: 'click', selector })
      return { ok: true, delivery: res.sideEffectDelivered === 'no' ? 'unconfirmed' : 'confirmed' }
    } catch (error) {
      const receipt = failureReceipt(error)
      if (receipt) return receipt
      throw error
    }
  }

  const typeReceipt = async (
    selector: string,
    text: string,
    opts: { readBack?: boolean } = {},
  ): Promise<ActionReceipt> => {
    try {
      await raw.act({ kind: 'fill', selector, text })
    } catch (error) {
      const receipt = failureReceipt(error)
      if (receipt) return receipt
      // Some relay drivers predate selector-targeted fill; the in-page path is the same
      // fill semantics (focus + replace + input/change) and keeps recipes working.
      if (error instanceof AnyUseRelayError && (error.code === 'unsupported_capability' || error.code === 'invalid_argument')) {
        const res = await raw.evalExpr<{ ok?: boolean; code?: string; reason?: string }>(
          evalFillExpr(selector, text),
        )
        if (!res?.ok) {
          const code: ActionFailureCode = isActionFailureCode(res?.code) ? res.code : 'not-found'
          return { ok: false, reason: { code, reason: res?.reason ?? `no element matches ${selector}` } }
        }
      } else {
        throw error
      }
    }
    if (opts.readBack === false) return { ok: true }
    const read = await raw.evalExpr<{ ok?: boolean; detached?: boolean }>(readBackExpr(selector, text))
    if (read?.detached) {
      return { ok: false, reason: { code: 'detached', reason: `元素在写入过程中被替换：${selector}` } }
    }
    if (read?.ok !== true) {
      return { ok: false, reason: { code: 'value-mismatch', reason: `写入后回读的值与写入值不一致（${selector}）` } }
    }
    return { ok: true }
  }

  const base: BasePageDriver & { clickAt(x: number, y: number): Promise<void> } = {
    async goto(url: string, _waitUntil?: string): Promise<void> {
      await raw.act({ kind: 'navigate', url })
    },
    async currentUrl(): Promise<string> {
      return String((await raw.evalExpr<string>('location.href')) ?? '')
    },
    async scrollOnce(px: number): Promise<void> {
      await raw.act({ kind: 'scroll', direction: px >= 0 ? 'down' : 'up', amount: Math.abs(px) })
    },
    async scrollProbe() {
      const g = await raw.evalExpr<{ scrollY?: number; scrollHeight?: number; innerHeight?: number; viewportH?: number }>(
        '({ scrollY: window.scrollY, scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight })',
      )
      return {
        scrollY: typeof g?.scrollY === 'number' ? g.scrollY : 0,
        viewportH: typeof g?.innerHeight === 'number'
          ? g.innerHeight
          : typeof g?.viewportH === 'number' ? g.viewportH : 0,
        scrollHeight: typeof g?.scrollHeight === 'number' ? g.scrollHeight : 0,
      }
    },
    async click(selector: string, position?: { x: number; y: number }): Promise<boolean> {
      return (await clickReceipt(selector, position)).ok
    },
    clickReceipt,
    async clickAt(x: number, y: number): Promise<void> {
      await raw.evalExpr(clickAtExpr(x, y))
    },
    async type(selector: string, text: string): Promise<boolean> {
      return (await typeReceipt(selector, text)).ok
    },
    typeReceipt,
    async submit(selector: string): Promise<boolean> {
      const focused = await raw.evalExpr<boolean>(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; try { el.focus(); } catch (e) {} return true; })()`,
      )
      if (focused !== true) return false
      await raw.act({ kind: 'press', key: 'Enter' })
      return true
    },
    async sleep(ms: number): Promise<void> {
      await new Promise((r) => setTimeout(r, ms))
    },
    async exists(selector: string): Promise<boolean> {
      return !!(await raw.evalExpr<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`))
    },
    async evalJson(expression: string): Promise<unknown> {
      return raw.evalExpr(expression)
    },
    async setFiles(selector: string, paths: string[]): Promise<Array<{ name: string; type: string; size: number }>> {
      const res = await raw.act({ kind: 'upload', selector, paths })
      const fromResult = res.data.files
      if (Array.isArray(fromResult)) {
        return fromResult
          .filter(isRecord)
          .map((f) => ({
            name: String(f.name ?? ''),
            type: String(f.type ?? ''),
            size: typeof f.size === 'number' ? f.size : 0,
          }))
      }
      const fromDom = await raw.evalExpr<Array<{ name?: unknown; type?: unknown; size?: unknown }> | null>(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || !el.files) return null;` +
          `return Array.from(el.files).map((f) => ({ name: String(f.name || ''), type: String(f.type || ''), size: Number(f.size) || 0 })); })()`,
      ).catch(() => null)
      if (Array.isArray(fromDom) && fromDom.length > 0) {
        return fromDom.map((f) => ({ name: String(f.name ?? ''), type: String(f.type ?? ''), size: Number(f.size) || 0 }))
      }
      return paths.map((p) => ({ name: p.split(/[\\/]/).pop() || p, type: '', size: 0 }))
    },
    async shotViewport(): Promise<string | null> {
      try {
        return await raw.screenshot('jpeg')
      } catch {
        return null
      }
    },
    async back(): Promise<void> {
      await raw.evalExpr('history.back()')
    },
    async moveMouse(x: number, y: number): Promise<void> {
      await raw.evalExpr(
        `(() => { const el = document.elementFromPoint && document.elementFromPoint(${Math.floor(x)}, ${Math.floor(y)});` +
          `(el || document).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ${Math.floor(x)}, clientY: ${Math.floor(y)} })); return null; })()`,
      )
    },
  }
  return withHarvestMethods(base, raw)
}
/** @deprecated Compatibility alias for {@link makeAnyUsePageDriver}. */
export { makeAnyUsePageDriver as makeOmniUsePageDriver }

/** Environment variables holding the bearer token; `ANY_USE_*` takes precedence over legacy `OMNI_USE_*`. */
const RELAY_TOKEN_ENV_KEYS = [
  'STREAM_ANY_USE_RELAY_TOKEN',
  'ANY_USE_RELAY_TOKEN',
  'ANY_USE_TOKEN',
  'STREAM_OMNI_USE_RELAY_TOKEN',
  'OMNI_USE_RELAY_TOKEN',
  'OMNI_USE_TOKEN',
] as const

export interface AnyUseBackendConfig {
  backend?: string
  relayUrl?: string
  relayToken?: string
  relayHost?: string
  /** Optional inline JSON host map (same shape as `ANY_USE_RELAYS` / `relays.json`). */
  relays?: string
  browser?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  env?: Readonly<Record<string, string | undefined>>
  /** Override `~` for the `relays.json` fallback (tests). */
  homeDir?: string
}
/** @deprecated Compatibility alias for {@link AnyUseBackendConfig}. */
export type OmniUseBackendConfig = AnyUseBackendConfig

function pickRelayEndpoint(entry: unknown): { url?: string; token?: string } | null {
  if (typeof entry === 'string') {
    const url = trimmedString(entry)
    return url ? { url } : null
  }
  if (!isRecord(entry)) return null
  const url = trimmedString(entry.url) ?? trimmedString(entry.baseUrl)
  const token = trimmedString(entry.token)
  return url || token ? { ...(url ? { url } : {}), ...(token ? { token } : {}) } : null
}

function selectRelayFromParsed(parsed: unknown, host: string | undefined): { url?: string; token?: string } | null {
  if (!isRecord(parsed)) return null
  const map = isRecord(parsed.relays) ? parsed.relays : isRecord(parsed.hosts) ? parsed.hosts : parsed
  if (host) return pickRelayEndpoint(map[host])
  const def = pickRelayEndpoint(map.default)
  if (def) return def
  const entries = Object.values(map)
    .map(pickRelayEndpoint)
    .filter((e): e is { url?: string; token?: string } => !!e && !!e.url)
  return entries.length === 1 ? entries[0]! : null
}

function parseRelayMapEnv(raw: string | undefined, host: string | undefined): { url?: string; token?: string } | null {
  const text = trimmedString(raw)
  if (!text) return null
  try {
    return selectRelayFromParsed(JSON.parse(text) as unknown, host)
  } catch {
    return null
  }
}

/**
 * Read `~/.config/any-use/relays.json`, falling back to legacy `~/.config/omni-use/relays.json`.
 * With a host, return that host's entry; without one, prefer an explicit `default` entry and
 * otherwise accept the sole configured relay (matching any-use's relays.json convention of
 * `{ "<host>": { url, token } }` or `{ relays: { ... } }`).
 */
function readRelayEndpointFile(host: string | undefined, homeDir: string): { url?: string; token?: string } | null {
  const candidates = [
    join(homeDir, '.config', 'any-use', 'relays.json'),
    join(homeDir, '.config', 'omni-use', 'relays.json'),
  ]
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const found = selectRelayFromParsed(parsed, host)
      if (found) return found
    } catch {
      // Try next config path
    }
  }
  return null
}

/**
 * Resolve the browser replay backend from `STREAM_BROWSER_BACKEND` + `ANY_USE_*` /
 * `STREAM_ANY_USE_*` env vars (falling back seamlessly to legacy `OMNI_USE_*` /
 * `STREAM_OMNI_USE_*` and `~/.config/omni-use/relays.json`). The default backend is `any-use`;
 * the Chrome extension backend is retired. Throws a clear, actionable error when no relay
 * is configured (URL/host/relays env or `~/.config/any-use/relays.json`).
 */
export function resolveAnyUseLauncherOptions(cfg: AnyUseBackendConfig = {}): AnyUseLauncherOptions {
  const env = cfg.env ?? {}
  const backend = String(cfg.backend ?? env.STREAM_BROWSER_BACKEND ?? 'any-use').trim().toLowerCase()
  if (backend === 'extension') {
    throw new Error(
      'the Chrome extension browser backend is retired; any-use is the default. ' +
      'Configure an any-use relay via ANY_USE_RELAY_URL / STREAM_ANY_USE_RELAY_URL, ' +
      'ANY_USE_RELAY_HOST / STREAM_ANY_USE_RELAY_HOST, or ANY_USE_RELAYS ' +
      '(or ~/.config/any-use/relays.json; legacy OMNI_USE_* / ~/.config/omni-use/relays.json also supported).',
    )
  }
  if (backend !== '' && backend !== 'any-use' && backend !== 'omni-use') {
    throw new Error(`unknown browser backend "${backend}" (expected "any-use")`)
  }

  const homeDir = cfg.homeDir ?? homedir()
  const relayHost = trimmedString(
    cfg.relayHost
      ?? env.STREAM_ANY_USE_RELAY_HOST
      ?? env.ANY_USE_RELAY_HOST
      ?? env.STREAM_OMNI_USE_RELAY_HOST
      ?? env.OMNI_USE_RELAY_HOST,
  )
  const anyRelaysEndpoint = parseRelayMapEnv(
    cfg.relays ?? env.STREAM_ANY_USE_RELAYS ?? env.ANY_USE_RELAYS,
    relayHost,
  )
  const omniRelaysEndpoint = parseRelayMapEnv(
    env.STREAM_OMNI_USE_RELAYS ?? env.OMNI_USE_RELAYS,
    relayHost,
  )
  const fileEndpoint = readRelayEndpointFile(relayHost, homeDir)

  const explicitAnyUrl = trimmedString(cfg.relayUrl)
    ?? trimmedString(env.STREAM_ANY_USE_RELAY_URL)
    ?? trimmedString(env.ANY_USE_RELAY_URL)
  const explicitOmniUrl = trimmedString(env.STREAM_OMNI_USE_RELAY_URL)
    ?? trimmedString(env.OMNI_USE_RELAY_URL)

  let matchedEndpoint: { url?: string; token?: string } | null = null
  let relayUrl: string | undefined
  if (explicitAnyUrl) {
    relayUrl = explicitAnyUrl
  } else if (anyRelaysEndpoint?.url) {
    relayUrl = anyRelaysEndpoint.url
    matchedEndpoint = anyRelaysEndpoint
  } else if (explicitOmniUrl) {
    relayUrl = explicitOmniUrl
  } else if (omniRelaysEndpoint?.url) {
    relayUrl = omniRelaysEndpoint.url
    matchedEndpoint = omniRelaysEndpoint
  } else if (fileEndpoint?.url) {
    relayUrl = fileEndpoint.url
    matchedEndpoint = fileEndpoint
  }

  if (!relayUrl && relayHost) {
    relayUrl = /^https?:\/\//i.test(relayHost) ? relayHost : `http://${relayHost}:8766`
    matchedEndpoint = anyRelaysEndpoint ?? omniRelaysEndpoint ?? fileEndpoint
  }
  if (!relayUrl) {
    throw new Error(
      'any-use browser backend requires a configured relay: set ANY_USE_RELAY_URL ' +
      '(or STREAM_ANY_USE_RELAY_URL), ANY_USE_RELAY_HOST (or STREAM_ANY_USE_RELAY_HOST), ' +
      'ANY_USE_RELAYS, or add a relay entry to ~/.config/any-use/relays.json ' +
      '(legacy OMNI_USE_* / ~/.config/omni-use/relays.json also supported) — the retired Chrome extension ' +
      'backend is no longer used',
    )
  }

  let token = trimmedString(cfg.relayToken)
  for (const key of RELAY_TOKEN_ENV_KEYS) {
    if (token) break
    token = trimmedString(env[key])
  }
  token ??= matchedEndpoint?.token

  const browserRaw = String(
    cfg.browser
      ?? env.STREAM_ANY_USE_BROWSER
      ?? env.ANY_USE_BROWSER
      ?? env.STREAM_OMNI_USE_BROWSER
      ?? env.OMNI_USE_BROWSER
      ?? 'chrome',
  ).trim().toLowerCase()
  if (browserRaw !== 'chrome' && browserRaw !== 'edge') {
    throw new Error(`unknown any-use browser "${browserRaw}" (expected "chrome" or "edge")`)
  }
  const browser: AnyUseBrowser = browserRaw

  return {
    relayUrl: normalizeRelayUrl(relayUrl),
    ...(token ? { relayToken: token } : {}),
    browser,
    ...(cfg.timeoutMs != null ? { timeoutMs: cfg.timeoutMs } : {}),
    ...(cfg.fetchImpl ? { fetchImpl: cfg.fetchImpl } : {}),
  }
}
/** @deprecated Compatibility alias for {@link resolveAnyUseLauncherOptions}. */
export { resolveAnyUseLauncherOptions as resolveOmniUseLauncherOptions }

/**
 * Build a `ReplayLauncher` over an any-use HTTP relay (https://github.com/JaggerH/any-use).
 *
 * Launch opens a tab with `{ target: "browser:<browser>", kind: "tab-open", url }`; the returned
 * raw handle addresses that tab as `browser:<browser>:<rawTabId>`. Closing sends `tab-close`.
 */
export function makeAnyUseLauncher(options: AnyUseLauncherOptions): ReplayLauncher {
  const browser: AnyUseBrowser = options.browser ?? 'chrome'
  const client = makeRelayClient(options)

  const listTabs = async (): Promise<GroupTab[]> => {
    const env = await client.post<unknown>('/v1/targets', { surface: 'browser' })
    const payload = isRecord(env.data) ? env.data : {}
    const nested = isRecord(payload.data) ? payload.data : {}
    const list = Array.isArray(payload.targets)
      ? payload.targets
      : Array.isArray(nested.targets)
        ? nested.targets
        : []
    const prefix = `browser:${browser}:`
    const out: GroupTab[] = []
    for (const raw of list) {
      if (!isRecord(raw)) continue
      const target = trimmedString(raw.target)
      if (!target || !target.startsWith(prefix)) continue
      const id = target.slice(prefix.length)
      if (!/^\d+$/.test(id)) continue
      out.push({
        tabId: Number(id),
        url: typeof raw.url === 'string' ? raw.url : '',
        title: typeof raw.title === 'string' ? raw.title : '',
        ...(raw.active === true ? { active: true } : {}),
      })
    }
    return out
  }

  return {
    driverFactory: (rawPage: unknown) => makeAnyUsePageDriver(rawPage as AnyUseRawPage),
    listTabs,
    async adopt(tabId: number) {
      const rawTabId = String(tabId)
      const rawPage = makeAnyUseRawPage(client, `browser:${browser}:${rawTabId}`, rawTabId)
      return { page: rawPage.page, rawPage, close: async () => {} }
    },
    async launch(entryUrl: string, _waitUntil = 'domcontentloaded', _opts) {
      const env = await client.post<unknown>('/v1/act', {
        target: `browser:${browser}`,
        kind: 'tab-open',
        url: entryUrl,
      })
      const act = unwrapActEnvelope(env)
      const data = act.data
      const envTarget = typeof env.target === 'string' && env.target ? env.target : undefined
      const reportedTarget = trimmedString(data.target) ?? trimmedString(act.raw.target) ?? envTarget
      const prefix = `browser:${browser}:`
      const fromTarget = reportedTarget?.startsWith(prefix) ? reportedTarget.slice(prefix.length) : undefined
      const idString = (value: unknown): string | undefined => {
        if (typeof value === 'string') return value.trim() || undefined
        if (typeof value === 'number' && Number.isFinite(value)) return String(value)
        return undefined
      }
      const rawTabId = idString(data.tabId)
        ?? idString(data.rawTabId)
        ?? idString(act.raw.tabId)
        ?? idString(data.id)
        ?? fromTarget
      if (!rawTabId) {
        throw new AnyUseRelayError('internal_error', `any-use tab-open on browser:${browser} returned no tab id`)
      }
      const target = reportedTarget?.startsWith(prefix) ? reportedTarget : `${prefix}${rawTabId}`
      const rawPage = makeAnyUseRawPage(client, target, rawTabId)
      let closed = false
      return {
        page: rawPage.page,
        rawPage,
        close: async () => {
          if (closed) return
          closed = true
          await client.act(target, { kind: 'tab-close' })
        },
      }
    },
  }
}
/** @deprecated Compatibility alias for {@link makeAnyUseLauncher}. */
export { makeAnyUseLauncher as makeOmniUseLauncher }

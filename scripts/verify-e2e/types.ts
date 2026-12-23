/**
 * Shared types and read-only probe utilities for the reproducible 6-scenario
 * multi-consumer E2E verification suite of `JaggerH/stream`.
 */
import { performance } from 'node:perf_hooks'

export type VerifyMode = 'offline' | 'live'

export interface VerifySuiteOptions {
  live: boolean
  cortanaUrl?: string
  jsonOut?: string
  mdOut?: string
  /** Optional custom timeout for live read-only HTTP probes (ms, default 12_000). */
  liveTimeoutMs?: number
}

export interface CheckResult {
  name: string
  passed: boolean
  detail: string
  metrics?: Record<string, unknown>
}

export interface LiveProbeResult {
  name: string
  url: string
  ok: boolean
  httpStatus: number | null
  latencyMs: number
  parsedCount?: number
  idempotentZeroDiff?: boolean
  note?: string
  error?: string
  sample?: Record<string, unknown>
}

export interface ScenarioResult {
  id: string
  title: string
  consumer: string
  status: 'PASS' | 'FAIL'
  durationMs: number
  checks: CheckResult[]
  metrics: Record<string, unknown>
  liveProbes?: LiveProbeResult[]
}

export interface SuiteSummary {
  totalScenarios: number
  passedScenarios: number
  failedScenarios: number
  totalChecks: number
  passedChecks: number
  failedChecks: number
  liveProbesTotal: number
  liveProbesOk: number
  durationMs: number
}

export interface SuiteReport {
  suite: string
  version: string
  mode: VerifyMode
  generatedAt: string
  cortanaUrl?: string
  summary: SuiteSummary
  scenarios: ScenarioResult[]
}

export function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10
}

export function makeCheck(
  name: string,
  passed: boolean,
  detail: string,
  metrics?: Record<string, unknown>,
): CheckResult {
  return {
    name,
    passed: Boolean(passed),
    detail,
    ...(metrics ? { metrics } : {}),
  }
}

export interface ReadOnlyFetchResult {
  ok: boolean
  status: number | null
  latencyMs: number
  contentType: string | null
  text: string
  error?: string
}

/**
 * Strictly read-only HTTP GET helper for `--live` public endpoint probes.
 * Never throws; always returns exact HTTP status, latency, and any transport/format quirk.
 */
export async function safeLiveGet(
  url: string,
  opts: {
    headers?: Record<string, string>
    timeoutMs?: number
  } = {},
): Promise<ReadOnlyFetchResult> {
  const start = performance.now()
  const timeoutMs = opts.timeoutMs ?? 12_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, application/xml, text/xml, text/csv, text/html, */*;q=0.8',
        'User-Agent': 'StreamE2EVerifier/1.0 (+https://github.com/JaggerH/stream)',
        ...(opts.headers ?? {}),
      },
      redirect: 'follow',
      signal: controller.signal,
    })
    const text = await res.text()
    return {
      ok: res.ok,
      status: res.status,
      latencyMs: roundMs(performance.now() - start),
      contentType: res.headers.get('content-type'),
      text,
    }
  } catch (err) {
    return {
      ok: false,
      status: null,
      latencyMs: roundMs(performance.now() - start),
      contentType: null,
      text: '',
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Lightweight RSS 2.0 / Atom XML item extractor for live feed verification
 * (avoids introducing new runtime dependencies).
 */
export interface ParsedFeedItem {
  title: string
  link: string
  published?: string
}

function stripCdata(raw: string): string {
  return raw
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim()
}

export function parseRssOrAtomFeed(xml: string): ParsedFeedItem[] {
  const items: ParsedFeedItem[] = []
  const rssItemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let m: RegExpExecArray | null
  while ((m = rssItemRe.exec(xml)) !== null) {
    const block = m[1]
    const title = stripCdata(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')
    const link = stripCdata(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '')
    const published = stripCdata(
      block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ??
        block.match(/<dc:date\b[^>]*>([\s\S]*?)<\/dc:date>/i)?.[1] ??
        '',
    )
    if (title || link) {
      items.push({ title, link, ...(published ? { published } : {}) })
    }
  }
  if (items.length > 0) return items

  const atomEntryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  while ((m = atomEntryRe.exec(xml)) !== null) {
    const block = m[1]
    const title = stripCdata(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')
    const linkHref =
      block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)?.[1] ??
      block.match(/<link\b[^>]*href=["']([^"']+)["']/i)?.[1] ??
      ''
    const published = stripCdata(
      block.match(/<published\b[^>]*>([\s\S]*?)<\/published>/i)?.[1] ??
        block.match(/<updated\b[^>]*>([\s\S]*?)<\/updated>/i)?.[1] ??
        '',
    )
    if (title || linkHref) {
      items.push({ title, link: stripCdata(linkHref), ...(published ? { published } : {}) })
    }
  }
  return items
}

import { safeFetchResponseDetailed, type SafeFetchOutcome } from '../../src/adapters/safe-fetch.ts'
import type { Adapter, AdapterFetchResult, SourceExecutionContext } from '../../src/adapters/types.ts'
import type { SourceManifest } from '../../src/manifest/types.ts'
import { parseFeed } from './parse.ts'

export const DEFAULT_FEED_TIMEOUT_MS = 20_000
export const MAX_FEED_TIMEOUT_MS = 60_000
export const DEFAULT_FEED_MAX_BYTES = 20_000_000
export const MAX_FEED_MAX_BYTES = 50_000_000
export const DEFAULT_FEED_RETRY_DELAY_MS = 1_500
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504])
export const FEED_ACCEPT_HEADER =
  'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8'

export type FeedFetchResponseFn = (
  url: string,
  opts?: {
    maxBytes?: number
    timeoutMs?: number
    signal?: AbortSignal
    userAgent?: string
    headers?: Record<string, string>
  },
) => Promise<SafeFetchOutcome>

export interface FeedAdapterOptions {
  timeoutMs?: number
  maxBytes?: number
  retryDelayMs?: number
  fetchResponse?: FeedFetchResponseFn
}

export interface FeedFetchOptions {
  userAgent?: string
  signal?: AbortSignal
  timeoutMs?: number
  maxBytes?: number
}

const BARE_SEC_FORM_TITLE_RE =
  /^(?:Form\s+)?(3(?:\/A)?|4(?:\/A)?|5(?:\/A)?|6-K(?:\/A)?|8-K(?:\/A)?|10-K(?:\/A)?|10-Q(?:\/A)?|13F-HR(?:\/A)?|13D(?:\/A)?|13G(?:\/A)?|S-1(?:\/A)?|20-F(?:\/A)?|D(?:\/A)?|SC\s+13[DG](?:\/A)?)(?:\s*[-–:]\s*|\s*$)(.*)$/i

const RAW_EDGAR_URL_RE = /https?:\/\/(?:www\.)?sec\.gov\/Archives\/edgar\/\S+/i
const EDGAR_ACCESSION_RE = /\b\d{10}-\d{2}-\d{6}\b/
const GENERIC_FEED_TITLES = new Set(['edgar', 'sec', 'sec filings', 'latest filings', 'filings', 'edgar filings'])

function stripHtmlSimple(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Extract a clean company/filer name from an SEC EDGAR feed-level `<title>` (e.g. `ACME CORP (0001046179) (Filer)`). */
export function extractSecFilerName(feedTitle: string | undefined): string | undefined {
  if (!feedTitle) return undefined
  let cleaned = stripHtmlSimple(feedTitle)
  // Strip trailing parentheticals like `(Filer)`, `(Issuer)`, `(Reporting)`, `(0001046179)`, `(CIK 0001046179)`
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned
      .replace(/\s*\((?:filer|issuer|reporting|subject|cik\s*\d+|\d{6,10})\)\s*$/i, '')
      .replace(/\s*[-–|]\s*(?:latest\s+filings?|sec\s+filings?|edgar\s+filings?|filings?)\s*$/i, '')
      .trim()
  }
  if (!cleaned || cleaned.length < 2) return undefined
  if (GENERIC_FEED_TITLES.has(cleaned.toLowerCase())) return undefined
  return cleaned
}

function isRawEdgarBoilerplate(description: string | undefined): boolean {
  if (!description) return false
  const plain = stripHtmlSimple(description)
  if (!plain) return true
  const hasEdgarMarker =
    RAW_EDGAR_URL_RE.test(plain) ||
    EDGAR_ACCESSION_RE.test(plain) ||
    /\bacc[- ]?no\s*:/i.test(plain)
  if (!hasEdgarMarker) return false
  // Strip standard EDGAR boilerplate tokens (AccNo, Filed, Size, URL, dates, accession numbers)
  // and check if meaningful narrative text remains.
  const residual = plain
    .replace(RAW_EDGAR_URL_RE, ' ')
    .replace(EDGAR_ACCESSION_RE, ' ')
    .replace(/\b(?:filed|acc[- ]?no|size|film\s*no|act|file\s*no|cik|items?)\s*[:：]\s*[^\s,;|]+/gi, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:kb|mb|bytes?)\b/gi, ' ')
    .replace(/[\s\-–—|:;,./()[\]]+/g, ' ')
    .trim()
  return residual.length < 30
}

function extractIsoDateFromText(pubDate: string | undefined, description: string | undefined): string | undefined {
  if (pubDate) {
    const direct = /(?:^|[^\d])(20\d{2}-\d{2}-\d{2})(?:[^\d]|$)/.exec(pubDate)
    if (direct) return direct[1]
    const ms = Date.parse(pubDate)
    if (Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10)
  }
  if (description) {
    const match = /(?:^|[^\d])(20\d{2}-\d{2}-\d{2})(?:[^\d]|$)/.exec(description)
    if (match) return match[1]
  }
  return undefined
}

/**
 * Enrich bare SEC EDGAR Atom/RSS entries with the feed-level filer name (`[FilerName] <title>`)
 * and synthesize a clean human-readable summary when the raw description is EDGAR accession/URL boilerplate.
 */
export function enrichSecFeedEntry(
  entry: { title?: string; description?: string; pubDate?: string },
  feedTitle: string | undefined,
): { title?: string; description?: string } {
  const rawTitle = entry.title?.trim()
  const rawDesc = entry.description
  if (!rawTitle) {
    return {
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(rawDesc !== undefined ? { description: rawDesc } : {}),
    }
  }

  const formMatch = BARE_SEC_FORM_TITLE_RE.exec(rawTitle)
  const filerName = extractSecFilerName(feedTitle)
  let enrichedTitle = rawTitle
  let enrichedDesc = rawDesc

  if (formMatch) {
    const formCode = formMatch[1]!.toUpperCase().replace(/\s+/g, ' ')
    const formDesc = formMatch[2]?.replace(/\s+/g, ' ').trim() ?? ''
    if (filerName && !rawTitle.toLowerCase().includes(filerName.toLowerCase())) {
      enrichedTitle = `[${filerName}] ${rawTitle}`
    }
    if (!rawDesc || isRawEdgarBoilerplate(rawDesc)) {
      const dateStr = extractIsoDateFromText(entry.pubDate, rawDesc)
      const subject = filerName ?? 'Issuer'
      const descPart = formDesc ? ` (${formDesc})` : ''
      const datePart = dateStr ? ` on ${dateStr}` : ''
      enrichedDesc = `${subject} submitted SEC Form ${formCode}${descPart}${datePart}.`
    }
  } else if (rawDesc && isRawEdgarBoilerplate(rawDesc)) {
    const dateStr = extractIsoDateFromText(entry.pubDate, rawDesc)
    const subject = filerName ?? 'Issuer'
    const datePart = dateStr ? ` on ${dateStr}` : ''
    enrichedDesc = `${subject} filed regulatory disclosure "${rawTitle}"${datePart}.`
  }

  return {
    title: enrichedTitle,
    ...(enrichedDesc !== undefined ? { description: enrichedDesc } : {}),
  }
}

/**
 * `feed` adapter — subscribe to an RSS 2.0 / Atom feed URL directly: the server fetches
 * and parses the feed document itself. No browser, no extension, no device — an ordinary
 * outbound HTTP GET through the same SSRF/caller guard every server-side fetch uses
 * (`safeFetchResponse`, the transport of read_url's gate).
 *
 * Each entry is one item whose identity is the FEED's own per-entry guid/id (parse.ts), so
 * a feed that publishes a new entry yields exactly one new item on the next harvest.
 *
 * The fetcher is INJECTED with this same module function as the default; tests inject to
 * serve fixture documents and to observe the guard without a real network.
 */
export class FeedAdapter implements Adapter {
  readonly id = 'feed'
  private readonly fetchDoc: (url: string, opts?: FeedFetchOptions) => Promise<string>

  constructor(
    fetchDoc?: (url: string, opts?: FeedFetchOptions) => Promise<string>,
    opts: FeedAdapterOptions = {},
  ) {
    this.fetchDoc = fetchDoc ?? ((url, fetchOpts) => defaultFetchDoc(url, { ...opts, ...fetchOpts }))
  }

  async init(_env: Record<string, string>): Promise<void> {}

  async fetch(
    params: Record<string, unknown>,
    _manifest: SourceManifest,
    ctx?: SourceExecutionContext,
  ): Promise<AdapterFetchResult> {
    const url = String(params.url ?? '').trim()
    if (!url) throw new Error('[feed] fetch needs a `url` param (the RSS/Atom feed address)')
    const rawUserAgent = params.user_agent ?? params.userAgent
    const userAgent =
      typeof rawUserAgent === 'string' && rawUserAgent.trim() ? rawUserAgent.trim() : undefined
    const rawLimit = params.limit !== undefined && params.limit !== null ? Number(params.limit) : undefined
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined
    const rawTimeoutMs = params.timeout_ms ?? params.timeoutMs
    const parsedTimeoutMs = rawTimeoutMs !== undefined && rawTimeoutMs !== null ? Number(rawTimeoutMs) : undefined
    const timeoutMs =
      parsedTimeoutMs !== undefined && Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0
        ? Math.min(Math.floor(parsedTimeoutMs), MAX_FEED_TIMEOUT_MS)
        : undefined
    const rawMaxBytes = params.max_bytes ?? params.maxBytes
    const parsedMaxBytes = rawMaxBytes !== undefined && rawMaxBytes !== null ? Number(rawMaxBytes) : undefined
    const maxBytes =
      parsedMaxBytes !== undefined && Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0
        ? Math.min(Math.floor(parsedMaxBytes), MAX_FEED_MAX_BYTES)
        : undefined
    const fetchOpts: FeedFetchOptions = {
      ...(userAgent ? { userAgent } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }
    const xml =
      Object.keys(fetchOpts).length > 0 ? await this.fetchDoc(url, fetchOpts) : await this.fetchDoc(url)
    const parsed = parseFeed(xml, limit !== undefined ? { limit } : undefined)
    if (parsed.items.length === 0) {
      // A document that parses to nothing is almost always not a feed (an HTML page, an
      // error page) — say so instead of emitting a silent empty timeline.
      throw new Error(`[feed] ${url}: no RSS <item> or Atom <entry> found — is this a feed URL?`)
    }
    return {
      items: parsed.items.map((e) => {
        const enriched = enrichSecFeedEntry(e, parsed.title)
        return {
          guid: e.guid,
          ...(e.link ? { link: e.link } : {}),
          ...(enriched.title ? { title: enriched.title } : {}),
          ...(enriched.description ? { description: enriched.description } : {}),
          ...(e.pubDate ? { pubDate: e.pubDate } : {}),
          ...(e.author ? { author: e.author } : {}),
          ...(e.comments ? { comments: e.comments } : {}),
          // Podcast audio — the generic normalizer (src/content/normalize.ts) reads exactly this
          // RSSHub shape: an `audio/*` enclosure becomes `archetype:'audio'` + a playable media
          // track, `itunes_duration` is parsed to `duration_s`, and `extract` then routes to `stt`
          // with no special-casing. Show notes ride along as `description`.
          ...(e.enclosure
            ? {
                enclosure_url: e.enclosure.url,
                ...(e.enclosure.type ? { enclosure_type: e.enclosure.type } : {}),
                ...(e.enclosure.length != null ? { enclosure_length: e.enclosure.length } : {}),
              }
            : {}),
          ...(e.itunesDuration ? { itunes_duration: e.itunesDuration } : {}),
          ...(e.itunesImage ? { itunes_item_image: e.itunesImage } : {}),
        }
      }),
      // 报 feed 的频道名，订阅时流名自动填好（scheduler → backfillLabel）；空不报。
      title: parsed.title?.trim() || undefined,
    }
  }
}

function raceWithSignal<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  p.catch(() => {})
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

/** Stream-read a response body with a hard byte ceiling and abort signal (guards chunked feeds
 *  with no Content-Length against unbounded memory/latency). */
export async function readBoundedText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('aborted')
  }
  if (!res.body) {
    const text = await raceWithSignal(res.text(), signal)
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`response exceeded ${maxBytes} bytes`)
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}) }
  if (signal) {
    if (signal.aborted) {
      onAbort()
      throw signal.reason ?? new Error('aborted')
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    for (;;) {
      const { done, value } = await raceWithSignal(reader.read(), signal)
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          void reader.cancel().catch(() => {})
          throw new Error(`response exceeded ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(merged)
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isRetryableBodyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown }
  if (rec.code === 'ETIMEDOUT') return true
  if (rec.cause && typeof rec.cause === 'object' && (rec.cause as { code?: unknown }).code === 'ETIMEDOUT') return true
  if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return true
  if (typeof rec.message === 'string' && /\b(?:ETIMEDOUT|AbortError|TimeoutError|timed?\s*out)\b/i.test(rec.message)) {
    return true
  }
  return false
}

interface FeedFetchAttemptFailure {
  retryable: boolean
  error: Error
}

async function fetchFeedOnce(
  url: string,
  opts: {
    timeoutMs: number
    maxBytes: number
    userAgent?: string
    signal?: AbortSignal
    fetchResponse: FeedFetchResponseFn
  },
): Promise<{ ok: true; text: string } | { ok: false; failure: FeedFetchAttemptFailure }> {
  const { timeoutMs, maxBytes, fetchResponse } = opts
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => {
    controller.abort(opts.signal?.reason ?? new Error('aborted'))
  }
  if (opts.signal?.aborted) {
    return {
      ok: false,
      failure: { retryable: false, error: new Error(`[feed] ${url}: fetch failed (aborted)`) },
    }
  }
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()
  try {
    const outcome = await fetchResponse(url, {
      maxBytes,
      timeoutMs,
      signal: controller.signal,
      ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
      headers: { Accept: FEED_ACCEPT_HEADER },
    })
    if (!outcome.ok) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          failure: { retryable: false, error: new Error(`[feed] ${url}: fetch failed (aborted)`) },
        }
      }
      if (timedOut || outcome.reason === 'timeout') {
        return {
          ok: false,
          failure: {
            retryable: true,
            error: new Error(`[feed] ${url}: fetch failed (timeout after ${timeoutMs}ms)`),
          },
        }
      }
      if (outcome.reason === 'http_error') {
        const status = outcome.status ?? 0
        return {
          ok: false,
          failure: {
            retryable: RETRYABLE_HTTP_STATUSES.has(status),
            error: new Error(`[feed] ${url}: fetch failed (HTTP ${status})`),
          },
        }
      }
      if (outcome.reason === 'too_large') {
        return {
          ok: false,
          failure: {
            retryable: false,
            error: new Error(`[feed] ${url}: fetch failed (response exceeded ${maxBytes} bytes)`),
          },
        }
      }
      if (outcome.reason === 'network_error' && isRetryableBodyError(outcome.error)) {
        return {
          ok: false,
          failure: {
            retryable: true,
            error: new Error(
              `[feed] ${url}: fetch failed (${outcome.error instanceof Error ? outcome.error.message : String(outcome.code ?? 'timeout')})`,
            ),
          },
        }
      }
      return {
        ok: false,
        failure: {
          retryable: false,
          error: new Error(`[feed] ${url}: fetch failed (not public http(s), timeout, or non-2xx)`),
        },
      }
    }
    try {
      const text = await readBoundedText(outcome.response, maxBytes, controller.signal)
      return { ok: true, text }
    } catch (e) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          failure: { retryable: false, error: new Error(`[feed] ${url}: fetch failed (aborted)`) },
        }
      }
      if (timedOut || isRetryableBodyError(e)) {
        return {
          ok: false,
          failure: {
            retryable: true,
            error: new Error(
              timedOut
                ? `[feed] ${url}: fetch failed (body read timeout after ${timeoutMs}ms)`
                : `[feed] ${url}: fetch failed (${e instanceof Error ? e.message : String(e)})`,
            ),
          },
        }
      }
      return {
        ok: false,
        failure: {
          retryable: false,
          error: new Error(`[feed] ${url}: fetch failed (${e instanceof Error ? e.message : String(e)})`),
        },
      }
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onCallerAbort)
  }
}

/** Default transport: the shared guarded server-side fetch (SSRF baseline + the caller
 *  fetch guard when active), with a single combined deadline covering headers + streaming body
 *  read, a strict byte cap even for chunked transfer encoding, RSS/Atom Accept header, optional
 *  per-source User-Agent / timeout_ms / max_bytes overrides, and 1 automatic backoff retry on
 *  transient timeout (`AbortError` / `ETIMEDOUT`) or HTTP 429 / 502 / 503 / 504. */
const defaultFetchDoc = async (
  url: string,
  opts: FeedAdapterOptions & FeedFetchOptions = {},
): Promise<string> => {
  const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_FEED_TIMEOUT_MS, MAX_FEED_TIMEOUT_MS)
  const maxBytes = Math.min(opts.maxBytes ?? DEFAULT_FEED_MAX_BYTES, MAX_FEED_MAX_BYTES)
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_FEED_RETRY_DELAY_MS
  const fetchResponse = opts.fetchResponse ?? safeFetchResponseDetailed

  const first = await fetchFeedOnce(url, {
    timeoutMs,
    maxBytes,
    userAgent: opts.userAgent,
    signal: opts.signal,
    fetchResponse,
  })
  if (first.ok) return first.text
  if (!first.failure.retryable || opts.signal?.aborted) {
    throw first.failure.error
  }

  try {
    await sleepWithSignal(retryDelayMs, opts.signal)
  } catch {
    throw new Error(`[feed] ${url}: fetch failed (aborted)`)
  }

  const second = await fetchFeedOnce(url, {
    timeoutMs,
    maxBytes,
    userAgent: opts.userAgent,
    signal: opts.signal,
    fetchResponse,
  })
  if (second.ok) return second.text
  throw second.failure.error
}

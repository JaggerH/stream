import { safeFetchResponse } from '../../src/adapters/safe-fetch.ts'
import type { Adapter, AdapterFetchResult, SourceExecutionContext } from '../../src/adapters/types.ts'
import type { SourceManifest } from '../../src/manifest/types.ts'
import { parseFeed } from './parse.ts'

export const DEFAULT_FEED_TIMEOUT_MS = 15_000
export const DEFAULT_FEED_MAX_BYTES = 5_000_000
export const FEED_ACCEPT_HEADER =
  'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8'

export interface FeedAdapterOptions {
  timeoutMs?: number
  maxBytes?: number
}

export interface FeedFetchOptions {
  userAgent?: string
  signal?: AbortSignal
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
    const fetchOpts: FeedFetchOptions = {
      ...(userAgent ? { userAgent } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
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
      items: parsed.items.map((e) => ({
        guid: e.guid,
        ...(e.link ? { link: e.link } : {}),
        ...(e.title ? { title: e.title } : {}),
        ...(e.description ? { description: e.description } : {}),
        ...(e.pubDate ? { pubDate: e.pubDate } : {}),
        ...(e.author ? { author: e.author } : {}),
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
      })),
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

/** Default transport: the shared guarded server-side fetch (SSRF baseline + the caller
 *  fetch guard when active), with a single combined deadline covering headers + streaming body
 *  read, a strict byte cap even for chunked transfer encoding, RSS/Atom Accept header, and
 *  optional per-source User-Agent override. */
const defaultFetchDoc = async (
  url: string,
  opts: FeedAdapterOptions & FeedFetchOptions = {},
): Promise<string> => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FEED_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? DEFAULT_FEED_MAX_BYTES
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => {
    controller.abort(opts.signal?.reason ?? new Error('aborted'))
  }
  if (opts.signal?.aborted) {
    throw new Error(`[feed] ${url}: fetch failed (aborted)`)
  }
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()
  try {
    const res = await safeFetchResponse(url, {
      maxBytes,
      timeoutMs,
      signal: controller.signal,
      ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
      headers: { Accept: FEED_ACCEPT_HEADER },
    })
    if (!res) {
      if (timedOut) {
        throw new Error(`[feed] ${url}: fetch failed (timeout after ${timeoutMs}ms)`)
      }
      if (opts.signal?.aborted) {
        throw new Error(`[feed] ${url}: fetch failed (aborted)`)
      }
      throw new Error(`[feed] ${url}: fetch failed (not public http(s), timeout, or non-2xx)`)
    }
    try {
      return await readBoundedText(res, maxBytes, controller.signal)
    } catch (e) {
      if (timedOut) {
        throw new Error(`[feed] ${url}: fetch failed (body read timeout after ${timeoutMs}ms)`)
      }
      if (opts.signal?.aborted) {
        throw new Error(`[feed] ${url}: fetch failed (aborted)`)
      }
      throw new Error(`[feed] ${url}: fetch failed (${e instanceof Error ? e.message : String(e)})`)
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onCallerAbort)
  }
}

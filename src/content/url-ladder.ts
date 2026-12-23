/**
 * Unified Anti-Rot URL-Reader Plugin Ladder (`UrlReaderLadder`).
 *
 * Executes matching active URL-reader plugins in ascending cost tier (`0 → 1 → 2 → 3`),
 * validates output through `guardArticleText`, caches successful reads in a bounded TTL
 * LRU cache, and enforces circuit-breaker + exponential backoff + 7-day auto-park via
 * `UrlPluginHealthStore`.
 *
 * Zero site-specific logic or platform names live in this module.
 */
import Database from 'better-sqlite3'
import { fetchArticleText } from './article-text.ts'
import { ARTICLE_DECLINE_HINT } from './article/article-fetch-dep.ts'
import { guardArticleText } from './boilerplate-guard.ts'
import { ArticleCache } from './extract.ts'
import {
  UrlPluginHealthStore,
  type UrlPluginHealthOptions,
  type UrlPluginHealthRecord,
} from './url-plugin-health.ts'
import {
  pluginMatchesUrl,
  type UrlReaderPlugin,
  type UrlReaderPluginContext,
  type UrlReaderResult,
  type UrlReaderTier,
} from './url-plugin.ts'

export const DEFAULT_LADDER_TIMEOUT_MS = 10_000
export const DEFAULT_TIER0_CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24h
export const DEFAULT_MAX_CACHE_ENTRIES = 500

export type UrlLadderAttemptStatus =
  | 'hit'
  | 'cache_hit'
  | 'skipped_open'
  | 'skipped_parked'
  | 'skipped_half_open'
  | 'declined'
  | 'rejected_guard'
  | 'error'
  | 'timeout'

export interface UrlLadderAttempt {
  pluginId: string
  tier: UrlReaderTier
  status: UrlLadderAttemptStatus
  durationMs: number
  reason?: string
}

export interface UrlLadderReadOptions {
  /** Bypass the in-memory TTL cache for this call. */
  noCache?: boolean
  /** Caller-supplied cancellation signal. */
  signal?: AbortSignal
  /** Extra plugin options (e.g. thread/reply expansion flags). */
  pluginOptions?: Record<string, unknown>
}

export interface UrlLadderReadOutcome {
  ok: boolean
  url: string
  pluginId: string | null
  tier: UrlReaderTier | null
  cached: boolean
  result: UrlReaderResult | null
  hint?: string
  attempts: UrlLadderAttempt[]
}

export type BrowserFallbackFn = (
  url: string,
  ctx: UrlReaderPluginContext,
) => Promise<UrlReaderResult | null>

export interface UrlReaderLadderOptions {
  /** Registered URL-reader plugins (any tier; sorted by ascending `tier`). */
  plugins?: UrlReaderPlugin[]
  /** Optional persistent SQLite-backed health store. Defaults to an internal `:memory:` store. */
  healthStore?: UrlPluginHealthStore
  /** Options used when creating the default internal health store. */
  healthOptions?: UrlPluginHealthOptions
  /** Outbound fetch injected into plugins (defaults to `globalThis.fetch`). */
  fetch?: typeof fetch
  /** Injectable wall-clock (epoch ms) for deterministic cache TTL and timing tests. */
  now?: () => number
  /** Default per-plugin timeout in milliseconds (default 10s). */
  defaultTimeoutMs?: number
  /** Default cache TTL for Tier-0 plugins in milliseconds (default 24h). */
  defaultCacheTtlMs?: number
  /** Maximum cached entries held in memory (default 500). */
  maxCacheEntries?: number
  /** Optional built-in Tier-1 static HTML fallback plugin. */
  staticHtmlFallback?: UrlReaderPlugin | null
  /** Optional Tier-2 browser fallback hook or plugin (e.g. `any-use`). */
  browserFallback?: BrowserFallbackFn | UrlReaderPlugin | null
  /** Optional diagnostic logger. */
  log?: (msg: string) => void
}

interface CacheEntry {
  result: UrlReaderResult
  expiresAt: number
}

const HTTP_URL_RE = /^https?:\/\//i

/**
 * Create the built-in Tier-1 static HTML reader plugin backed by `fetchArticleText`
 * (`safeFetchText` + `extractArticleFromHtml` + `guardArticleText`).
 *
 * `trackHealth` defaults to `false` because Tier-1 hits arbitrary hosts across the open web;
 * unrelated paywalled pages should decline cleanly without parking the generic reader.
 */
export function createStaticHtmlReaderPlugin(opts?: {
  articleCache?: Pick<ArticleCache, 'extract'>
  readFn?: (
    url: string,
  ) => Promise<{ text?: string; title?: string; published?: string; hint?: string } | null>
  id?: string
}): UrlReaderPlugin {
  let cache = opts?.articleCache
  const getCache = (): Pick<ArticleCache, 'extract'> => {
    if (!cache) cache = new ArticleCache()
    return cache
  }
  return {
    id: opts?.id ?? 'builtin-static-html',
    name: 'Built-in Static HTML Reader',
    tier: 1,
    urlPatterns: [HTTP_URL_RE],
    cacheTtlMs: 0,
    trackHealth: false,
    // `fetchArticleText` already runs `guardArticleText`, and custom `readFn` may return short test fixtures.
    skipBoilerplateGuard: Boolean(opts?.readFn),
    read: async (url) => {
      const got: { text?: string; title?: string; published?: string; hint?: string } | null = opts?.readFn
        ? await opts.readFn(url)
        : await fetchArticleText(url, getCache())
      if (!got) return null
      const text = got.text?.trim() ?? ''
      if (!text) {
        return { text: '', ...(got.hint ? { hint: got.hint } : {}) }
      }
      return {
        text,
        ...(got.title ? { title: got.title } : {}),
        ...(got.published ? { publishedAt: got.published } : {}),
        ...(got.hint ? { hint: got.hint } : {}),
      }
    },
  }
}

function wrapBrowserFallback(fallback: BrowserFallbackFn | UrlReaderPlugin): UrlReaderPlugin {
  if (typeof fallback === 'function') {
    return {
      id: 'browser-fallback',
      name: 'Browser Fallback',
      tier: 2,
      urlPatterns: [HTTP_URL_RE],
      cacheTtlMs: 0,
      trackHealth: false,
      read: fallback,
    }
  }
  return fallback
}

function stableOptionsKey(options?: Record<string, unknown>): string {
  if (!options) return ''
  const entries = Object.entries(options)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return ''
  try {
    return JSON.stringify(Object.fromEntries(entries))
  } catch {
    return ''
  }
}

class PluginTimeoutError extends Error {
  constructor(pluginId: string, timeoutMs: number) {
    super(`Plugin "${pluginId}" timed out after ${timeoutMs}ms`)
    this.name = 'PluginTimeoutError'
  }
}

async function runWithTimeout<T>(
  pluginId: string,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason)
      reject(new Error(`Plugin "${pluginId}" aborted by caller`))
      return
    }
    if (callerSignal) {
      onCallerAbort = () => {
        controller.abort(callerSignal.reason)
        reject(new Error(`Plugin "${pluginId}" aborted by caller`))
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        controller.abort(new PluginTimeoutError(pluginId, timeoutMs))
        reject(new PluginTimeoutError(pluginId, timeoutMs))
      }, timeoutMs)
      timer.unref?.()
    }
  })

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
  }
}

export class UrlReaderLadder {
  readonly health: UrlPluginHealthStore
  private readonly ownDb: Database.Database | null
  private readonly plugins: UrlReaderPlugin[] = []
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly defaultTimeoutMs: number
  private readonly defaultCacheTtlMs: number
  private readonly maxCacheEntries: number
  private readonly cache = new Map<string, CacheEntry>()
  private readonly log?: (msg: string) => void

  constructor(opts: UrlReaderLadderOptions = {}) {
    this.now = opts.now ?? Date.now
    this.fetchImpl = opts.fetch ?? globalThis.fetch
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_LADDER_TIMEOUT_MS
    this.defaultCacheTtlMs = opts.defaultCacheTtlMs ?? DEFAULT_TIER0_CACHE_TTL_MS
    this.maxCacheEntries = Math.max(1, opts.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES)
    this.log = opts.log

    if (opts.healthStore) {
      this.health = opts.healthStore
      this.ownDb = null
    } else {
      this.ownDb = new Database(':memory:')
      this.health = new UrlPluginHealthStore(this.ownDb, {
        now: this.now,
        ...(opts.healthOptions ?? {}),
      })
    }

    for (const plugin of opts.plugins ?? []) {
      this.register(plugin)
    }
    if (opts.staticHtmlFallback) {
      this.register(opts.staticHtmlFallback)
    }
    if (opts.browserFallback) {
      this.register(wrapBrowserFallback(opts.browserFallback))
    }
  }

  /** Register a URL-reader plugin into the ladder (sorted stably by ascending tier). */
  register(plugin: UrlReaderPlugin): void {
    const idx = this.plugins.findIndex((p) => p.id === plugin.id)
    if (idx >= 0) {
      this.plugins[idx] = plugin
    } else {
      this.plugins.push(plugin)
    }
    if (plugin.trackHealth !== false) {
      this.health.ensureRegistered({
        pluginId: plugin.id,
        tier: plugin.tier,
        canaryUrl: plugin.canaryUrl ?? null,
      })
    }
  }

  /** List registered plugins in ascending tier order. */
  listPlugins(): UrlReaderPlugin[] {
    return this.plugins
      .map((plugin, index) => ({ plugin, index }))
      .sort((a, b) => a.plugin.tier - b.plugin.tier || a.index - b.index)
      .map((entry) => entry.plugin)
  }

  /** Clear the in-memory bounded read cache. */
  clearCache(): void {
    this.cache.clear()
  }

  /** Close the internal `:memory:` SQLite handle if this ladder created one. */
  close(): void {
    if (this.ownDb) {
      try {
        this.ownDb.close()
      } catch {
        /* already closed */
      }
    }
  }

  private effectiveCacheTtlMs(plugin: UrlReaderPlugin): number {
    if (plugin.cacheTtlMs !== undefined) return Math.max(0, plugin.cacheTtlMs)
    return plugin.tier === 0 ? this.defaultCacheTtlMs : 0
  }

  private cacheKey(pluginId: string, url: string, options?: Record<string, unknown>): string {
    const optKey = stableOptionsKey(options)
    return optKey ? `${pluginId}\0${url}\0${optKey}` : `${pluginId}\0${url}`
  }

  private cacheGet(key: string): UrlReaderResult | null {
    const entry = this.cache.get(key)
    if (!entry) return null
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key)
      return null
    }
    // Refresh LRU recency.
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry.result
  }

  private cacheSet(key: string, result: UrlReaderResult, ttlMs: number): void {
    if (ttlMs <= 0) return
    if (this.cache.has(key)) {
      this.cache.delete(key)
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
    this.cache.set(key, { result, expiresAt: this.now() + ttlMs })
  }

  /**
   * Read a URL by executing matching active plugins in ascending tier order (`0 → 1 → 2 → 3`).
   * Automatically skips open/parked plugins in 0ms and falls through on errors, timeouts,
   * empty payloads, or boilerplate-guard rejections.
   */
  async read(url: string, options: UrlLadderReadOptions = {}): Promise<UrlLadderReadOutcome> {
    const matching = this.listPlugins().filter((plugin) => pluginMatchesUrl(plugin, url))
    const attempts: UrlLadderAttempt[] = []
    let declineHint: string | undefined

    for (const plugin of matching) {
      const tracked = plugin.trackHealth !== false
      let acquiredState: 'healthy' | 'half_open' = 'healthy'

      if (tracked) {
        const decision = this.health.tryAcquire(plugin.id)
        if (!decision.allowed) {
          const status: UrlLadderAttemptStatus =
            decision.state === 'parked'
              ? 'skipped_parked'
              : decision.state === 'half_open'
                ? 'skipped_half_open'
                : 'skipped_open'
          attempts.push({
            pluginId: plugin.id,
            tier: plugin.tier,
            status,
            durationMs: 0,
            ...(decision.parkReason
              ? { reason: decision.parkReason }
              : decision.retryAfterMs !== undefined
                ? { reason: `circuit open (retry in ${decision.retryAfterMs}ms)` }
                : {}),
          })
          continue
        }
        acquiredState = decision.state === 'half_open' ? 'half_open' : 'healthy'
      }

      const ttlMs = this.effectiveCacheTtlMs(plugin)
      const cKey = this.cacheKey(plugin.id, url, options.pluginOptions)
      // Bypass cache on half_open probes so recovery is verified against the real upstream.
      if (!options.noCache && ttlMs > 0 && acquiredState === 'healthy') {
        const cached = this.cacheGet(cKey)
        if (cached) {
          attempts.push({
            pluginId: plugin.id,
            tier: plugin.tier,
            status: 'cache_hit',
            durationMs: 0,
          })
          return {
            ok: true,
            url,
            pluginId: plugin.id,
            tier: plugin.tier,
            cached: true,
            result: cached,
            attempts,
          }
        }
      }

      const startedAt = this.now()
      const timeoutMs = plugin.timeoutMs ?? this.defaultTimeoutMs

      let raw: UrlReaderResult | null
      try {
        raw = await runWithTimeout(plugin.id, timeoutMs, options.signal, (signal) =>
          plugin.read(url, {
            fetch: this.fetchImpl,
            signal,
            ...(options.pluginOptions ? { options: options.pluginOptions } : {}),
          }),
        )
      } catch (err) {
        const durationMs = Math.max(0, this.now() - startedAt)
        const isTimeout = err instanceof PluginTimeoutError
        const reason = err instanceof Error ? err.message : String(err)
        if (tracked) {
          this.health.recordFailure(plugin.id, reason, {
            tier: plugin.tier,
            canaryUrl: plugin.canaryUrl,
          })
        }
        attempts.push({
          pluginId: plugin.id,
          tier: plugin.tier,
          status: isTimeout ? 'timeout' : 'error',
          durationMs,
          reason,
        })
        this.log?.(`[url-ladder] ${plugin.id} (tier ${plugin.tier}) ${isTimeout ? 'timeout' : 'error'}: ${reason}`)
        continue
      }

      const durationMs = Math.max(0, this.now() - startedAt)

      if (!raw || !raw.text?.trim()) {
        if (raw?.hint && !declineHint) declineHint = raw.hint
        const reason = raw?.hint ?? 'empty response body'
        if (tracked) {
          this.health.recordFailure(plugin.id, reason, {
            tier: plugin.tier,
            canaryUrl: plugin.canaryUrl,
          })
        }
        attempts.push({
          pluginId: plugin.id,
          tier: plugin.tier,
          status: 'declined',
          durationMs,
          reason,
        })
        continue
      }

      let finalResult: UrlReaderResult = raw
      if (!plugin.skipBoilerplateGuard) {
        const guarded = guardArticleText(raw.text)
        if (!guarded.ok || !guarded.text.trim()) {
          const reason = guarded.reason ?? 'boilerplate rejected'
          if (tracked) {
            this.health.recordFailure(plugin.id, reason, {
              tier: plugin.tier,
              canaryUrl: plugin.canaryUrl,
            })
          }
          attempts.push({
            pluginId: plugin.id,
            tier: plugin.tier,
            status: 'rejected_guard',
            durationMs,
            reason,
          })
          continue
        }
        finalResult = { ...raw, text: guarded.text }
      }

      if (tracked) {
        this.health.recordSuccess(plugin.id, {
          tier: plugin.tier,
          canaryUrl: plugin.canaryUrl,
        })
      }
      if (ttlMs > 0) {
        this.cacheSet(cKey, finalResult, ttlMs)
      }
      attempts.push({
        pluginId: plugin.id,
        tier: plugin.tier,
        status: 'hit',
        durationMs,
      })
      return {
        ok: true,
        url,
        pluginId: plugin.id,
        tier: plugin.tier,
        cached: false,
        result: finalResult,
        attempts,
      }
    }

    return {
      ok: false,
      url,
      pluginId: null,
      tier: null,
      cached: false,
      result: null,
      hint: declineHint ?? ARTICLE_DECLINE_HINT,
      attempts,
    }
  }

  /**
   * Unpark a plugin and optionally probe its declared `canaryUrl` to confirm recovery.
   * When `probeCanary` is true and the plugin declares a `canaryUrl`, the plugin is only
   * restored to `healthy` if the canary read succeeds and passes `guardArticleText`.
   */
  async unparkPlugin(
    pluginId: string,
    opts?: { probeCanary?: boolean },
  ): Promise<{ restored: boolean; health: UrlPluginHealthRecord | null; error?: string }> {
    const plugin = this.plugins.find((p) => p.id === pluginId)
    if (opts?.probeCanary && plugin?.canaryUrl) {
      const timeoutMs = plugin.timeoutMs ?? this.defaultTimeoutMs
      try {
        const raw = await runWithTimeout(plugin.id, timeoutMs, undefined, (signal) =>
          plugin.read(plugin.canaryUrl!, { fetch: this.fetchImpl, signal }),
        )
        if (!raw || !raw.text?.trim()) {
          return {
            restored: false,
            health: this.health.getHealth(pluginId),
            error: 'canary returned empty body',
          }
        }
        if (!plugin.skipBoilerplateGuard) {
          const guarded = guardArticleText(raw.text)
          if (!guarded.ok) {
            return {
              restored: false,
              health: this.health.getHealth(pluginId),
              error: guarded.reason ?? 'canary rejected by boilerplate guard',
            }
          }
        }
        const health = this.health.recordSuccess(pluginId, {
          tier: plugin.tier,
          canaryUrl: plugin.canaryUrl,
        })
        return { restored: true, health }
      } catch (err) {
        return {
          restored: false,
          health: this.health.getHealth(pluginId),
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    const health = this.health.unpark(pluginId)
    return { restored: health !== null, health }
  }
}

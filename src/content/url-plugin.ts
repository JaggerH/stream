/**
 * Unified URL-Reader Plugin Contract.
 *
 * External URL-reading accelerators live under `packages/<name>/` and implement
 * `UrlReaderPlugin`. Core code in `src/` never hardcodes site-specific scrapers
 * or per-site fallback rules; it only orchestrates matching plugins in ascending
 * cost-tier order (`0 → 1 → 2 → 3`) with unified health gating and auto-parking.
 */

/**
 * Cost / latency tier of a URL-reader plugin:
 * - `0`: Keyless structured API or public mirror (fast, zero-cost, read-only)
 * - `1`: Local static HTML extraction (Readability / Trafilatura + boilerplate guard)
 * - `2`: Local browser automation fallback (e.g. `any-use`)
 * - `3`: Opt-in paid cloud extractor
 */
export type UrlReaderTier = 0 | 1 | 2 | 3

export type UrlPluginHealthState = 'healthy' | 'open' | 'half_open' | 'parked'

export interface UrlReaderMetrics {
  views?: number
  likes?: number
  reposts?: number
  replies?: number
  bookmarks?: number
  quotes?: number
  [key: string]: number | undefined
}

export interface UrlReaderResult {
  /** Extracted clean Markdown or article text. */
  text: string
  /** Optional title extracted from the page or API payload. */
  title?: string
  /** Optional author display name or handle. */
  author?: string
  /** Optional ISO-8601 or YYYY-MM-DD publication timestamp. */
  publishedAt?: string
  /** Optional canonical URL reported by the upstream source. */
  canonicalUrl?: string
  /** Optional engagement / audience metrics. */
  metrics?: UrlReaderMetrics
  /** Optional community context note attached to the item. */
  communityNote?: string
  /** Whether the payload contained a long-form article body. */
  hasArticle?: boolean
  /** Optional human-readable decline hint (used when returning an empty decline). */
  hint?: string
  /** Optional arbitrary structured metadata. */
  meta?: Record<string, unknown>
}

export interface UrlReaderPluginContext {
  /** Outbound HTTP fetch provided by the host (packages must not call global fetch). */
  fetch: typeof fetch
  /** Optional AbortSignal tied to per-plugin timeout and caller cancellation. */
  signal?: AbortSignal
  /** Optional caller options (e.g. thread/reply expansion flags). */
  options?: Record<string, unknown>
}

export interface UrlReaderPlugin {
  /** Unique stable plugin identifier (e.g. package id). */
  id: string
  /** Human-readable display name. */
  name?: string
  /** Cost tier executed in ascending order (`0 → 1 → 2 → 3`). */
  tier: UrlReaderTier
  /** Declarative URL regular expressions matched against the target URL. */
  urlPatterns?: readonly RegExp[]
  /** Optional programmatic matcher. Takes precedence over `urlPatterns` when defined. */
  matches?: (url: string) => boolean
  /** Read-only canary URL used for health probes and unpark verification. */
  canaryUrl?: string
  /**
   * Cache TTL in milliseconds for successful reads.
   * Defaults to ladder's `defaultCacheTtlMs` for Tier-0 plugins; set `0` to disable caching.
   */
  cacheTtlMs?: number
  /** Per-call timeout in milliseconds (overrides ladder `defaultTimeoutMs`). */
  timeoutMs?: number
  /** Skip `guardArticleText` validation when `true` (default `false`: guarded). */
  skipBoilerplateGuard?: boolean
  /**
   * Whether failures and recoveries update `UrlPluginHealthStore` (circuit breaker + 7-day auto-park).
   * Defaults to `true` for registered plugins; generic multi-domain fallbacks may set `false`.
   */
  trackHealth?: boolean
  /** Read-only extraction entry point. Returning `null` or throwing falls through to the next tier. */
  read: (url: string, ctx: UrlReaderPluginContext) => Promise<UrlReaderResult | null>
}

export type UrlReaderPluginFactory = (opts?: { fetch?: typeof fetch }) => UrlReaderPlugin

/** Return true if a URL-reader plugin claims the given URL. */
export function pluginMatchesUrl(plugin: Pick<UrlReaderPlugin, 'matches' | 'urlPatterns'>, url: string): boolean {
  if (typeof plugin.matches === 'function') {
    return Boolean(plugin.matches(url))
  }
  if (Array.isArray(plugin.urlPatterns) && plugin.urlPatterns.length > 0) {
    return plugin.urlPatterns.some((pattern) => {
      // Reset lastIndex defensively in case a caller passed a global/sticky regex.
      pattern.lastIndex = 0
      return pattern.test(url)
    })
  }
  return true
}

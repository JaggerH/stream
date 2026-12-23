/**
 * Default URL-Reader Ladder factory.
 *
 * Loads built-in Tier-0 URL-reader plugins generically through `packages/index.ts`
 * (zero site or platform names in `src/`), attaches the built-in Tier-1 static HTML
 * fallback (`fetchArticleText` or caller-provided `readFn`), and optionally attaches
 * a Tier-2 browser fallback hook.
 */
import { createBuiltinUrlReaderPlugins } from '../../packages/index.ts'
import type { ArticleCache } from './extract.ts'
import {
  createStaticHtmlReaderPlugin,
  UrlReaderLadder,
  type BrowserFallbackFn,
  type UrlReaderLadderOptions,
} from './url-ladder.ts'
import type { UrlReaderPlugin } from './url-plugin.ts'

export interface DefaultUrlReaderLadderOptions
  extends Omit<UrlReaderLadderOptions, 'plugins' | 'staticHtmlFallback'> {
  /** Override Tier-0/custom plugins. When omitted, loads all built-in plugins from `packages/index.ts`. */
  plugins?: UrlReaderPlugin[]
  /** Optional shared ArticleCache for the Tier-1 static HTML fallback. */
  articleCache?: Pick<ArticleCache, 'extract'>
  /** Optional custom Tier-1 read function (e.g. `conversions.readUrl` or a test mock). */
  readFn?: (
    url: string,
  ) => Promise<{ text?: string; title?: string; published?: string; hint?: string } | null>
  /** Disable the built-in Tier-1 static HTML fallback (default true). */
  includeStaticHtmlFallback?: boolean
  /** Optional Tier-2 browser fallback hook (e.g. `any-use`). */
  browserFallback?: BrowserFallbackFn | UrlReaderPlugin | null
}

export function createDefaultUrlReaderLadder(
  opts: DefaultUrlReaderLadderOptions = {},
): UrlReaderLadder {
  const plugins =
    opts.plugins ??
    createBuiltinUrlReaderPlugins(opts.fetch ? { fetch: opts.fetch } : undefined)
  const staticHtmlFallback =
    opts.includeStaticHtmlFallback === false
      ? null
      : createStaticHtmlReaderPlugin({
          ...(opts.articleCache ? { articleCache: opts.articleCache } : {}),
          ...(opts.readFn ? { readFn: opts.readFn } : {}),
        })

  return new UrlReaderLadder({
    ...opts,
    plugins,
    staticHtmlFallback,
  })
}

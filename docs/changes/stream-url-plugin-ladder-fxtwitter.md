# Change Summary: Unified Anti-Rot URL-Reader Plugin Ladder + `packages/fxtwitter/`

## Summary

Implemented Stream's zero-hardcoding, anti-rot URL-reader plugin ladder (`UrlReaderLadder` + SQLite-persisted `UrlPluginHealthStore`) and shipped the first standard Tier-0 plugin package (`packages/fxtwitter/`), wired cleanly into `stream_read_url`, `conversions.readUrl`, `stream_source_health`, and `GET /api/v1/sources/health`.

## Changes

### 1. Unified URL-Reader Contract, Health Store & Ladder (`src/content/`)
- **`src/content/url-plugin.ts`**: Added `UrlReaderPlugin`, `UrlReaderTier` (`0 | 1 | 2 | 3`), `UrlReaderResult`, `UrlReaderPluginContext`, `UrlPluginHealthState`, and `pluginMatchesUrl`.
- **`src/content/url-plugin-health.ts`**: Added SQLite-persisted `UrlPluginHealthStore` (`url_plugin_health` table in `knowledge.db` with `:memory:` support and injectable `now` clock):
  - Opens circuit after `consecutiveFailures >= 3` (`0ms` skip while open).
  - Exponential cooldown progression `10m → 1h → 6h → 24h` with single-probe `half_open` recovery.
  - Automatic transition to `parked` after `>= 7 days` of continuous unrecovered failure (`parkedAt`, `parkReason`) plus `unpark()` recovery.
- **`src/content/url-ladder.ts`**: Added `UrlReaderLadder` executing matching active plugins in ascending tier order (`0 → 1 → 2 → 3`), validating outputs via `guardArticleText`, falling through on errors/timeouts/empty bodies/boilerplate stubs, serving a bounded LRU+TTL cache (default 24h for Tier 0), and providing `createStaticHtmlReaderPlugin` + `unparkPlugin(..., { probeCanary })`.
- **`src/content/default-url-ladder.ts`**: Added `createDefaultUrlReaderLadder` loading built-in Tier-0 plugins generically through `packages/index.ts` (zero site names in `src/**/*.ts`).

### 2. First Tier-0 Plugin Package (`packages/fxtwitter/`)
- Added self-contained code package `packages/fxtwitter/` (`package.json`, `plugin.ts`, `activate.ts`, `tsdown.config.ts`, `README.md`, `plugin.test.ts`):
  - Matches strictly verified single-post / status URLs (`x.com`, `twitter.com`, `fxtwitter.com`, `fixupx.com` → `/<user>/status/<id>`). Excludes broken profile timelines and 503 search endpoints.
  - Sends explicit custom `User-Agent: StreamMiddleware/1.0 (+https://github.com/JaggerH/stream)` on all read-only `GET` requests.
  - Calls `https://api.fxtwitter.com/2/status/<id>` (with injectable `fetchImpl` and `baseUrl` for self-hosted `FxEmbed`), plus optional `/2/thread/<id>` (`includeThread`) and `/2/conversation/<id>` (`includeReplies`).
  - Strictly validates `HTTP 200 && json.code === 200` and non-empty body; converts posts, note tweets, quote tweets, media descriptions, `community_note`, and full Draft.js X Article blocks (`article.content.blocks` + `entityMap`) into clean Markdown + normalized metadata (`title`, `author`, `publishedAt`, `canonicalUrl`, `metrics`, `communityNote`, `hasArticle`).
- Registered `fxtwitter` in `packages/index.ts` (`BUILTIN_ACTIVATIONS` and `BUILTIN_URL_READER_FACTORIES`) and extended `stream.code.urlReaders` in `src/packages/descriptor.ts`, `src/packages/activate.ts`, and `src/kernel/plugins/packages.ts`.

### 3. Middleware MCP & HTTP Wiring
- **`src/knowledge/index.ts`**: Attached `urlPluginHealth: UrlPluginHealthStore` to `KnowledgeMiddlewareStore` on the shared `knowledge.db` SQLite handle.
- **`src/mcp/v1-middleware-tools.ts`**: Wired `UrlReaderLadder` into `stream_read_url` (Tier 0 → Tier 1 → optional Tier 2 browser fallback) and surfaced `url_plugins` in `stream_source_health`.
- **`src/kernel/plugins/conversions.ts`** & **`src/mcp/mcp-extras.ts`** & **`src/kernel/plugins/agent.ts`**: Shared activated `urlReaders` and `urlLadder` across `conversions.readUrl` and MCP.
- **`src/http/middleware-routes.ts`**: Surfaced additive `urlPlugins` array in `GET /api/v1/sources/health` without changing existing fields.

## Verification

### Automated Checks
- `pnpm typecheck`: 0 errors.
- Unit, integration, and repo guard suites (all green):
  - `src/content/url-ladder.test.ts` (4 tests)
  - `packages/fxtwitter/plugin.test.ts` (5 tests)
  - `src/mcp/v1-middleware-tools.test.ts` (11 tests)
  - `src/http/middleware-routes.test.ts`
  - `src/no-facility-names.guard.test.ts` (106 tests)
  - `src/engine/no-process-env.guard.test.ts`
  - `src/no-bare-fetch-in-packages.guard.test.ts`
  - `src/packages/self-contained.guard.test.ts`
  - `src/packages/inventory.real.test.ts`
  - `src/plugins/loader.real.test.ts`
  - `src/replay/recipe-package.real.test.ts`
  - `scripts/bundle-code-packages.real.test.ts`
  - `scripts/opensource-export.test.ts`
  - `scripts/verify-e2e-suite.test.ts`

### Live Read-Only Smoke Test
Executed read-only verification via `createDefaultUrlReaderLadder()` + `packages/fxtwitter` (script run outside the repository and removed after execution):

| Target URL | Result | Tier / Plugin | Latency | Output |
| --- | --- | --- | --- | --- |
| `https://x.com/voidJan/status/2135702888450052593` | HTTP 200, `ok: true` | Tier 0 (`fxtwitter`) | `74 ms` (cold) / `0.06 ms` (cache hit) | `870` chars Markdown, `hasArticle: false`, full metrics (`views`, `likes`, `reposts`, `replies`, `bookmarks`, `quotes`) + embedded image |
| `https://x.com/pmarca/status/2114751107293749731` | HTTP 200, `ok: true` | Tier 0 (`fxtwitter`) | `20 ms` (cold) | `10,566` chars Markdown, `hasArticle: true`, title `"Replit and the dawn of the self-driving company"`, cover image + full Draft.js X Article blocks + metrics |

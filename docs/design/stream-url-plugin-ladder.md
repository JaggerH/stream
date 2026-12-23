# Stream Unified Anti-Rot URL-Reader Plugin Ladder

## Overview

`JaggerH/stream` must never hardcode site-specific scrapers or per-site fallback logic inside `src/`, and must never require manual babysitting when community or third-party upstream mirrors rot.

To achieve this, Stream defines a **4-tier cost ladder** (`UrlReaderLadder`) paired with a **SQLite-persisted anti-rot health state machine** (`UrlPluginHealthStore`) and a **self-contained package plugin contract** (`packages/<name>/`).

## 4-Tier Cost Ladder

Matching active plugins execute in strictly ascending cost tier (`0 → 1 → 2 → 3`):

| Tier | Role | Cost & Latency | Health Tracking | Example |
| --- | --- | --- | --- | --- |
| **Tier 0** | Keyless structured API / public mirror | Zero cost, `<100ms–500ms` | Full circuit breaker + 7d auto-park + 24h TTL cache | `packages/fxtwitter/` |
| **Tier 1** | Local static HTML extraction | Zero cost, local CPU (`safeFetchText` + Readability/Trafilatura + `guardArticleText`) | Generic open-web fallback (`trackHealth: false`) | Built-in static HTML reader |
| **Tier 2** | Local browser automation fallback | Local browser session (`any-use` hook) | Opt-in / generic fallback | Optional `browserFallback` hook |
| **Tier 3** | Opt-in paid cloud extractor | Paid API credits (disabled by default) | Full circuit breaker + 7d auto-park | Paid extraction plugins |

Every plugin result passes through `guardArticleText` (unless explicitly opted out) to reject empty bodies, Cloudflare/anti-bot error stubs, and navigation-only shells. Any exception, timeout, empty response, or guard rejection triggers transparent fallthrough to the next tier.

## Plugin Manifest & Code Contract

External URL-reading accelerators live exclusively under `packages/<name>/`:

- **Manifest (`package.json`)**: declares `stream.code.entry: "dist/index.js"` and `stream.code.urlReaders: ["<id>"]`.
- **Activation (`activate.ts`)**: returns `{ urlReaders: { [id]: createPlugin({ fetchImpl: ctx.fetch }) } }` and is registered in `packages/index.ts`.
- **Interface (`src/content/url-plugin.ts`)**:
  - `id`, `tier` (`0 | 1 | 2 | 3`)
  - `urlPatterns` and/or `matches(url)`
  - `canaryUrl` (read-only health probe URL)
  - `cacheTtlMs`, `timeoutMs`, `trackHealth`, `skipBoilerplateGuard`
  - `read(url, ctx) => Promise<UrlReaderResult | null>`
- **Strict isolation**:
  - Packages never call bare global `fetch` (`src/no-bare-fetch-in-packages.guard.test.ts`); outbound requests always go through `ctx.fetch` or injected `fetchImpl`.
  - Packages never read `process.env` (`src/engine/no-process-env.guard.test.ts`).
  - Packages never import runtime code from `src/` (`src/packages/self-contained.guard.test.ts`); only `import type` is permitted.
  - Core `src/**/*.ts` never hardcodes site/platform names (`src/no-facility-names.guard.test.ts`); built-in plugins are loaded generically through `packages/index.ts` or package activation.

## Anti-Rot Circuit Breaker & 7-Day Auto-Park State Machine

`UrlPluginHealthStore` persists per-plugin state in the shared `knowledge.db` SQLite table `url_plugin_health` (supporting `:memory:` and an injectable `now?: () => number` clock for deterministic tests).

```
  healthy ──(consecutiveFailures >= 3)──▶ open (0ms skip)
     ▲                                      │   ▲
     │                                      │   │ (probe fails,
     │ (1 probe succeeds)       (cooldown   │   │  next backoff:
     │                           expires)   ▼   │  10m → 1h → 6h → 24h)
     └──────────────────────────────── half_open ──(unrecovered >= 7d)──▶ parked (0ms skip)
                                                                              │
     ◀─────────────────────────── unpark() / canary recovery ─────────────────┘
```

1. **Failure Threshold**: `consecutiveFailures >= 3` (configurable) transitions `healthy → open`.
2. **0ms Skip & Exponential Backoff**: While `open` and `now < cooldownUntil`, `tryAcquire` returns immediately (`durationMs: 0`) with zero upstream traffic and zero error spam. Cooldown steps progress `10m → 1h → 6h → 24h`.
3. **Single-Probe Half-Open Recovery**: Once `cooldownUntil` elapses, one caller atomically transitions `open → half_open` (bypassing cache to test real upstream health). One successful read resets state to `healthy` and clears failure counters.
4. **7-Day Auto-Park**: If unrecovered failure spans `>= 7 days` (`autoParkAfterMs = 7 * 24 * 60 * 60 * 1000`, configurable), the plugin transitions to `parked` with `parkedAt` and `parkReason`. Parked plugins are excluded at `0ms` until restored via `unpark()` or `unparkPlugin(id, { probeCanary: true })`.
5. **Bounded TTL Cache**: Successful Tier-0 reads are cached in a bounded LRU+TTL map (default `24h`, `500` entries) keyed by `(pluginId, url, options)` so repeated reads never hammer upstream.

## Observability & Wiring

- **`stream_read_url` (`/api/mcp/v1`) and `conversions.readUrl`**: route automatically through `UrlReaderLadder`, returning structured metadata (`title`, `author`, `canonical_url`, `metrics`, `community_note`, `has_article`, `plugin_id`, `tier`, `cached`) on Tier-0 hits and transparently falling back to Tier 1 / Tier 2 on failure.
- **`GET /api/v1/sources/health`**: surfaces `data.urlPlugins` alongside `sources`, `metabolism`, and `sandbox` (and `url_plugins` in `stream_source_health` MCP) for zero-surprise operational visibility.

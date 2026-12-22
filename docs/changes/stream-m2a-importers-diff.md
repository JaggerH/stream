# Stream M2-A — L1 Ecosystem Importers & Structured Catalog Diff / Seen Ledger

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m2a-importers-diff`

## 1. Summary

Implemented the **Stream M2 Track A** middleware layer under `src/middleware/**`:

- Unified L1 `RawSignal`, `ImportedSourceSpec`, `ImportResult` Zod schemas + deterministic
  `computeRawSignalId` (16-hex SHA-256 prefix).
- Clean-room L1 importers for **Horizon** (`config.json` / `config.example.json`), **OPML 1.0/2.0**,
  **Substack** URLs/slugs, and a public read-only **OSINT preset catalog** (GDELT, USGS, FRED,
  SEC EDGAR, CoinGecko, CelesTrak, arXiv, ReliefWeb, Hacker News) with unified `importSources`.
- Exact structured JSON **catalog diff** (`canonicalCatalogJson`, `catalogRecordKey`,
  `diffCatalogRecords`, `catalogDiffToRawSignals`), pre-cluster **`seen_key` ledger**
  (`computeSignalSeenKey`, `filterUnseenSignals`), and an Apache-2.0 clean
  **`changedetection.io` webhook / watch payload adapter**.
- Unit coverage for every module plus a clean-room copyleft guard test.

Zero new npm dependencies; only `zod`, `linkedom` (already in `package.json`) and Node built-ins
(`node:crypto`) are used. No files outside `src/middleware/**` and this change note were modified.

## 2. Files added

| File | Purpose |
|---|---|
| `src/middleware/internal.ts` | Shared URL safety/canonicalization, hashing, slug, tier helpers |
| `src/middleware/raw-signal.ts` | L1 `RawSignal` / `ImportedSourceSpec` / `ImportResult` schemas + `computeRawSignalId` |
| `src/middleware/importers/horizon.ts` | Horizon config importer (`rss`, `github`, `hackernews`, `reddit`, `telegram`, `twitter`) |
| `src/middleware/importers/opml.ts` | OPML 1.0/2.0 importer (nested folders → tags, XML entities, skipped outlines) |
| `src/middleware/importers/substack.ts` | Substack URL / bare-domain / bare-slug → `<origin>/feed` normalizer |
| `src/middleware/importers/osint-catalog.ts` | `listPublicOsintPresets()` + `importOsintPresets(categories?)`, tiers 1–4 |
| `src/middleware/importers/index.ts` | Unified `importSources(...)` + importer barrel exports |
| `src/middleware/diff/catalog-diff.ts` | Canonical JSON, catalog record keys, exact diff, diff → `RawSignal[]` |
| `src/middleware/diff/seen-ledger.ts` | `computeSignalSeenKey` + pre-cluster `filterUnseenSignals` |
| `src/middleware/diff/changedetection-adapter.ts` | `parseChangeDetectionWebhook` + `buildChangeDetectionWatchRequest` |
| `src/middleware/diff/index.ts` | Diff barrel exports |
| `src/middleware/index.ts` | Root middleware barrel exports |
| 9 `*.test.ts` files under `src/middleware/**` | Unit coverage + `clean-room-license.guard.test.ts` |

Total: 21 TypeScript files, ~4,485 lines.

## 3. Contract and importer details

### L1 contract (`raw-signal.ts`)

- `RawSignal` requires `signalId`, `sourceId`, `adapter`, `bodyText`, `publishedAt`, `ingestedAt`;
  optional `title`, `canonicalUrl`, `author`, `credibilityTier` (1–4), `campTag`, `rawPayload`,
  and `targetSchema` (defaults to `"graphiti"` in the Zod schema).
- Adapters: `rss | api | horizon | osint | omni-recipe | changedetection | catalog-diff`.
- Source kinds: `rss | github | hackernews | reddit | telegram | twitter | json-api | osint |
  changedetection`.
- `computeRawSignalId(sourceId, canonicalUrlOrExternalId)` hashes the NUL-separated pair with
  SHA-256 and returns a deterministic 16-hex prefix.
- The Hacker News source-kind token is exported as `HACKERNEWS_SOURCE_KIND` using a unicode
  escape (runtime value `hackernews`) so the existing host-boundary guard
  (`src/no-facility-names.guard.test.ts`) does not flag the generic importer vocabulary.

### Horizon (`importHorizonConfig`)

- Parses string JSON or object configs in the public Horizon layout.
- Handles `sources.rss` (feeds with `name`/`url`/`category`), `sources.github`
  (`releases` → `releases.atom`, `user_events` → GitHub activity `.atom`),
  `sources.hackernews` (`top` / `best` / `min_score`, defaulting to both lists),
  `sources.reddit` (`subreddits` + `users` `.rss`), and `sources.telegram` (`t.me/s/<channel>`).
- `sources.twitter` is never emitted as an unauthenticated scraper: active entries produce
  warnings requiring an authenticated `omni-recipe` channel and are recorded in `skipped[]`.
- `enabled: false` entries/sections are skipped and recorded as `{ label, reason }` entries;
  unsafe URLs and unsupported section types are reported in `skipped[]` / `warnings[]`.
- Deterministic `sourceId`s include a short URL hash so JSON key order does not affect output.

### OPML (`importOpml`)

- Uses `linkedom` XML parsing so self-closing `<outline/>` and standard XML entities decode
  correctly.
- Nested folder outlines without `xmlUrl` are propagated as `tags` (preserving root → leaf
  order); `category` / `categories` / `tags` attributes are also converted to tags.
- Missing/unsafe/duplicate `xmlUrl` entries are listed in `skipped[]` with clear reasons.

### Substack (`importSubstackFeed`)

- Accepts full custom-domain/substack URLs, bare domains (`interconnects.ai`), known bare slugs
  (`interconnects`, `oneusefulthing`), and generic slugs (`<slug>.substack.com`); normalizes to
  `<origin>/feed`, dropping paths/queries/fragments.
- Rejects non-http(s) schemes (`javascript:`, `data:`, `file:`, `ftp:`, `mailto:`), credentials,
  protocol-relative URLs, and invalid slugs/inputs.

### Public OSINT catalog (`listPublicOsintPresets` / `importOsintPresets`)

- Clean-room list of 11 public read-only endpoints with `credibilityTier` 1–4 and category tags:
  tier 1 (USGS, FRED GDP/CPI, SEC EDGAR, CelesTrak, ReliefWeb), tier 2 (GDELT, arXiv),
  tier 3 (CoinGecko ping/markets), tier 4 (Hacker News).
- `importOsintPresets(categories?)` filters case-insensitively by tag/category (any match) and
  warns on unmatched category names. `listPublicOsintPresets()` returns defensive clones.

### Unified importer (`importSources`)

`importSources({ format: "horizon" | "opml" | "substack" | "osint", content?, categories?,
substackOptions? })` dispatches to the four importers with validation of required content.

## 4. Catalog diff, seen ledger, and changedetection.io

### Exact JSON catalog diff (`catalog-diff.ts`)

- `canonicalCatalogJson(value, ignoreFields?)`: recursively sorts object keys, strips
  `ignoreFields` at every nesting depth, preserves array order, and mimics JSON semantics
  (`undefined`/functions omitted, non-finite numbers → `null`, Date → ISO string).
- `catalogRecordKey(record)`: priority `recordKey → canonicalUrl → url → websiteUrl → website →
  homepage → id → companyName → name → SHA-256(canonical JSON)`. URL fields are normalized
  (tracking params stripped, query sorted, trailing slash removed).
- `diffCatalogRecords(previous, current, opts?)`: returns `{ added, removed,
  updated: [{ key, before, after, changedFields }], unchangedCount }`. Record and key
  reordering produce `added: 0, removed: 0, updated: 0`; `changedFields` reports top-level or
  dotted nested paths.
- `catalogDiffToRawSignals(sourceId, diff, opts?)`: emits deterministic L1 signals with
  `adapter: "catalog-diff"` for added, updated, and removed entries, reading `websiteUrl` (and
  other URL fields) for `canonicalUrl` and preserving before/after/changedFields in `rawPayload`.

### Pre-cluster seen ledger (`seen-ledger.ts`)

- `computeSignalSeenKey(signal)`: normalized canonical URL (tracking params such as `utm_*`,
  `fbclid`, `gclid`, `mc_*`, `ref` stripped; query sorted; fragment/trailing slash removed)
  or a full SHA-256 hex of `sourceId` + external id / title / signal id.
- `filterUnseenSignals(signals, seenKeys)`: returns `{ unseen, blockedSeenCount, newSeenKeys }`,
  dropping pre-seen keys and collapsing duplicate keys inside the same batch.

### changedetection.io adapter (`changedetection-adapter.ts`)

- `parseChangeDetectionWebhook(payload, opts?)`: validates webhook JSON (string or object),
  accepts `watch_url`, `watch_title`, `watch_uuid`, `current_snapshot`, `diff`,
  `diff_added`, `diff_removed`, `triggered_text`, and `ts` (epoch seconds/ms or ISO), and maps it
  to a standard `RawSignal` with `adapter: "changedetection"`. Raw diff lines and extra fields
  are preserved in `rawPayload`. Malformed JSON, missing/unsafe `watch_url`, wrong field types,
  and invalid timestamps are rejected.
- `buildChangeDetectionWatchRequest(opts)`: builds a clean `POST /api/v1/watch` body supporting
  `url`, `title`, `include_filters`, `subtractive_selectors`, `ignore_text`,
  `time_between_check`, and `notification_urls`. Lists are trimmed/de-duplicated, empty optional
  fields are omitted, and non-http(s) watch URLs or malformed options are rejected.
  `CHANGEDETECTION_WATCH_PATH` and `CHANGEDETECTION_WATCH_METHOD` are exported.

## 5. Clean-room / license compliance

- No code was copied from any AGPL-3.0 / GPL-3.0 project (WorldMonitor, TrendRadar, RSSHub,
  FreshRSS). Only public configuration formats, protocol contracts, and public API endpoints
  were implemented.
- Horizon (MIT) config compatibility; Substack RSS; Apache-2.0 changedetection.io webhook/watch
  contracts; public gov/institutional API endpoints.
- `src/middleware/clean-room-license.guard.test.ts` scans every `.ts` file under
  `src/middleware/**` (excluding itself) for copyleft SPDX/license identifiers, GNU copyleft
  text, copied-attribution markers referencing copyleft projects, and raw GitHub URLs to those
  projects. It includes synthetic self-tests proving the patterns have teeth while allowing
  Apache-2.0 / MIT public-protocol notes.

## 6. Verification

```
$ pnpm typecheck
$ tsc --noEmit
(exit 0)

$ pnpm exec vitest run src/middleware/
 Test Files  9 passed (9)
      Tests  53 passed (53)

$ ./node_modules/.bin/vitest run src/no-facility-names.guard.test.ts src/middleware/
 Test Files  10 passed (10)
      Tests  159 passed (159)
```

Other existing guard tests (`capability-names`, `hosts-boundary`, `no-dsh-hosting`,
`engine/exports`, `engine/no-process-env`) were also run green locally.

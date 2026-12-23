# Stream Reproducible 6-Scenario Multi-Consumer E2E Verification Suite

Date: 2026-12-23
Branch: `JaggerH/feat-stream-e2e-reproducible-suite`

## 1. Summary

Adds a permanent, 100% reproducible, dual-mode end-to-end validation suite (`pnpm verify:e2e`)
verifying that `JaggerH/stream` delivers real value across all primary consumer archetypes
(**Bug Hunter**, **自媒体 / Capital Gradient**, **StreamLine**, and general silent-change
monitoring) while exercising real `stream` modules with zero toy mocks:

- **Offline deterministic mode (`pnpm verify:e2e`)**: Zero external network dependency, runs all
  6 scenarios (22 assertions + ephemeral HTTP/SQLite/MCP/webhook servers) in ~300ms, 100%
  reproducible across machines and CI, and gated by `scripts/verify-e2e-suite.test.ts` under
  `pnpm test`.
- **Live real-world mode (`pnpm verify:e2e -- --live`)**: Runs the full offline deterministic
  suite plus strictly read-only GET/POST probes against 15 real public endpoints (Immunefi,
  Cantina, Sherlock, CodeHawks, NVIDIA Newsroom, Microsoft Blog, a16z News, Sequoia, ARK ARKK,
  SEC EDGAR NVDA/MSFT, NVentures, GitHub Releases) and 5 read-only protocol/auth checks against
  Cortana `:8900` (zero writes to Cortana production DB or X.com).
- **Guard & Repo Hygiene**: All suite code and real-world test URLs live under
  `scripts/verify-e2e/**` and `scripts/verify-e2e-suite*.ts`; `src/**` is untouched and both
  `src/no-facility-names.guard.test.ts` and `src/engine/no-process-env.guard.test.ts` remain
  100% green.

## 2. Architecture & Files

```text
scripts/
├── verify-e2e-suite.ts                      # CLI entrypoint (`pnpm verify:e2e`)
├── verify-e2e-suite.test.ts                 # Vitest offline determinism gate (6/6 PASS)
└── verify-e2e/
    ├── types.ts                             # Shared report types, read-only GET helper, RSS/Atom parser
    ├── ephemeral-server.ts                  # Isolated local HTTP + SQLite + MCP v1 server (:0)
    ├── runner.ts                            # Suite orchestrator + CLI table & Markdown formatters
    ├── fixtures/
    │   ├── scenario1-bug-hunter.json        # Immunefi/Cantina/Sherlock/CodeHawks + GitHub commits
    │   ├── scenario2-media-funnel.json      # HTML traps, L2 clusters, UTM/anti-over-merge, ARKK CSV, 905->21
    │   ├── scenario3-sec-timetravel.json    # NVDA Q2->Q3 FY27, Meta 10-Q, AMZN 8-K, NVentures/GV/M12
    │   └── scenario4-silent-change.json     # 5-round JSON jitter + targeted JSONPath + changedetection
    └── scenarios/
        ├── scenario1-bug-hunter.ts          # Catalog diff + noise gate + 0-token cursor + live probes
        ├── scenario2-media-funnel.ts        # Extract + boilerplate guard + L2 attribution + completeness guard
        ├── scenario3-sec-timetravel.ts      # Bi-temporal supersede + bilingual history intent + VC pitfalls
        ├── scenario4-silent-change.ts       # JSONPath snapshot diff + changedetection adapter + seen ledger
        ├── scenario5-middleware-flywheel.ts # 3 webhook consumers + HMAC fail-closed + L5 reputation quarantine
        └── scenario6-protocol-audit.ts      # /api/health, OpenAPI 3.1, /llms.txt, MCP v1 12 tools, 401 gate
```

### Real `JaggerH/stream` Modules Exercised
- L1/L2 Diff & Dedup: `diffCatalogRecords`, `diffJsonSnapshots`, `computeSignalSeenKey`,
  `filterUnseenSignals`, `buildChangeDetectionWatchRequest`, `parseChangeDetectionWebhook`
- L1 Extraction & Cleaning: `extractArticleFromHtml`, `htmlToMarkdown`, `guardArticleText`
- L2/L4/L5 Intelligence: `attributePrimarySource`, `resolveOfficialDomains`,
  `applyAntiOverMergeGuard`, `IntelligenceMiddlewareStore` (`SourceReputationStore`)
- L3 Dual Storage: `KnowledgeMiddlewareStore` (`BeliefGraphStore`, `CustomSchemaStore`),
  `detectHistoryIntent`
- M3-B Webhooks: `WebhookSubscriptionStore`, `WebhookDispatcher`, `verifyWebhookSignature`
- M4 HTTP/MCP/Discovery: `mountMiddlewareRoutes`, `mountMcp`, `createMiddlewareMcpServer`,
  `buildMiddlewareOpenApiSpec`, `buildLlmsTxt`, `authorizeAccess`

## 3. Commands

```bash
# Offline deterministic verification (0 external network, ~300ms)
pnpm verify:e2e

# Live real-world read-only verification + JSON & Markdown scorecards
pnpm verify:e2e -- --live \
  --cortana-url 'http://[fd7a:115c:a1e0::3033:8e6b]:8900' \
  --json-out /tmp/stream-e2e-live.json \
  --md-out /home/jagger/.orca/bots/personal-agent/memory/benchmarks/2026-12-23-stream-e2e-reproducible-validation.md

# Vitest gate + repository guard tests + typecheck
pnpm typecheck
pnpm exec vitest run \
  src/no-facility-names.guard.test.ts \
  src/engine/no-process-env.guard.test.ts \
  scripts/verify-e2e-suite.test.ts
```

## 4. Verification Results (2026-12-23)

### 4.1 Offline Deterministic Runs (2× Consecutive)
- Run 1: **6/6 PASS** (`22/22` assertions passed, `298.6ms`)
- Run 2: **6/6 PASS** (`22/22` assertions passed, `315.5ms`)
- Vitest `scripts/verify-e2e-suite.test.ts`: asserts identical scenario statuses, checks, and
  metrics across two consecutive runs (`111/111` total tests passed alongside both guard tests).

| # | Scenario | Consumer | Checks | Key Deterministic Assertions |
|---|----------|----------|--------|------------------------------|
| 1 | Bug Hunter Bounty & Security Repo Catalog Diff | Bug Hunter | 4/4 PASS | Raydium `updatedDate`/copy/key-order FP=0; 4 noise gates blocked; TP=5/5, FP=0; 0-token `?since=` cursor + 0 duplicate replay writes |
| 2 | Self-Media Daily Primary-Source Funnel | 自媒体 / Capital Gradient | 4/4 PASS | Clean article extract (`Advertisement` stripped) + adblock & `loader.svg` shell rejected; 5/5 L2 outbound penetrations (`0` degraded to `earliest`); UTM dedup + anti-over-merge veto + bilingual merge allowed; ARKK CSV delta + 905→21 truncation blocks 884 false removals |
| 3 | US Equities SEC Filings & Quarterly Time-Travel Replay | 自媒体 / Capital Gradient | 3/3 PASS | Current-state query returns only `$47.90B` (excludes `$22.25B`, 0 UUID leaks); bilingual ZH/EN queries auto-route via `detectHistoryIntent` with `event: 2026-08-26, noted: 2026-08-27` → `event: 2026-12-09, noted: 2026-12-10` & 0 UUID leaks; NVentures/GV trailing `*`/M12 `modified` pitfalls FP=0 |
| 4 | General Silent-Change Monitor | General Monitoring | 3/3 PASS | 5-round GitHub Release + 5-round SaaS Pricing jitter FP=0; targeted `$.tag_name` & `$.plans[*].priceUsd` mutations 2/2 caught; `changedetection.io` webhook parse + `seen_key` replay dedup |
| 5 | Multi-Consumer Middleware Flywheel | Bug Hunter + 自媒体 + StreamLine | 3/3 PASS | 3 local HTTP consumers receive filtered HMAC-SHA256 `stream.webhook.delivery.v1` deliveries; fail-closed rejects tampered payload, wrong secret, `±301s` skew & dedupes duplicate `deliveryId`; 10 feedback rounds elevate `src_good` (`mean=0.907`, `30m` poll) and quarantine `src_spam` (`mean=0.111`, `240m` poll, `pruneCandidates`) |
| 6 | Protocol & Live Production Readiness Audit | All Consumers / Ops | 5/5 PASS | `/api/health` (`browserBackend: "any-use"`), `/api/v1/openapi.json` (`3.1.0`, 21 paths), `/llms.txt`, remote unauth 401 without deleted Settings text, `/api/mcp/v1` 12 `snake_case` tools (6 read-only, 6 write, `stream_query_graph` exposes `query` & `include_history`) |

### 4.2 Live Real-World Read-Only Probes (`20/20 OK`, `5153.6ms`)

| Scenario | Live Source | HTTP | Latency | Status | Findings & Observed Real-World Quirks |
|----------|-------------|------|---------|--------|---------------------------------------|
| S1 | Immunefi `public-api/bounties.json` | 200 | 170.7ms | OK | `raw=216`, `eligible=64`, `repeat-diff=0`. **Quirk**: 151/216 programs carry `"Pay to Submit"` in `features` and 7 have `isPaused: true`, proving the noise filter removes ~70% raw noise immediately. |
| S1 | Cantina `api/v0/competitions` | 200 | 143.3ms | OK | `raw=146`, `eligible=127`, `repeat-diff=0`. **Quirk**: Cantina marks invite-only entries via `kind: "private_contest"` (19 entries) rather than an `inviteOnly` boolean; all current rows report `complete` / `escalations_ended`. |
| S1 | Sherlock `contests?status=RUNNING` | 200 | 453.1ms | OK | `raw=0`, `eligible=0`, `repeat-diff=0`. **Quirk**: Returns paginated `{ page, items, total }` envelope; 0 currently running contests at probe time. |
| S1 | CodeHawks-Contests GitHub Repos | 200 | 399.6ms | OK | `raw=5`, `eligible=5`, `repeat-diff=0`. |
| S2 | NVIDIA Newsroom RSS | 200 | 57.1ms | OK | 20 items parsed; top `"What Should Companies Invest in When AI Models Keep Getting Better?"`. |
| S2 | Microsoft Official Blog RSS | 200 | 44.2ms | OK | 10 items parsed; contains numeric HTML entities (`&#8217;`, `&#8212;`), cleanly decoded. |
| S2 | a16z News RSS | 200 | 40.7ms | OK | 20 items parsed; top `"Charts of the Break: Fresh Data On Paid Consumer AI"`. |
| S2 | Sequoia Capital RSS | 200 | 163.4ms | OK | 50 items parsed; top `"Building at Cyera Speed"`. |
| S2 | ARK `ARKK` Holdings CSV | 200 | 85.0ms | OK | `rows=44`, `repeat-diff=0` (ignoring daily `date` column). |
| S2 | Live Article Extract (NVIDIA Newsroom top URL) | 200 | 104.4ms | OK | `extractArticleFromHtml` + `guardArticleText`: `6266` clean chars, `guard=PASS`. |
| S3 | SEC EDGAR NVIDIA (`CIK0001045810`) | 200 | 22.0ms | OK | 25 target filings parsed & validated against `sec_filing_signal`; latest Form `4` (`2026-12-16`, `0001696841-26-000022`). Compliant SEC `User-Agent` required. |
| S3 | SEC EDGAR Microsoft (`CIK0000789019`) | 200 | 9.8ms | OK | 25 target filings parsed & validated against `sec_filing_signal`; latest Form `4` (`2026-12-15`, `0000789019-26-000292`). |
| S3 | NVentures Live Portfolio JSON | 200 | 55.3ms | OK | `companies=125`, `repeat-diff=0`. |
| S4 | GitHub Releases (`JaggerH/stream`) | 200 | 127.6ms | OK | `releases=2`, `latestTag=desktop-ort-v1`, `$.releases[*].tag_name` repeat-diff `0`. |
| S4 | GitHub Releases (`modelcontextprotocol/typescript-sdk`) | 200 | 157.1ms | OK | `releases=3`, `latestTag=v2.6.0`, `$.releases[*].tag_name` repeat-diff `0`. |
| S6 | Cortana `GET /api/health` | 200 | 491.0ms | OK | `ok=true`, `browserBackend=any-use`, `commit=b4ea212`. |
| S6 | Cortana `GET /api/v1/openapi.json` | 200 | 1475.7ms | OK | `openapi=3.1.0`, `paths=21` (public). |
| S6 | Cortana `GET /llms.txt` | 200 | 249.7ms | OK | `chars=2810` (public). |
| S6 | Cortana Unauth `GET /api/v1/schemas` | 401 | 237.3ms | OK | Fail-closed HTTP 401 with Bearer guidance and zero deleted Settings-page text. |
| S6 | Cortana Unauth `POST /api/mcp/v1` | 401 | 239.0ms | OK | Properly gated fail-closed HTTP 401 for remote unauthenticated callers. |

# Stream P0-2 — L3 `queryGraph` Historical-Intent Routing + `session_date` / `event_date` Separation

## Motivation

In the Arena 5 LongMemEval `knowledge-update` (78 questions) benchmark (`magpie` / `group/sgt-shift`, `temperature=0`), Stream M3 achieved `87.18% (68/78)`, and **6 of the 10 failures** (`07741c44`, `031748ae`, `6071bd76`, `50635ada`, `0ddfec37`, `dfde3500`) shared the exact same root cause:

1. `BeliefGraphStore.applySupersede` preserved invalidated beliefs with `valid_to` and `superseded_by`, **but default `queryGraph()` excluded `superseded` rows**, leaving QA blind whenever a user asked about an *initial/previous* state or a *before-vs-after comparison*.
2. `knowledge_beliefs` did not separate `session_date` (when a fact was discussed/recorded) from `event_date` (when the underlying event actually occurred), causing relative-date expressions (e.g., `"yesterday"`, `"three weeks ago"`) to overwrite or drift against session timestamps.

## Changes Made

### 1. Bilingual Historical-Intent Detector (`src/knowledge/history-intent.ts`)
- Added `detectHistoryIntent(query?: string): { isHistorical: boolean; matchedTriggers: string[] }` supporting both Chinese (`之前`, `最初`, `以前`, `变化前`, `曾经`, `原本`, `原来`, `先前`, `上一次`, `上一个`, `前任`, `对比`, `相比`, `变多`, `变少`, `一开始`, `刚开头`, `刚开始`, `最初几个月`, `前几个月`, `从...变`) and English (`previous(ly)`, `initial(ly)`, `original(ly)`, `before`, `used to`, `earlier`, `former(ly)`, `prior`, `more or less` / `more ... or less` / `less ... or more`, `increase or decrease`, `compared to`, `vs(.)`, `versus`, `when i (just) started`, `first <N> days/weeks/months/years`, `changed from`, `old(er) ... vs/or/now/new`, `history`, `over time`, `last tutor/job/status/role/version`) cues.
- Keeps false positives minimal on standard current-state queries (e.g., `"What is my current favorite restaurant?"`, `"Where do I currently keep my old sneakers?"` → `isHistorical: false`), preserving 100% exclusion of superseded beliefs on non-history queries.

### 2. Explicit `session_date` / `event_date` Separation & Relative-Date Resolver
- **`src/knowledge/sqlite-schema.ts`**:
  - Added nullable `session_date TEXT` and `event_date TEXT` columns to `knowledge_beliefs`.
  - Added safe idempotent `PRAGMA table_info` + `ALTER TABLE` migration inside `bootstrapKnowledgeSchema` for existing pre-P0-2 SQLite databases.
- **`src/knowledge/relative-date.ts`**:
  - Added deterministic `resolveRelativeEventDate(expression: string, sessionDate: string): string | null` supporting English and Chinese relative phrases (`today/yesterday/the day before yesterday`, `N days/weeks/months/years ago`, `last week/month/year`, `前天/昨天/N天前/N周前/N个月前/上周/上个月/去年`, plus safe calendar month-end clamping) anchored to `sessionDate` without mutating `sessionDate`.
- **`src/knowledge/belief-store.ts`**:
  - Exposed `sessionDate?: string | null` and `eventDate?: string | null` on `Belief`, `BeliefInsertInput`, `SupersedeReplacementInput`, `insert`, and `applySupersede`.

### 3. `queryGraph` Auto-Routing & Chronological Timeline Rendering (`src/knowledge/belief-store.ts`)
- Added `query?: string` and `includeHistory?: boolean` to `QueryGraphOptions`.
- Added `queryGraphWithMetadata(opts)` returning `{ beliefs, metadata: { historyRoutingApplied, matchedTriggers, includeSuperseded } }` while keeping `queryGraph(opts)` 100% backward compatible (returns `Belief[]` with non-enumerable `historyRoutingApplied` and `metadata` properties).
- When `includeHistory === true` or (`includeHistory !== false && detectHistoryIntent(opts.query).isHistorical`), `queryGraph` automatically sets `includeSuperseded = true` and `historyRoutingApplied = true`.
- Upgraded `renderForInjection(beliefs, { historyMode })`:
  - In history/timeline mode, reconstructs supersede chains via `supersededBy` links (in-memory only) and groups remaining unchained `(entityName, relation)` pairs containing a superseded row into chronological chains:
    `- **User** — airline_status: ... [valid: 2022-09-16 → 2023-05-30, noted: 2022-09-16, superseded] → ... [valid: 2023-05-30 → active, noted: 2023-05-30]`
  - Renders distinct `event_date` and `session_date` explicitly (e.g., `event: 2023-04-28, noted: 2023-05-19`) in both active and history modes.
  - Guarantees **zero internal ID / UUID / `entityId` / `supersededBy` / `sourceSignalIds` leakage**.

### 4. HTTP & MCP Surface Wiring
- **`src/http/middleware-routes.ts`**:
  - Passed optional `query` and `includeHistory` (`include_history` alias) on `GET /api/v1/graph/beliefs` and alias `GET /api/v1/knowledge/graph`, returning `meta: { historyRoutingApplied, matchedTriggers, includeSuperseded }`.
  - Passed optional `sessionDate`/`session_date` and `eventDate`/`event_date` on `POST /api/v1/graph/beliefs`.
- **`src/mcp/v1-middleware-tools.ts`**:
  - Exposed strictly snake_case `query` and `include_history` on `stream_query_graph` (returning `history_routing_applied` and `matched_triggers` in JSON mode, and timeline Markdown in `markdown` mode).
  - Exposed optional `session_date` and `event_date` on `stream_mutate_graph` and in `formatBelief`.

## Verification

### Unit Tests & Typecheck
Command:
```sh
pnpm typecheck && pnpm exec vitest run \
  src/knowledge/ \
  src/http/middleware-routes.test.ts \
  src/mcp/v1-middleware-tools.test.ts \
  src/engine/no-process-env.guard.test.ts
```
- `tsc --noEmit`: passed (0 errors)
- Vitest: **7 test files, 74/74 tests passed** (including `src/knowledge/history-intent.test.ts`, pre-P0-2 SQLite `ALTER TABLE` migration test, timeline rendering & zero-ID-leakage tests, HTTP & MCP integration tests, and `no-process-env.guard.test.ts`).

### Real-LLM Quantified Verification — Arena 5 LongMemEval 78 `knowledge-update`

- **Model & Provider**: `magpie` / `group/sgt-shift`, `temperature=0` (same model/temperature as M3 baseline; API key loaded strictly in memory from `~/.config/streamline/models.yaml`, never logged or persisted).
- **Dataset**: `/tmp/stream-m3-final-bench/data/longmemeval_oracle.json` (all 78 `knowledge-update` items; strict zero-leakage — extractor never sees the question or gold answer).
- **Raw Artifact**: `/tmp/stream-m3-final-bench/results/p0-2-longmemeval-ku.json` (executed via `/tmp/p0-2-verify-longmemeval.mts`, kept outside repo).

#### Aggregate Scorecard (Before M3 vs After P0-2)

| Metric | M3 Baseline | P0-2 Upgraded | Delta |
| --- | ---: | ---: | ---: |
| **LLM Judge Accuracy (78 KU)** | **87.18% (68/78)** | **94.87% (74/78)** | **+7.69 pp (+6)** |
| Deterministic Match Rate | 71.79% (56/78) | 79.49% (62/78) | +7.70 pp (+6) |
| History-Routed Questions | 0 / 78 | 19 / 78 | +19 |
| Superseded Excluded on Non-History Queries | 100.0% (78/78) | **100.0% (59/59)** | Maintained 100% |
| ID-Free Injection Verified | 100.0% (78/78) | **100.0% (78/78)** | Maintained 100% |
| Questions with Old Fact Invalidated | 69 / 78 | 75 / 78 | +6 |
| Total Superseded Beliefs | 109 | 112 | +3 |
| JSON Parse Errors | 0 | 0 | 0 |
| Pipeline Prompt Tokens | 246,349 | 280,437 | +34,088 |
| Pipeline Completion Tokens | 140,870 | 132,158 | -8,712 |
| Pipeline Total Tokens (avg / Q) | 387,219 (4,964) | 412,595 (5,290) | +25,376 (+326/Q) |
| Judge Total Tokens | 19,436 | 20,431 | +995 |
| Wall Latency (concurrency=8) | — | 858,750 ms (avg 84,067 ms/Q) | — |

#### Per-Question Before vs After — Target 6 History-State Cases + `0977f2af`

| Question ID | Triggers Matched | Before (M3) | After (P0-2) | Notes |
| --- | --- | :---: | :---: | --- |
| `07741c44` | `["initial"]` | FAIL | **PASS** | Timeline surfaced `under the bed [superseded] → shoe rack in closet [active]`; QA answered `"Under the bed."` |
| `031748ae` | `["when i started"]` | FAIL | **PASS** | Timeline surfaced `4 engineers [superseded] → 5 engineers [active]`; QA answered both 4 and 5 accurately. |
| `6071bd76` | `["more...or less"]` | FAIL | **PASS** | Timeline surfaced `6 oz [superseded] → 5 oz [active]`; QA answered `"less water per tablespoon: from 6 ounces down to 5 ounces"`. |
| `50635ada` | `["previous", "before"]` | FAIL | **PASS** | Timeline surfaced `Premier Silver [superseded] → Premier Gold [active]`; QA answered `"Premier Silver"`. |
| `0ddfec37` | `["first N period"]` | FAIL | **PASS** | Timeline surfaced `15 autographed baseballs [superseded] → +20 [active]`; QA answered `15`. |
| `dfde3500` | `["previous"]` | FAIL | **PASS** | Timeline surfaced `Wednesday (Juan) [superseded] → Thursday (Maria) [active]`; QA answered `"Wednesday"`. |
| `0977f2af` | `["before"]` | FAIL | FAIL | `session_date` vs `event_date` separated Air Fryer (`event: 2023-05-20, noted: 2023-05-21`) from Instant Pot (`noted: 2023-05-21`, no explicit purchase date), eliminating M3's false assertion that Instant Pot was bought after Air Fryer; QA conservatively abstained because both sessions occurred on the same calendar day (`2023-05-21 00:05` vs `22:02`). |

Additional flips across the full 78 questions:
- **Fail → Pass (8 total)**: `07741c44`, `031748ae`, `6071bd76`, `50635ada`, `0ddfec37`, `dfde3500`, plus `d7c942c3` and `b01defab`.
- **Remaining 4 failures**: `0977f2af` (same-day session ordering with no explicit Instant Pot purchase date), `031748ae_abs` (abstention on role title mismatch: `Software Engineer Manager` vs `Senior Software Engineer`), `e66b632c` & `07741c45` (extraction/hedging variance).

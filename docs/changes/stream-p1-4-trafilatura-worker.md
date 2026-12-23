# Stream P1-4 — Persistent Python Trafilatura Worker Pool

Date: 2026-12-23
Branch: `JaggerH/feat-stream-p1-4-trafilatura-worker`

## 1. Summary

Replaced per-URL Python subprocess spawning in `src/content/extract.ts` with a lazy, persistent
JSON-lines stdio worker pool (`src/content/trafilatura-worker.ts`).

In Arena 1 (`scrapinghub/article-extraction-benchmark`, 181 offline HTML pages), the previous
per-URL `spawn` hook hit exact `trafilatura 2.4.0` F1 (`0.9597`), but paid Python interpreter +
module import cold start on every URL (`450.8 ms` median, `82.5 s` cumulative extraction time).
With the persistent stdio worker, AEB 181 hits the exact same **`0.9597` F1** (`0/181` guard
false rejects, `0/181` fallbacks) at **`23.1 ms` median** (**19.5x faster** — close to pure-Node
Readability's `18.6 ms`), spawning **1** worker across all 181 pages and leaving **0** orphan
Python processes on `dispose()` or Node exit.

All changes stay strictly within `src/content/**` and this change note.

## 2. Files Added / Updated

| File | Change |
|---|---|
| `src/content/trafilatura-worker.ts` | New env-free persistent stdio JSON-lines worker (`TrafilaturaWorker`) and lazy bounded pool (`TrafilaturaWorkerPool`) with ready handshake, serialized single-flight queue + request ID correlation, `.unref()` idle auto-reap, per-request timeout recycling, bounded crash recovery, unavailable cooldown, and zero-orphan `dispose()` / exit hooks |
| `src/content/extract.ts` | Replaced per-URL `spawn` in `extractWithTrafilatura()` with the lazy persistent `TrafilaturaWorkerPool`; added `hybrid` mode (`STREAM_ARTICLE_EXTRACTOR=hybrid`), `disposeTrafilaturaWorker()`, and `getTrafilaturaWorkerStats()`; kept all `process.env` reads confined to `extract.ts` |
| `src/content/trafilatura-worker.test.ts` | New CI-safe unit tests (Node-based fake JSON-lines stdio worker, zero Python dependency) covering lazy startup, PID reuse across sequential/concurrent calls, idle auto-reap & respawn, per-request timeout & recovery, idle/mid-flight/bounded crash recovery, missing binary / import-error fallback, `.unref()` prompt exit with zero orphans, `dispose()`, and lazy `TrafilaturaWorkerPool` scaling |
| `src/content/extract.test.ts` | Updated opt-in Trafilatura tests for the persistent JSON-lines protocol; added coverage for lazy default Readability (no worker spawned), persistent PID reuse across URLs, missing binary fallback, and `hybrid` dual-tier routing |
| `docs/changes/stream-p1-4-trafilatura-worker.md` | This change record and quantified AEB 181 before/after scorecard |

## 3. Architecture & Protocol Details

### Persistent JSON-Lines Stdio Protocol (`src/content/trafilatura-worker.ts`)

- **Isolated protocol channel**: On startup, the embedded Python worker saves `sys.stdout` as
  `_proto_out` and redirects `sys.stdout = sys.stderr` so stray library prints/warnings can never
  corrupt JSON-lines framing. Recent `stderr` is captured in a bounded ring buffer for diagnostics.
- **Ready handshake**: After `import trafilatura`, the worker emits
  `{"ready":true,"pid":<pid>,"version":"<ver>"}`. On `ImportError`, it emits
  `{"ready":false,"error":"trafilatura_import_error",...}` and exits with code `3`, allowing Node
  to short-circuit into a cooldown (`unavailableCooldownMs`, default `30s`) and fall back to
  pure-Node Readability without futile respawn loops.
- **Serialized single-flight queue + request ID correlation**: Each worker executes one request at
  a time with monotonically increasing `id` (`{"id":N,"html":...,"url":...}` →
  `{"id":N,"ok":true,"pid":...,"result":...}`), preventing interleaved stdout across concurrent
  callers. Protocol desync or malformed frames immediately kill and recycle the worker.
- **Idle auto-reap & clean Node exit**: When idle, the worker unrefs its child process, stdio
  handles, and `idleTimeoutMs` timer (default `60_000 ms`) so Node / Vitest / CLI scripts exit
  immediately without hanging. A `process.on('exit')` hook synchronously kills any lingering child,
  and explicit `dispose()` keeps termination ref'd until every child closes cleanly.
- **Per-request timeout & crash recovery**:
  - `requestTimeoutMs` (default `10_000 ms`): kills a hung worker (`SIGKILL`), resolves the timed-out
    request to `null` (so callers fall back to Readability without re-hanging on the same HTML),
    and spawns a fresh worker for subsequent/queued requests.
  - Unexpected crash while idle or mid-flight: transparently respawns on the next request (or
    retries once mid-flight via `maxCrashRetries: 1`, strictly bounded so crashes never loop).
- **Env boundary compliance**: `src/content/trafilatura-worker.ts` never reads `process.env`;
  `src/content/extract.ts` (already listed in `src/engine/no-process-env.guard.test.ts`) translates
  optional env vars (`STREAM_ARTICLE_EXTRACTOR`, `STREAM_TRAFILATURA_PYTHON`,
  `STREAM_TRAFILATURA_WORKERS`, `STREAM_TRAFILATURA_IDLE_MS`, `STREAM_TRAFILATURA_TIMEOUT_MS`)
  into explicit constructor options.

### Dual-Tier Extraction Strategy (`src/content/extract.ts`)

- **`readability` (default)**: Pure-Node `@mozilla/readability` + `linkedom` (`0.9517` F1 / `18.6 ms`
  median). Never initializes or spawns Python (`getTrafilaturaWorkerStats() === null`).
- **`trafilatura`**: Uses the warm persistent Trafilatura worker first, only invoking Readability
  lazily for missing metadata fields or transparent fallback when Python/trafilatura is unavailable.
- **`hybrid`**: Runs pure-Node Readability first and only invokes the warm persistent Trafilatura
  worker when Readability returns empty, `< 60` words, or fails `guardArticleText`.

## 4. Quantified AEB 181 Benchmark Verification

Verified against all 181 offline HTML pages in `/tmp/stream-m3-final-bench/repos/aeb` using
`/tmp/stream-m3-final-bench/venv/bin/python` (`trafilatura 2.4.0`), unmodified `evaluate.py`
(`--n-bootstrap 1000`), and read-only verification script `/tmp/p1-4-verify-aeb181.mts` (not
committed).

### Before vs After Metrics (AEB 181 Pages)

| Metric | Pure-Node Readability (default) | Before — Per-URL Spawn Trafilatura | **After — P1-4 Persistent Worker** | Delta vs Per-URL Spawn |
|---|---:|---:|---:|---:|
| **F1** | 0.9517 ± 0.0047 | 0.9597 ± 0.0053 | **0.9597 ± 0.0049** | exact tie (`0.0000`) |
| **Precision** | 0.9179 ± 0.0079 | 0.9419 ± 0.0083 | **0.9419 ± 0.0076** | exact tie (`0.0000`) |
| **Recall** | 0.9880 ± 0.0029 | 0.9782 ± 0.0058 | **0.9782 ± 0.0055** | exact tie (`0.0000`) |
| **Exact Accuracy** | 0.1823 ± 0.0297 | 0.2928 ± 0.0335 | **0.2928 ± 0.0321** | exact tie (`0.0000`) |
| **Median Latency / page** | 18.62 ms | 450.77 ms | **23.12 ms** | **-94.9% (19.5x faster)** |
| **Mean Latency / page (all 181)** | 26.41 ms | 455.87 ms | **28.76 ms** | **-93.7% (15.8x faster)** |
| **Mean Latency / page (warm 180)** | — | — | **27.70 ms** | **16.5x faster** |
| **p95 Latency / page** | 65.91 ms | 607.01 ms | **68.48 ms** | **-88.7% (8.9x faster)** |
| **Cumulative Extraction Time** | 4,780 ms | 82,513 ms | **5,206 ms** (`5.39 s` wall) | **15.8x less total time** |
| **First-Page Cold Start** | — | ~451 ms | **219.35 ms** | paid once per worker |
| **Python Process Spawns** | 0 | 181 | **1** | **-99.4%** |
| **Guard False Rejects** | 0 / 181 | 0 / 181 | **0 / 181** | clean |
| **Empty / Fallbacks** | 0 / 0 | 0 / 0 | **0 / 0** | clean |
| **Orphan Python PIDs post-`dispose()`** | — | — | **0** | verified via `kill(pid, 0)` |

Acceptance bar check:
- AEB 181 F1 = `0.9597` (exact match with `trafilatura 2.4.0`, `0/181` guard false rejects) — **PASS**
- Median per-page latency `<= 40 ms` (`23.12 ms` actual) — **PASS**

## 5. Verification Commands

- `pnpm typecheck`: passed (0 errors)
- `pnpm exec vitest run src/content/ src/engine/no-process-env.guard.test.ts src/no-facility-names.guard.test.ts`: **24/24 test files passed, 317/317 tests passed** (10 new in `trafilatura-worker.test.ts`, 15 in `extract.test.ts`, 4 in `no-process-env.guard.test.ts`, 106 in `no-facility-names.guard.test.ts`, plus all remaining `src/content/` suites)
- `pnpm exec tsx /tmp/p1-4-verify-aeb181.mts`: passed (`F1 = 0.9597`, `median = 23.12 ms`, `mean = 28.76 ms`, `p95 = 68.48 ms`, `spawns = 1`, `orphanPidsAfterDispose = []`)

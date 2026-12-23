# Stream P0-1 — Built-in LLM Semantic Clustering & Batched Relevance Scoring (`src/intelligence/`)

Date: 2026-12-23
Branch: `JaggerH/feat-stream-p0-1-llm-cluster`

## 1. Summary

Promotes the external Arena 4 LLM semantic clustering + batched relevance scoring harness into
a first-class, configurable built-in module under `src/intelligence/llm-cluster.ts` (re-exported
from `src/intelligence/index.ts` and exposed on `IntelligenceMiddlewareStore`), while closing
the borderline over-merge exposed in Arena 4:

- **OpenAI-compatible client config** (`LlmClientConfig`): `{ baseUrl, apiKey?, model,
  temperature?, timeoutMs?, concurrency?, batchSize?, fetchImpl? }`. Zero new npm
  dependencies and zero `process.env` reads (`src/engine/no-process-env.guard.test.ts` clean).
- **Graceful deterministic fallback**: Omitting `llmConfig` / `apiKey`, or hitting HTTP/JSON/
  network/timeout failures (when `fallbackOnError !== false`), falls back cleanly without
  throwing (`mode: 'deterministic_fallback'` + explicit `fallbackReason`) while preserving
  exact-URL deduplication and heuristic relevance scoring.
- **Defense-in-depth anti-over-merge**:
  1. Hardened clustering prompt (`DEFAULT_CLUSTERING_SYSTEM_PROMPT`) explicitly requiring
     exact-same-event matching (including cross-lingual duplicates like EN/ZH `OpenWrt 25.12.7`)
     and strictly forbidding merging focused privacy/data-retention/policy/opinion/analysis
     stories with general release roundups or multi-model overviews.
  2. Post-LLM deterministic guardrail (`validateMergeGroup`, `applyAntiOverMergeGuard`,
     `classifySignalAngles`) that inspects every LLM-proposed merge group, splits incompatible
     pairs deterministically, and records transparent `vetoedMerges` telemetry.
- **Batched relevance & noise scoring** (`scoreClustersWithLlm`): configurable `batchSize`
  (default `10`) and `concurrency` (default `4`), `temperature: 0` by default, bounded worker
  pool, exact `llmCalls`, `promptTokens`, `completionTokens`, `totalTokens`, and `elapsedMs`
  accounting, plus L4 bridging multiplier application.
- **Unified pipeline helper** (`runIntelligenceLlmPipeline`): combines URL pre-dedup + LLM
  semantic clustering + anti-over-merge guardrail + L2 `attributePrimarySource` + L4
  `evaluateBridging` + batched LLM relevance scoring + descending ranking.

Strict file scope: only `src/intelligence/llm-cluster.ts`, `src/intelligence/llm-cluster.test.ts`,
`src/intelligence/index.ts`, and this change note were added/modified.

## 2. Module Surface (`src/intelligence/llm-cluster.ts`)

| Export | Purpose |
|---|---|
| `LlmClientConfig` | Explicit OpenAI-compatible client configuration (`baseUrl`, `apiKey?`, `model`, `temperature?`, `timeoutMs?`, `concurrency?`, `batchSize?`, `fetchImpl?`) |
| `clusterSignalsWithLlm(signals, opts?)` | Canonical-URL pre-folding + single-call multilingual semantic clustering + anti-over-merge guardrail + L2 attribution + L4 bridging |
| `validateMergeGroup(group)` | Pairwise anti-over-merge validation and deterministic subgroup partitioning with `vetoedMerges` |
| `applyAntiOverMergeGuard(groups)` | Batch guardrail pass over candidate signal groups |
| `classifySignalAngles(signal)` | Deterministic angle classifier (`focused_policy_controversy`, `focused_opinion_analysis`, `discussion_thread`, `broad_release_roundup`, `general_release`) |
| `scoreClustersWithLlm(clusters, opts?)` | Parallel batched relevance & noise scoring with concurrency cap, token/latency tracking, and per-batch fallback |
| `runIntelligenceLlmPipeline(signals, opts?)` | End-to-end clustering → guard → L2/L4 enrichment → batched scoring → ranked selection |
| `normalizeCanonicalUrl(rawUrl)` | Strips protocol, `www.`, trailing slashes, and tracking params (`utm_*`, `fbclid`, `gclid`, `ref`, etc.) while keeping content query IDs |

All symbols are re-exported from `src/intelligence/index.ts`, and `IntelligenceMiddlewareStore`
adds convenience pass-through methods (`clusterSignalsWithLlm`, `scoreClustersWithLlm`,
`runIntelligenceLlmPipeline`).

## 3. Anti-Over-Merge Guardrail Rules

Before checking angle rules, two safe merge exceptions apply:
1. **Exact normalized canonical URL match** (always merged).
2. **Near-identical normalized factual title** (exact normalized match with length ≥ 8, or
   stopword-filtered title token Jaccard ≥ 0.72).

Otherwise, any proposed pair `(left, right)` is vetoed and split if:
- `focused_policy_vs_release_roundup` / `focused_policy_vs_general_story`: exactly one signal
  is a focused privacy, data-retention, policy, legal, or controversy story (e.g., *"Claude
  Opus 5.6 requires data retention by default"*) while the other is a broad release roundup or
  general story. (Two cross-lingual reports of the *same* privacy controversy both carry
  `focused_policy_controversy` and remain eligible to merge.)
- `discussion_thread_vs_news`: exactly one signal is a community discussion thread (e.g.,
  `Ask HN:` / `Show HN:`).
- `focused_opinion_vs_release_roundup`: one signal is a focused opinion/deep-dive/critique/
  audit/benchmark-quote post and the other is a broad release roundup or general release.
- `broad_roundup_vs_single_aspect`: one signal is a broad multi-model roundup/overview/digest
  and the other is a distinct single-aspect story.

True cross-lingual same-event reports (e.g., EN *"OpenWrt 25.12.7 fixes critical vulnerability"*
+ ZH *"OpenWrt 发布 25.12.7，修复存在 13 年的 uhttpd 未登录 root 命令执行漏洞"*) carry none of
the conflicting framing tags and pass through cleanly.

## 4. Real-LLM Verification — Arena 4 Horizon 40-Item Pool

Executed via a read-only script (`/tmp/p0-1-verify.mts`, not committed) calling
`runIntelligenceLlmPipeline` directly on the exact 40-item Horizon default-source pool using
`magpie` (`group/sgt-shift`, `temperature: 0`, `batchSize: 10`, `concurrency: 4`, API key read
strictly in memory):

| Metric | Horizon Baseline | Prior External Harness | Built-in `src/intelligence/llm-cluster.ts` |
|---|---:|---:|---:|
| Input signals | 40 | 40 | 40 |
| URL-deduped before LLM | — | 1 (39 sent) | 1 (39 sent) |
| Final clusters | 39 | 37 (1 over-merge) | **38 (0 over-merges)** |
| EN/ZH OpenWrt 25.12.7 merged | No | Yes | **Yes** (`hackernews:story:51006467` + `telegram:zaihuapd:45939`, score `9.0`) |
| Claude 5.6 data-retention vs Simon Willison roundup | Separate | Over-merged (1 cluster) | **Separate (2 clusters: `7.0` vs `8.3`)** |
| Guard-vetoed merges (live run) | — | — | `0` (prompt prevented over-merge before guard; unit tests verify guard vetoes forced LLM over-merge) |
| Selected (`finalScore >= 7.0`) | — | 14 | 18 |
| Noise flagged | — | 17 | 16 |
| LLM calls | — | 5 (1 + 4) | **5 (1 cluster + 4 scoring)** |
| Prompt tokens | — | 11,165 | **11,792** (5,620 cluster + 6,172 scoring) |
| Completion tokens | — | 4,061 | **3,798** (10 cluster + 3,788 scoring) |
| Total tokens | 47,530 | 15,226 | **15,590** (**-67.2% vs Horizon**) |
| Wall latency | 50.0 s | 12.5 s | **34.61 s** (6.31 s cluster + 28.30 s scoring; **-30.8% vs Horizon**) |

Merged groups produced in the live run (2 total, 100% precision):
1. `llm_semantic`: `hackernews:story:51006467` + `telegram:zaihuapd:45939` (*OpenWrt 发布 25.12.7，修复存在 13 年的 uhttpd 未登录 root 命令执行漏洞*, `echoCount: 1`, `finalScore: 9.0`).
2. `canonical_url`: `github:event:30949763334` + `github:event:30941938481` (*torvalds pushed to torvalds/linux (master)*, `official_domain: github.com`, `echoCount: 1`, `finalScore: 2.0`, `isNoise: true`).

## 5. Verification

- `pnpm typecheck` — 0 errors.
- `pnpm exec vitest run src/intelligence/ src/engine/no-process-env.guard.test.ts` — 5 files, 94 tests passed (`llm-cluster.test.ts`: 16 tests covering omitted config, empty API key, HTTP 500, malformed JSON, strict `fallbackOnError: false`, EN/ZH OpenWrt merge, forced Claude 5.6 over-merge veto + telemetry, 3-way group splitting, same-angle privacy cross-lingual merge, Ask HN & benchmark quote vetoes, canonical URL override, bounded concurrency & exact token accounting, and end-to-end pipeline ranking).
- `pnpm exec vitest run src/no-facility-names.guard.test.ts` — 106 tests passed.

# Stream P0-3 — L2 `catalog-diff.ts` JSONPath Sub-Field Path Filtering

Date: 2026-12-23
Branch: `JaggerH/feat-stream-p0-3-catalog-jsonpath`

## 1. Summary

Closed the Arena 2 `changedetection.io` structured JSON boundary gap (`json_filter_unrelated_change`)
by adding a lightweight, zero-dependency, eval-free JSONPath engine under `src/middleware/diff/`
and integrating sub-field projection directly into `src/middleware/diff/catalog-diff.ts`.

All changes stay strictly within `src/middleware/**` and this change note; no external packages or
files outside the P0-3 boundary were modified.

## 2. Files Added / Updated

| File | Change |
|---|---|
| `src/middleware/diff/jsonpath.ts` | New pure-TS, zero-dependency, eval-free JSONPath parser & evaluator (`JsonPathError`, `normalizeJsonPath`, `parseJsonPath`, `evaluateJsonPath`, `extractJsonPathValue`, `projectByJsonPaths`) |
| `src/middleware/diff/jsonpath.test.ts` | Unit tests covering all JSONPath selectors, `json:` prefix normalization, filter expressions, prototype safety, cycle/DAG handling, projections, and invalid-expression errors |
| `src/middleware/diff/catalog-diff.ts` | Added optional `jsonPath` / `jsonPaths` to `CatalogDiffOptions`, projected matched records prior to canonical hashing/diffing, and added `diffJsonSnapshots(...)` convenience helper |
| `src/middleware/diff/catalog-diff.test.ts` | Added tests for all 5 Arena 2 structured JSON cases, multi-path + `ignoreFields` + key reordering, barrel re-exports, and fail-fast invalid path validation |
| `src/middleware/diff/index.ts` | Re-exported `./jsonpath.ts` (automatically surfaced by `src/middleware/index.ts`) |
| `docs/changes/stream-p0-3-catalog-jsonpath.md` | This change record and Arena 2 before/after scorecard |

## 3. Design Details

### Lightweight JSONPath Engine (`src/middleware/diff/jsonpath.ts`)

- **Prefix normalization**: Strips optional case-insensitive `json:` prefix (e.g., `json:$.platforms.android.variants[0].versionName` → `$.platforms.android.variants[0].versionName`).
- **Supported syntax**:
  - Root `$`
  - Dot property access `.foo`, `.foo-bar`, `._id`
  - Bracket quoted properties `['foo.bar']`, `["foo bar"]` (with escape & `\uXXXX` handling)
  - Positive & negative array indices `[0]`, `[-1]`
  - Wildcards `[*]` and `.*`
  - Array slices `[start:end:step]` (`[0:2]`, `[1:]`, `[:3]`, `[-2:]`, `[::-1]`)
  - Index, property, and mixed unions (`[0,2]`, `['a','b']`, `[0, -1, 1:3]`)
  - Recursive descent (`..versionName`, `..*`, `..['arch']`, `..[0]`) with ancestor cycle detection (preserving DAG multi-visit semantics)
  - Eval-free recursive-descent filter expressions (`[?(@.id=='x')]`, `[?(@.active)]`, `[?(!@.disabled)]`, `[?(@.sizeMb>=40 && @.arch!='x86_64')]`, root `$` references, bounded nesting depth)
- **Safety & determinism**:
  - Zero `eval` / `new Function` / dynamic `RegExp`; rejects untrusted injection strings with `JsonPathError`.
  - Own-property lookup (`Object.prototype.hasOwnProperty.call`) prevents prototype leakage (`__proto__`, `constructor`, `toString`).
  - Lexicographically sorted object key traversal on wildcards and recursive descent keeps results invariant to JSON object key ordering.
- **Canonical projection (`projectByJsonPaths`)**:
  - Deduplicates and sorts normalized paths into a deterministic object keyed by normalized JSONPath.
  - Singular paths omit absent keys while retaining explicit `null` values (keeping missing vs `null` distinct under canonical serialization).
  - Non-singular paths (wildcards, slices, unions, filters, recursive descent) always project to arrays.

### `catalog-diff.ts` Integration

- `CatalogDiffOptions` now accepts optional `jsonPath?: string` and `jsonPaths?: string[]`.
- `diffCatalogRecords` still keys records by their full identity (`keyFn` / `catalogRecordKey`), then projects matched `(before, after)` pairs through `projectByJsonPaths(...)` before canonical hashing and `collectChangedFields`.
- Added `diffJsonSnapshots(previous, current, { jsonPath?, jsonPaths?, ignoreFields? })` for direct single-document structured JSON snapshot diffing, returning `{ changed, before, after, projectedBefore, projectedAfter, changedFields, canonicalBefore, canonicalAfter, appliedPaths }`.
- `ignoreFields` and key-order invariance continue to apply inside matched JSONPath subtrees.

## 4. Arena 2 Quantified Benchmark Verification

Verified against the exact 5 structured JSON boundary cases from `/tmp/stream-m3-final-bench/scripts/arena2_changedetection.mts` via read-only script `/tmp/p0-3-verify-arena2.mts` (applying `jsonPath` when `include_filters` starts with `json:`):

### Before vs After Metrics

| Metric | Before (M3 Baseline) | After (P0-3) | Delta |
|---|---:|---:|---:|
| Cases Passed | 4 / 5 | **5 / 5** | +1 |
| Accuracy | 80.00% (0.8000) | **100.00% (1.0000)** | +20.00 pp |
| Precision | 0.6667 | **1.0000** | +0.3333 |
| Recall | 1.0000 | **1.0000** | 0.0000 |
| F1 | 0.8000 | **1.0000** | +0.2000 |
| Confusion Matrix (TP / FP / FN / TN) | 2 / 1 / 0 / 2 | **2 / 0 / 0 / 3** | FP 1 → 0 |

### Per-Case Scorecard (After P0-3)

| Case ID | Filter (`jsonPath`) | Expected | Predicted | Result | `changedFields` |
|---|---|---:|---:|---|---|
| `json_key_reorder_no_change` | *(none)* | `false` | `false` | PASS | `[]` |
| `json_value_change` | *(none)* | `true` | `true` | PASS | `["hello"]` |
| `json_embedded_html_sorted` | *(none)* | `false` | `false` | PASS | `[]` |
| `json_filter_nested_changed` | `json:$.platforms.android.variants[0].versionName` | `true` | `true` | PASS | `["$.platforms.android.variants[0].versionName"]` |
| `json_filter_unrelated_change` | `json:$.platforms.android.variants[0].versionName` | `false` | `false` | PASS | `[]` |

## 5. Verification Commands

- `pnpm typecheck`: passed (0 errors)
- `pnpm exec vitest run src/middleware/ src/engine/no-process-env.guard.test.ts`: **11/11 test files passed, 72/72 tests passed** (12 new in `jsonpath.test.ts`, 15 in `catalog-diff.test.ts`, plus all existing middleware and guard tests)
- `pnpm exec tsx /tmp/p0-3-verify-arena2.mts`: **5/5 passed** (Accuracy 1.0000, Precision 1.0000, Recall 1.0000, F1 1.0000)

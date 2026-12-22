# Stream M3-A — L2 Official Attribution + Guarded L4 Anti-Bubble + L5 Reputation/Sandbox

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m3a-l4-l5-engines`

## 1. Summary

Implements the L2, L4 and L5 intelligence engines under `src/intelligence/**` and fixes every
flaw exposed by the 5-arena OSS away-game benchmarks:

- **L2 official domain attribution** (`src/intelligence/attribution.ts`): default official
  domain registry extended with `huggingface.co`, `pytorch.org`, and `arxiv.org` (PR #84
  attribution gap), plus `attributePrimarySource()` priority ordering
  (`official_domain` > `first_party_author` > `earliest`) and echo folding.
- **L4 guarded cross-camp bridging** (`src/intelligence/bridging.ts`): adds
  `minTotalSamples = 5`, `minPerCampSamples = 2` and `minNetApprovalRatio = 0.65`
  guardrails (Community Notes Arena 5 fix) and keeps undeclared open pools at `1.0`
  (`neutral_undeclared`, Horizon Arena 2 fix).
- **L4 blindspot radar** (`src/intelligence/blindspot.ts`): flags events dominated by one
  camp (or one side of a bridging pair) while opposing declared camps have zero coverage.
- **L5 Bayesian source reputation + dynamic polling** (`src/intelligence/reputation.ts`):
  Beta(α, β) updates from anonymized feedback, adaptive polling acceleration/backoff and
  quarantine, plus `generateMetabolismReport()` for pruning.
- **L5 7–14 day source sandbox** (`src/intelligence/sandbox.ts`): URL-deduped candidate
  proposals, observation recording and time-windowed graduation/rejection.
- **SQLite schema** (`src/intelligence/sqlite-schema.ts`): idempotent DDL for
  `intel_source_reputation`, `intel_source_feedback` and `intel_source_sandbox`.
- **Unified facade** (`src/intelligence/index.ts`): `IntelligenceMiddlewareStore(db)`
  bundling `reputation` / `sandbox` and the pure L2/L4 engines.

Zero new npm dependencies (only `better-sqlite3`, `zod`, `node:crypto` and Node built-ins).
No files outside `src/intelligence/**` and this change note were modified.

## 2. SQLite schema (`src/intelligence/sqlite-schema.ts`)

`bootstrapIntelligenceSchema(db)` applies idempotent `CREATE TABLE / INDEX IF NOT EXISTS`:

| Table | Purpose | Key columns |
|---|---|---|
| `intel_source_reputation` | Beta(α, β) per-source reputation + polling cadence | `source_id` PK, `alpha` (default 2.0), `beta` (default 2.0), `total_feedback`, `base_poll_minutes` (60), `current_poll_minutes` (60), `status` (`active`/`throttled`/`quarantined`), `updated_at` |
| `intel_source_feedback` | Strictly anonymized feedback ledger (no user/account/device columns) | `id` PK, `source_id`, `signal_id`, `action` CHECK, `weight`, `recorded_at` |
| `intel_source_sandbox` | 7–14 day candidate observation lifecycle | `candidate_id` PK, `url` unique, `discovered_from`, `stage` CHECK (`candidate`/`observing`/`graduated`/`rejected`), `started_at`, `observation_days` (7), `signals_seen`, `positive_feedback`, `negative_feedback`, `decision_reason`, `updated_at` |

## 3. L2 attribution (`src/intelligence/attribution.ts`)

- `DEFAULT_OFFICIAL_DOMAINS` (16 domains): `blogs.nvidia.com`, `nvidianews.nvidia.com`,
  `openai.com`, `anthropic.com`, `deepmind.google`, `ai.meta.com`, `huggingface.co`,
  `pytorch.org`, `arxiv.org`, `sec.gov`, `group.softbank`, `research.google`,
  `microsoft.com`, `apple.com`, `aws.amazon.com`, `github.com`.
  Extensible via `{ officialDomains, replaceOfficialDomains }`.
- `matchOfficialDomain(host, domains?)` uses exact-host or subdomain suffix matching
  (`news.openai.com` matches `openai.com`; `notopenai.com` does not).
- `attributePrimarySource(signals, opts?)`:
  1. `official_domain` — earliest signal whose host matches (sub)domain, `primaryInferred: false`;
  2. `first_party_author` — explicit flag/source type, configured author,
     `author@official-domain`, or official author URL; `primaryInferred: false`;
  3. `earliest` — earliest `publishedAt`/`ingestedAt`, `primaryInferred: true`.
  Always computes `echoCount = signals.length - 1` and returns the original primary signal
  object, `primarySignalId`, `reason`, `totalSignals`, and `matchedDomain`.

## 4. L4 bridging and blindspot radar

### `src/intelligence/bridging.ts`

`BridgingPolicy` defaults: `declaredCamps: []`, `bridgingPairs: []`, `minTotalSamples: 5`,
`minPerCampSamples: 2`, `minNetApprovalRatio: 0.65`, `echoPenalty: 0.65`,
`crossCampBoost: 1.15`, `bridgingPairBoost: 1.35`.

`evaluateBridging(signals, policy?)` guardrails (evaluated in order):

1. `declaredCamps.length < 2` → `{ multiplier: 1.0, status: 'neutral_undeclared',
   isEchoChamber: false, reason: 'no_declared_topology' }` — unclassified/general pools
   (e.g. Horizon) never receive the 0.65 echo-chamber penalty.
2. Total declared-camp samples `< minTotalSamples` → `1.0`, `insufficient_samples`.
   Low-sample brigades (e.g. 4 same-camp notes) stay neutral.
3. A declared camp qualifies only when `samples >= minPerCampSamples` (deduped by
   `signalId`) AND `netApprovalRatio >= minNetApprovalRatio`. Unrated coverage events default
   to ratio `1.0`; rated/stance signals compute helpful ratios from `approvalRatio`,
   `helpful`/`notHelpful` (or `upvotes`/`downvotes`, nested `ratings`) counts weighted by
   rater volume, booleans, or stance tokens.
   - `0` qualifying camps (e.g. mild 12/20 = 0.60 approval on both sides) → `1.0`,
     `below_consensus_threshold`.
   - `1` qualifying camp → `echoPenalty` (0.65), `echo_chamber`, `isEchoChamber: true`.
   - `>= 2` qualifying camps → `bridgingPairBoost` (1.35), `bridging_pair_consensus` when a
     configured `bridgingPairs` pair both qualify; otherwise `crossCampBoost` (1.15),
     `cross_camp_consensus`.

The result includes per-camp breakdown (`samples`, `netApprovalRatio`, `qualified`),
`qualifiedCamps`, `totalSamples`, matched `bridgingPair`, and resolved policy.

### `src/intelligence/blindspot.ts`

`detectBlindspots(events, { declaredCamps, bridgingPairs?, minLeadingCampSamples = 2 })`
accepts `signals` (objects with `camp`/`campTag`, or camp strings), `campCounts`, or
`camps`. It emits `BlindspotAlert` items (`eventId`, `eventTitle`, `leadingCamp`,
`leadingCount`, `silentCamps`, `signalCount`, `campCounts`, `bridgingPair`,
`suggestedCounterQuery`) when one camp uniquely leads with at least `minLeadingCampSamples`
signals and at least one opposing declared camp has zero coverage. Bridging-pair
counterparts missing from an event are prioritized first in `suggestedCounterQuery`.
Undeclared pools, tied leaders and fully covered events emit no alerts.

## 5. L5 reputation, polling and sandbox

### `src/intelligence/reputation.ts` (`SourceReputationStore`)

- Feedback weights: `cite` +2.0 α, `save` +1.5 α, `engage` +1.0 α, `quick_skip` +0.5 β,
  `false_positive` +2.0 β. Initial prior `Beta(2, 2)`.
- `recordFeedback({ sourceId, signalId?, action, recordedAt? })` runs a single SQLite
  transaction writing `intel_source_feedback` and updating `intel_source_reputation`.
  Unknown input fields are stripped; the feedback table has no user/account/device columns.
- `mean = α / (α + β)` drives dynamic polling:
  - `mean >= 0.75` → `0.5× base`;
  - `0.35 <= mean < 0.75` → `1× base`;
  - `0.20 <= mean < 0.35` → interpolated `2×–4× base`;
  - `mean < 0.20` → `4× base`;
  - `mean < 0.20 && total_feedback >= 10` → `status = 'quarantined'`;
    otherwise `mean < 0.35` → `throttled`, else `active`.
- `getSourceHealth(sourceId?)`, `listSourceHealth({ status? })`, `listFeedback(sourceId?)`.
- `generateMetabolismReport({ topN?, nowIso? })` returns `topPerformers` (active, best
  mean), `throttled`, `quarantined`, `pruneCandidates` (quarantined source ids), counts and
  `generatedAt`.

### `src/intelligence/sandbox.ts` (`SourceSandboxStore`)

- `proposeCandidate({ url, discoveredFrom?, observationDays? })`: normalizes http(s) URL,
  clamps `observationDays` to 7–14 (default 7), dedupes by URL, creates deterministic
  `sbx_<sha256-prefix>` candidate at stage `candidate`.
- `recordCandidateObservation(candidateId, { signalsDelta?, positiveDelta?, negativeDelta? })`:
  increments counters (non-negative validation) and moves `candidate → observing`.
- `evaluateCandidates(nowIso)`:
  - within window → stays `observing`;
  - after window: `graduated` when `signals_seen >= 3` and Beta(2, 2) posterior score
    `>= 0.60`; `rejected` when `signals_seen === 0` or score `< 0.35`; otherwise remains
    `observing` with an `awaiting_*` decision reason.
  Returns `{ now, evaluated, graduated, rejected, observing }`.
- `getCandidate`, `getCandidateByUrl`, `listCandidates({ stage? })`.

## 6. Unified facade & verification (`src/intelligence/index.ts`)

`IntelligenceMiddlewareStore(db)` constructs both L5 stores (bootstrapping the schema) and
exposes `attributePrimarySource`, `evaluateBridging` and `detectBlindspots`; all types and
pure functions are re-exported from the package entry.

Tests:
- `src/intelligence/attribution.test.ts` — all 16 default official domains (including
  `huggingface.co`, `pytorch.org`, `arxiv.org`, `blogs.nvidia.com`, `sec.gov`,
  `group.softbank`), priority ordering, first-party heuristics, earliest fallback,
  `primaryInferred` / `echoCount`, extensible/replaceable domains.
- `src/intelligence/bridging.test.ts` — replays 8 Community Notes polarized scenarios with
  `Precision = 1.00` on declared camps; explicitly verifies the 3 former false positives
  (`low_sample_brigade`, `low_sample_cross_camp`, `mild_both_sides_helpful`) now return
  `1.0`; verifies undeclared/Horizon pools return `1.0 neutral_undeclared`; covers approval
  ratios, thresholds, policy overrides and blindspot radar.
- `src/intelligence/reputation-sandbox.test.ts` — idempotent DDL, anonymized schema/no-PII
  enforcement, Beta(α, β) updates, polling acceleration/backoff/quarantine, metabolism
  report, 7–14 day sandbox graduation/rejection lifecycle and facade wiring.

Verification run:
- `pnpm typecheck` — 0 errors.
- `pnpm exec vitest run src/intelligence/` — 3 files / 74 tests passed.

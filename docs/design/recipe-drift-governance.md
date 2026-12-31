# Recipe Drift Governance & Zero-Restart Hot-Reload Design

## 1. Overview & Motivation

Stream executes declarative browser, desktop, HTTP, HTML, and Android recipes on behalf of scheduled collectors and interactive action workflows. When an upstream site changes its DOM, selector layout, or API shape, a recipe drifts and fails. Historically, two failure modes made automated recovery unsafe or operationally costly:

1. **False-positive repair triggers**: Auth walls (`needs_login`), bot challenges (`challenge_detected`), window focus loss, offline relays, or transient `429`/`5xx` upstream outages were indistinguishable from true locator/contract drift, risking a repair agent mutating a healthy recipe.
2. **Unsafe write-track retries & restart friction**: Write-bearing recipes (posting messages, creating drafts, submitting forms) must never auto-apply mutations or auto-rerun without human confirmation and anti-resend protection (`sideEffectDelivered`), while read-only recipes should safely self-heal once verified through the 4-gate validator and hot-reloaded in-place with zero process restart and zero Relay disconnect.
3. **Runtime/Git divergence**: Runtime hotfixes applied to on-disk recipe JSON files must be tracked with exact hashes and unified diffs so operators or automation can export patches cleanly back to Git as the source of truth.

This design unifies the entire governance lifecycle in a single end-to-end architecture without phase splits.

---

## 2. Architecture & Data Flow

```mermaid
flowchart TD
    Exec[Recipe Execution Failure] --> Triage[Pre-Repair Triage Gate<br/>src/intervention/triage.ts]
    Triage -->|auth_or_challenge / environment_blocker / transient_network| Block[Block Auto-Repair & Auto-Rerun<br/>Emit recipe.drift_alert]
    Triage -->|locator_drift / flow_or_contract_drift| Drift[Emit recipe.drift_alert]
    Drift --> Repair[Repair Session / External Worker]
    Repair --> ExternalAPI[POST /api/interventions/proposals/external]
    ExternalAPI --> FourGate[4-Gate Validation<br/>schema + version+1 + assertionSnapshot + probe]
    FourGate -->|Fail| Reject422[HTTP 422 validation_failed<br/>mutatedAssertions, no disk write]
    FourGate -->|Pass + write_draft/write_external| Pending[Store Pending Proposal<br/>HTTP 201 requiresApproval=true]
    FourGate -->|Pass + read_only + probed + autoApply| AutoApply[Atomic Write + Sync Hot-Reload<br/>Clear Quarantine + Record hotfixDirty]
    Pending -->|Human POST accept| Accept[Atomic Write + Sync Hot-Reload<br/>Clear Quarantine + Record hotfixDirty]
    AutoApply --> Healed[Emit recipe.auto_healed<br/>HTTP 200 rerunRecommended=true]
    AutoApply --> HotfixDB[(interventions.db<br/>recipe_hotfixes)]
    Accept --> HotfixDB
    HotfixDB --> Export[GET /api/interventions/hotfixes<br/>GET .../patch · POST .../mark-synced<br/>CLI: stream export-hotfix]
    Reload[POST /api/recipes/reload] --> Sources[kernel.sources.reloadRecipePackages]
    Reload --> Reconcile[Reconcile hotfixDirty vs on-disk SHA]
```

---

## 3. Core Components

### 3.1 Recipe `effectClass` & Conservative Derivation
- Optional `effectClass?: 'read_only' | 'write_draft' | 'write_external'` supported at top-level of any `Recipe` and in `RecipeMeta` / `SourceManifest`, validated strictly by `validateRecipe` and `recipeMetaSchema` while staying 100% backwards-compatible with existing recipes that omit it.
- Pure helper `resolveRecipeEffectClass(recipeOrManifest)`:
  1. Explicit `effectClass` (top-level or `meta.effectClass`) wins.
  2. Otherwise inspects `effects` (top-level or `meta.effects`): if absent, empty, or contains only `'read'`, returns `'read_only'`.
  3. Otherwise defaults conservatively to `'write_external'`.

### 3.2 Pre-Repair Triage Gate (`src/intervention/triage.ts`)
Pure `classifyRecipeFailure({ errorCode, message, effectClass, sideEffectDelivered, failedStep, httpStatus })`:
- **Blockers (`autoRepairAllowed = false`, `autoRerunAllowed = false`)**:
  - `auth_or_challenge`: `needs_login`, `challenge_detected`, captcha/Turnstile, login walls.
  - `environment_blocker`: `background_unavailable`, `window_not_focused`, `target_offline`, `session_conflict`, disconnected relays (`no-desktop`, `no-browser`).
  - `transient_network`: HTTP `429`, `5xx`, `ECONNRESET`, `ETIMEDOUT`, rate-limiting/cooldowns.
- **True Recipe Drift (`autoRepairAllowed = true`)**:
  - `locator_drift`: `not_found`, `stale_ref`, `covered`, selector misses, obscured targets.
  - `flow_or_contract_drift`: `wait_timeout`, `verification_failed`, `download_not_triggered`, response assertion/parse/schema failures.
  - `autoRerunAllowed = (effectClass === 'read_only')` (strictly `false` for `write_draft` and `write_external`).
- **Anti-Resend Side-Effect Receipt (`sideEffectDelivered`)**:
  - Normalized to `'no' | 'maybe' | 'yes'`.
  - Always `'no'` for `read_only`.
  - Defaults conservatively to `'maybe'` for write tracks when explicit delivery proof is absent, allowing L6 consumers to engage anti-resend locks.
- Wired as defense-in-depth inside both `InterventionBroker.requestRepair` and `RepairManager.start`, plus surfaced on action recipe failure results.

### 3.3 Structured Webhook Events (`src/webhooks/envelope.ts`)
- Extends `WEBHOOK_EVENT_TYPES` with `'recipe.drift_alert'` and `'recipe.auto_healed'`.
- Typed payloads:
  - `RecipeDriftAlertPayload`: `{ sourceId, recipeName?, effectClass, triage, failedStep?, sideEffectDelivered, autoRepairAllowed, autoRerunAllowed, driftContextUrl?, proposalId?, timestamp }`
  - `RecipeAutoHealedPayload`: `{ sourceId, recipeName?, effectClass: 'read_only', proposalId, previousVersion, newVersion, baseSha256, patchedSha256, hotfixDirty: true, rerunTriggered, summary?, timestamp }`
- Dispatched via the existing `WebhookDispatcher` (`kernel.knowledge.webhooks.dispatcher`) with full HMAC-SHA256 signing and subscription filter support.

### 3.4 Zero-Restart Hot-Reload (`POST /api/recipes/reload`)
- Synchronously invokes `kernel.sources.reloadRecipePackages()` without restarting the Node.js process or dropping any Relay/WebSocket connections.
- Reconciles `recipe_hotfixes` entries against current on-disk SHA-256: if an external Git deployment replaced a hotfixed file cleanly (on-disk SHA differs from `patchedSha256`), marks the hotfix entry `'synced'`.
- Returns `{ ok: true, reloadedAt, packageCount, packages: [{ pkgName, version, layer, recipeNames, hotfixDirty }] }`.
- Surfaces `hotfixDirty` on `/api/recipes/local` and `/api/packages` without altering any existing response keys.

### 3.5 External Proposal 4-Gate Validation + Dual-Track Policy (`POST /api/interventions/proposals/external`)
- Reuses `validateRecipe` + `assertionSnapshot` (`src/intervention/recipe-validation.ts`) to enforce:
  1. Schema validity (`validateRecipe`)
  2. Monotonic version increment (`candidate.version === current.version + 1`)
  3. Assertion iron lock (`assertionSnapshot(current) === assertionSnapshot(candidate)`) with per-section `mutatedAssertions` reporting
  4. Probe check (live `probe` hook or caller-supplied `probePassed` verdict)
- Any failure in gates 1–3 (or failing live probe) returns HTTP `422` `{ ok: false, error: 'validation_failed', gates, mutatedAssertions }` and never writes to disk.
- **Write track (`write_draft` | `write_external`)**: unconditionally stored as `status: 'pending'` (`201`, `autoApplied: false`, `requiresApproval: true`) even when `autoApplyIfReadOnlyProbed: true` and `probePassed: true`.
- **Read-only track (`read_only`)**: when `autoApplyIfReadOnlyProbed === true` and probe gate is `'ok'`, immediately performs atomic disk write, synchronous `reloadRecipePackages()`, quarantine clear in `RepairLedger`, `hotfixDirty` SQLite recording with unified diff, and `recipe.auto_healed` webhook emission (`200`, `autoApplied: true`, `hotfixDirty: true`, `rerunRecommended: true`).
- Existing `POST /api/interventions/proposals/:pid/accept` for `kind: 'recipe'` also triggers synchronous hot-reload, quarantine clear, and `hotfixDirty` ledger recording.

### 3.6 `hotfixDirty` Ledger, Unified Diff Export & CLI
- Stored in `interventions.db` table `recipe_hotfixes` managed by `InterventionRunStore`.
- Pure zero-dependency unified diff generator (`src/intervention/unified-diff.ts`) produces standard `git apply`-compatible patches.
- HTTP endpoints:
  - `GET /api/interventions/hotfixes` (`?all=1` for full history)
  - `GET /api/interventions/hotfixes/:id/patch`
  - `POST /api/interventions/hotfixes/:id/mark-synced`
- CLI subcommand `stream export-hotfix [--base-url <url>] [--token <tok>] [--id <id>] [--out-dir <dir>] [--mark-synced] [--json]` exports patches and patched recipe JSON files into a working directory for Git PR sync-back.

---

## 4. Security & Compatibility Invariants
- Backwards-compatible with all recipes lacking `effectClass`.
- Zero facility-specific hardcoding (`no-facility-names` guard clean).
- Zero copyleft dependencies (`clean-room-license` guard clean).
- No DSH hosting or `hosts/` imports (`no-dsh-hosting` & `hosts-boundary` guards clean).
- All atomic disk writes use same-directory temp file + `renameSync`.

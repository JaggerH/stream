# Change Record: Recipe Drift Governance & Zero-Restart Hot-Reload

## Summary
Delivered end-to-end Recipe Drift Governance and Zero-Restart Hot-Reload in one unified implementation covering recipe `effectClass` dual-track safety, pre-repair triage gating, structured drift/auto-heal webhook events, synchronous `POST /api/recipes/reload`, external proposal 4-gate validation with read-only probed auto-apply, and `hotfixDirty` unified diff tracking with `stream export-hotfix` CLI sync-back.

## Key Changes

### 1. Recipe `effectClass` Schema Field & Derivation
- Added `RECIPE_EFFECT_CLASSES` (`'read_only' | 'write_draft' | 'write_external'`), optional `effectClass` on all recipe interfaces and `RecipeMeta` / `SourceManifest`, and pure `resolveRecipeEffectClass(recipeOrManifest)` in `src/replay/recipe.ts` (re-exported from `src/replay/recipe-package.ts`).
- Added validation in `src/replay/recipe-store.ts`, `src/replay/recipe-manifest.ts`, `src/manifest/loader.ts`, and `src/manifest/types.ts` (100% backwards-compatible with recipes omitting `effectClass`).

### 2. Pre-Repair Triage Gate & Anti-Resend Receipts
- Added `src/intervention/triage.ts` exporting `classifyRecipeFailure(...)`:
  - Blocks `autoRepairAllowed` and `autoRerunAllowed` for `auth_or_challenge`, `environment_blocker`, and `transient_network` (`429`/`5xx`/`ECONNRESET`/`ETIMEDOUT`).
  - Allows candidate repair for `locator_drift` and `flow_or_contract_drift`, allowing `autoRerunAllowed` strictly for `read_only` and conservatively defaulting `sideEffectDelivered: 'maybe'` on write tracks without explicit delivery proof.
- Enforced pre-repair triage in `src/intervention/broker.ts`, `src/intervention/repair-manager.ts`, and `src/http/source-health-routes.ts`.
- Propagated `effectClass` from `src/adapters/replay/adapter.ts` into `RepairJob` (`src/replay/repair-runner.ts`) and attached structured triage & `sideEffectDelivered` receipts to failure outcomes in `src/mcp/action-recipe.ts`.

### 3. Structured Webhook Events
- Extended `WEBHOOK_EVENT_TYPES` in `src/webhooks/envelope.ts` with `'recipe.drift_alert'` and `'recipe.auto_healed'` along with typed `RecipeDriftAlertPayload` and `RecipeAutoHealedPayload`.
- Wired dispatch through `kernel.knowledge.webhooks.dispatcher` in `src/bootstrap.ts`, `src/kernel/plugins/intervention.ts`, and `src/engine/routes.ts`.

### 4. Zero-Restart Hot-Reload & `hotfixDirty` Surfacing
- Added `POST /api/recipes/reload` in `src/http/local-recipes-routes.ts` (wired in `src/engine/routes.ts`):
  - Synchronously calls `kernel.sources.reloadRecipePackages()`.
  - Reconciles `recipe_hotfixes` entries against current on-disk SHA-256 hashes.
  - Returns `{ ok, reloadedAt, packageCount, reconciledHotfixes, packages: [{ pkgName, version, layer, recipeNames, hotfixDirty }] }`.
- Surfaced `hotfixDirty` boolean on `GET /api/recipes/local` and `GET /api/packages` (`src/http/app.ts`) when hotfix tracking is wired, preserving full backwards-compatibility.

### 5. External Proposal 4-Gate Validation + Dual-Track Auto-Apply
- Extended `src/intervention/recipe-validation.ts` with `diffAssertionSnapshots` and `validateCandidateObject`.
- Added `POST /api/interventions/proposals/external` in `src/http/intervention-routes.ts`:
  - Rejects schema/version/assertionSnapshot/live-probe failures with HTTP `422` (`{ ok: false, error: 'validation_failed', gates, mutatedAssertions }`) without touching disk.
  - Forces `write_draft` and `write_external` proposals to `status: 'pending'` (`201`, `autoApplied: false`, `requiresApproval: true`) even when `autoApplyIfReadOnlyProbed: true` and `probePassed: true`.
  - Auto-applies `read_only` probed proposals when `autoApplyIfReadOnlyProbed: true`: atomic write, synchronous `reloadRecipePackages()`, quarantine clear in `RepairLedger`, `hotfixDirty` SQLite recording with unified diff, and `recipe.auto_healed` webhook emission (`200`).
- Updated `POST /api/interventions/proposals/:pid/accept` for `kind: 'recipe'` to invoke synchronous hot-reload, quarantine clear, and `hotfixDirty` recording.

### 6. `hotfixDirty` SQLite Ledger, Unified Diff Export & CLI
- Added `src/intervention/unified-diff.ts` (zero-dependency `git apply`-compatible LCS unified diff generator).
- Added `recipe_hotfixes` table and CRUD/reconciliation methods (`recordHotfix`, `getHotfix`, `listHotfixes`, `markHotfixSynced`, `reconcileHotfixes`, `dirtyPackages`, `dirtyRecipePaths`) to `InterventionRunStore` (`src/intervention/run-store.ts`, `src/intervention/types.ts`).
- Added HTTP endpoints in `src/http/intervention-routes.ts`:
  - `GET /api/interventions/hotfixes` (`?all=1` for history)
  - `GET /api/interventions/hotfixes/:id/patch`
  - `POST /api/interventions/hotfixes/:id/mark-synced`
- Wired `stream export-hotfix [--base-url <url>] [--token <tok>] [--id <id>] [--out-dir <dir>] [--mark-synced] [--json]` across `src/install/cli.ts`, `src/install/middleware-cli.ts`, and `src/install/cli-entry.ts`.

## Verification
- `pnpm typecheck`: PASS (`tsc --noEmit`, 0 errors).
- Vitest suites:
  - `src/intervention/` (including new `triage.test.ts` & `drift-governance.test.ts`), `src/webhooks/`, `src/kernel/plugins/sources.test.ts`, `src/mcp/action-recipe.test.ts`, `src/replay/recipe-store.test.ts`, and all 4 repo guards (`clean-room-license`, `no-facility-names`, `no-dsh-hosting`, `hosts-boundary`): **32/32 files passed (570/570 tests)**.
  - `src/adapters/replay/`: **1/1 file passed (47/47 tests)**.
  - `src/http/` + `src/install/cli.test.ts` + `src/install/middleware-cli.test.ts` + `src/kernel/plugins/intervention.test.ts`: **113/114 files passed (1446/1447 tests)** (the lone failure is pre-existing `src/http/audio-archive.test.ts` due to missing `ffmpeg` binary in this container; all governance, HTTP route, CLI, and intervention tests passed 100%).
- Bundles:
  - Built `dist/server/server.mjs` and `cli/bin/stream.mjs` (`node scripts/build-cli.mjs --no-build`).
  - Confirmed `node cli/bin/stream.mjs export-hotfix --help` exits 0 and prints `export-hotfix` usage.

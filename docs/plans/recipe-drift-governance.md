# Implementation Plan: Recipe Drift Governance & Zero-Restart Hot-Reload

## Scope
Deliver full end-to-end Recipe Drift Governance and Zero-Restart Hot-Reload in one cohesive PR (`JaggerH/stream-recipe-drift-governance` → `main`), reusing existing `src/intervention/`, `src/webhooks/`, `src/kernel/plugins/sources.ts`, `src/replay/`, and `src/install/` infrastructure.

## Execution Steps

### 1. Recipe `effectClass` & Derivation
- **Files**: `src/replay/recipe.ts`, `src/replay/desktop-recipe.ts`, `src/replay/android-recipe.ts`, `src/replay/recipe-store.ts`, `src/replay/recipe-manifest.ts`, `src/replay/recipe-package.ts`, `src/manifest/types.ts`, `src/manifest/loader.ts`.
- Add `RECIPE_EFFECT_CLASSES`, `RecipeEffectClass`, optional `effectClass` on recipe types/meta/manifest, validation in `validateRecipe` & `recipeMetaSchema`, and pure `resolveRecipeEffectClass(recipeOrManifest)`.

### 2. Pre-Repair Triage Gate
- **Files**: `src/intervention/triage.ts`, `src/replay/repair-runner.ts`, `src/intervention/repair-manager.ts`, `src/intervention/broker.ts`, `src/adapters/replay/adapter.ts`, `src/mcp/action-recipe.ts`, `src/http/source-health-routes.ts`.
- Implement pure `classifyRecipeFailure(...)` separating auth/challenge, environment blockers, and transient network errors (`autoRepairAllowed=false`, `autoRerunAllowed=false`) from true locator/contract drift (`autoRepairAllowed=true`, `autoRerunAllowed=(effectClass==='read_only')`), with conservative `sideEffectDelivered` normalization.
- Enforce triage gate before spawning repair sessions in `InterventionBroker` and `RepairManager`, and attach structured triage/receipt metadata to action recipe failures.

### 3. Structured Webhook Events
- **Files**: `src/webhooks/envelope.ts`, `src/webhooks/envelope.test.ts`, `src/kernel/plugins/intervention.ts`, `src/bootstrap.ts`.
- Extend `WEBHOOK_EVENT_TYPES` with `'recipe.drift_alert'` and `'recipe.auto_healed'`.
- Export `RecipeDriftAlertPayload` and `RecipeAutoHealedPayload`.
- Wire fire-and-forget dispatch through `kernel.knowledge.webhooks.dispatcher` when drift triage records a failure or when a read-only recipe is auto-healed/accepted.

### 4. `hotfixDirty` SQLite Ledger & Unified Diff Generator
- **Files**: `src/intervention/unified-diff.ts`, `src/intervention/types.ts`, `src/intervention/run-store.ts`, `src/intervention/recipe-validation.ts`.
- Implement deterministic LCS unified diff generator (`createUnifiedDiff`) and `recipe_hotfixes` table/methods on `InterventionRunStore` (`recordHotfix`, `getHotfix`, `listHotfixes`, `markHotfixSynced`, `reconcileHotfixes`, `dirtyPackages`, `dirtyRecipePaths`).
- Export `diffAssertionSnapshots` and `validateCandidateObject` in `src/intervention/recipe-validation.ts` for structured 4-gate validation with `mutatedAssertions`.

### 5. HTTP Endpoints: Reload, External Proposals, Hotfix Export & Dirty Surfacing
- **Files**: `src/http/intervention-routes.ts`, `src/http/local-recipes-routes.ts`, `src/http/app.ts`, `src/engine/routes.ts`.
- Add `POST /api/recipes/reload` calling synchronous `reloadRecipePackages()`, reconciling `hotfixDirty` against disk SHA-256, and returning package reload summary.
- Add `POST /api/interventions/proposals/external` with 4-gate validation (`422` on failure), write-track forced `pending` lock (`201`), and read-only probed auto-apply + hot-reload + quarantine clear + `hotfixDirty` + `recipe.auto_healed` (`200`).
- Upgrade `POST /api/interventions/proposals/:pid/accept` for `kind: 'recipe'` to hot-reload synchronously, clear quarantine, and record `hotfixDirty`.
- Add `GET /api/interventions/hotfixes`, `GET /api/interventions/hotfixes/:id/patch`, `POST /api/interventions/hotfixes/:id/mark-synced`.
- Surface `hotfixDirty` on `/api/recipes/local` and `/api/packages` cleanly without breaking existing response schemas.

### 6. CLI `stream export-hotfix`
- **Files**: `src/install/cli.ts`, `src/install/middleware-cli.ts`, `src/install/cli-entry.ts`.
- Add `export-hotfix` subcommand with `--base-url`, `--url`, `--token`, `--id`, `--out-dir`, `--mark-synced`, `--json`, and help documentation.

### 7. Verification, Builds & PR Delivery
- **New/Updated Tests**: `src/intervention/triage.test.ts`, `src/intervention/drift-governance.test.ts`, `src/webhooks/envelope.test.ts`, `src/install/cli.test.ts`, `src/install/middleware-cli.test.ts`.
- Run `pnpm typecheck`, all targeted Vitest suites, all 4 repo guards (`clean-room-license`, `no-facility-names`, `no-dsh-hosting`, `hosts-boundary`), `dist/server/server.mjs` build, `node scripts/build-cli.mjs --no-build`, and `node cli/bin/stream.mjs export-hotfix --help`.
- Write `docs/changes/recipe-drift-governance.md`, commit cleanly on `JaggerH/stream-recipe-drift-governance`, push, and open PR against `JaggerH/stream` `main`.

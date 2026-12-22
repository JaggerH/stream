# Stream M3 Wave 2 — Wire L4/L5 Intelligence & Signed Webhooks into Headless HTTP CaaS API and MCP Tools

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m3-wave2-api-mcp`

## 1. Summary

Completed the final Stream M3 wiring milestone by exposing all five headless middleware
primitives from `docs/design/stream-data-middleware.md` through the HTTP `/api/v1/*` CaaS API
and MCP tool surface, backed by the single `<dataDir>/knowledge.db` SQLite handle:

- `src/kernel/plugins/knowledge.ts` now co-locates `IntelligenceMiddlewareStore` (L2/L4/L5)
  and `{ store: WebhookSubscriptionStore; dispatcher: WebhookDispatcher }` alongside the L3
  knowledge stores on the same SQLite connection. The plugin accepts injectable `fetch` /
  `webhookFetch`, `allowPrivateHosts`, and dispatcher/store tuning options for tests and
  Tailscale deployments, keeps `:memory:` support, and closes the shared handle once on
  kernel dispose.
- `src/http/middleware-routes.ts` adds Zod-validated JSON routes for webhook subscriptions,
  signed dispatch, anonymized L5 feedback, source health/metabolism/sandbox, and L2/L4
  intelligence evaluation. M2 record/belief write routes gain an opt-in `dispatchWebhooks`
  auto-dispatch hook.
- `src/mcp/middleware-tools.ts` adds the final three MCP tools
  (`stream_webhook_subscribe`, `stream_feedback`, `stream_source_health`) next to the four
  M2 tools; disk-mode `guardKnowledge` keeps reads live while rejecting every mutating
  intelligence/webhook operation with `NeedsBackendError`.

Zero new npm dependencies were added; `package.json` and `pnpm-lock.yaml` are untouched.

## 2. Files modified

| File | Change |
|---|---|
| `src/knowledge/index.ts` | `KnowledgeMiddlewareStore` constructs `intelligence` + `webhooks` (`store` + `dispatcher`) on the shared DB handle; `KnowledgeStoreOptions` for `fetch` / `allowPrivateHosts` / dispatcher tuning |
| `src/kernel/plugins/knowledge.ts` | Passes M3 options through `KnowledgeConfig` (including `webhookFetch` alias) and keeps single-handle `dispose()` |
| `src/bootstrap.ts` | Passes `deployment.webhook_allow_private_hosts` to `knowledgePlugin` |
| `src/types.ts` | Adds optional `deployment.webhook_allow_private_hosts` (`STREAM_WEBHOOK_ALLOW_PRIVATE_HOSTS=1`) |
| `src/http/middleware-routes.ts` | Adds subscription/webhook/feedback/source-health/sandbox/evaluate routes and `dispatchWebhooks` hooks on record/belief writes |
| `src/mcp/middleware-tools.ts` | Adds `stream_webhook_subscribe`, `stream_feedback`, `stream_source_health` |
| `src/mcp/disk-service.ts` | Guards L5 feedback/sandbox mutations, webhook subscription mutations and dispatch in disk mode |
| `src/http/middleware-routes.test.ts` | End-to-end HTTP tests for all new routes, signed deliveries, feedback/health/sandbox, L2/L4 evaluation |
| `src/mcp/middleware-tools.test.ts` | MCP protocol tests for all three new tools and tool registration |
| `src/kernel/plugins/knowledge.test.ts` | Plugin co-location, injectable fetch/private hosts, persistence across restarts, dispose |
| `src/mcp/disk-service.test.ts` | Disk-mode read/write guard matrix for knowledge/intelligence/webhooks |

## 3. HTTP CaaS API (`/api/v1/*`)

All success responses use `{ ok: true, data: ... }`; malformed JSON, Zod validation failures,
unknown actions and store validation errors return structured `400` JSON, and missing
subscriptions/beliefs/sandbox candidates return `404`.

### Subscriptions & signed webhooks

- `POST /api/v1/subscriptions` — creates a subscription (`name`, `webhookUrl`/`webhook_url`,
  optional `enabled`, `filter`, `signingSecret`). Returns the one-time raw `signingSecret`
  at top level plus the masked subscription view under `subscription`.
- `GET /api/v1/subscriptions` — lists subscriptions with masked signing secrets.
- `PATCH /api/v1/subscriptions/:id` — updates `name`, `webhookUrl`, `enabled`, `filter`, or
  `signingSecret`; returns the masked view.
- `DELETE /api/v1/subscriptions/:id` — deletes a subscription (`404` when absent).
- `GET /api/v1/subscriptions/:id/deliveries` — lists recent delivery audit rows with optional
  `status` (`pending|delivered|failed|retrying`) and positive `limit` query parameters.
- `POST /api/v1/webhooks/dispatch` — dispatches an event (`eventType`, `items`, optional
  `schemaId`, `sourceId`, `namespace`, `campTag`, `bridgingMultiplier`, `isBlindspot`) to
  matching enabled subscriptions and returns the dispatcher result.

### Anonymized L5 feedback & source health

- `POST /api/v1/feedback` — accepts `{ sourceId, signalId?, action, recordedAt? }` with
  `action` in `engage | save | cite | quick_skip | false_positive`. Unknown actions and bad
  timestamps return `400`; only the anonymized fields are persisted (no user/account/device
  PII). Returns the updated `Beta(α, β)` reputation, `status`, `currentPollMinutes`, etc.
- `GET /api/v1/sources/health` — returns `{ sources, metabolism, sandbox }` (plus `source`
  when `?sourceId=...` is supplied); supports `?status=active|throttled|quarantined`.
- `POST /api/v1/sources/sandbox` — supports `action: "propose" | "observe" | "evaluate"` for
  the 7–14 day snowball sandbox lifecycle (`observationDays` is clamped by the store;
  `nowIso`/`now` drives deterministic evaluation).

### L2/L4 intelligence evaluation

- `POST /api/v1/intelligence/evaluate` — accepts optional signal clusters (`signals` /
  `cluster`), `attributionOptions`, `bridgingPolicy` (or top-level `declaredCamps` /
  `bridgingPairs`), `events`, and `blindspotOptions`. Runs:
  - `attributePrimarySource(...)` when a signal cluster is provided;
  - `evaluateBridging(...)` with guarded defaults (undeclared pools stay neutral `1.0`;
    low-sample brigades stay `1.0`; declared bridging pairs receive `1.35`);
  - `detectBlindspots(...)` over submitted events.
  Returns `{ attribution, bridging, blindspots }`. When `dispatchWebhooks: true`, dispatches
  `blindspot.detected` (if any blindspots were found) or `signals.batch` deliveries and
  includes `webhookDeliveries` + `webhookDispatches` summaries.

### Write-route auto-dispatch hook

- `POST /api/v1/schemas/:schemaId/records` — when `dispatchWebhooks: true` and
  `inserted + updated > 0`, dispatches `records.changed` with the written rows and includes
  `webhookDeliveries` + `webhookSummary` (both inside `data` and top-level).
- `POST /api/v1/graph/beliefs` — for `action: "insert"` and `action: "supersede"` with
  `dispatchWebhooks: true`, dispatches `beliefs.updated` and includes the same summaries.
  Unchanged record writes and `reinforce` do not dispatch.

## 4. MCP tools

Registered by `toolCatalog` whenever `extras.knowledge` is present (production `ctx.knowledge`;
disk-mode stdio receives the same extras with mutating calls guarded):

1. `stream_webhook_subscribe` — `action: "create" | "list" | "update" | "delete" | "deliveries"`
   over `knowledge.webhooks.store` / `dispatcher.listDeliveries`. Create returns the one-time
   raw `signingSecret` plus a masked `subscription` view; list/deliveries return arrays.
2. `stream_feedback` — records anonymized `engage | save | cite | quick_skip | false_positive`
   feedback and returns the updated `mean`, `status`, `currentPollMinutes`, `alpha`, `beta`.
3. `stream_source_health` — returns `sources` (Beta(α, β) + adaptive polling), `metabolism`,
   and `sandbox` candidates; optional `sandboxAction: "propose" | "evaluate"` advances the
   sandbox lifecycle.

All three declare non-read-only annotations (`readOnlyHint: false`), keeping the pinned
read-only tool list in `src/mcp/tool-registry.test.ts` unchanged.

## 5. Verification

```
$ pnpm typecheck
$ tsc --noEmit
(exit 0)

$ pnpm exec vitest run src/http/middleware-routes.test.ts src/mcp/ \
    src/kernel/plugins/knowledge.test.ts src/serve.routes.test.ts \
    src/capability-names.guard.test.ts src/engine/no-process-env.guard.test.ts \
    src/intelligence/ src/webhooks/ src/knowledge/ src/middleware/
 Test Files  64 passed (64)
      Tests  835 passed (835)

$ pnpm exec vitest run src/engine/ src/kernel/ \
    src/http/route-collisions.test.ts src/no-facility-names.guard.test.ts \
    src/hosts-boundary.guard.test.ts
 Test Files  38 passed (38)
      Tests  360 passed (360)
```

Working tree is clean after commit; no `Co-Authored-By` attribution lines were added.

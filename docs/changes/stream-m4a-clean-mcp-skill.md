# Stream M4-A — Clean Middleware MCP (`/api/mcp/v1`) & Official Middleware `SKILL.md`

Date: 2026-12-23
Branch: `JaggerH/feat-stream-m4a-clean-mcp-skill`

## 1. Summary

Shipped a dedicated, Graphiti/WorldMonitor-caliber **Middleware-Only MCP endpoint** (`/api/mcp/v1` and `/api/mcp?profile=middleware`) alongside the official **Headless Data Middleware `SKILL.md`** for `JaggerH/stream`:

- **Dedicated 12-tool MCP server (`stream-middleware`)** in `src/mcp/v1-middleware-tools.ts` and `src/mcp/v1-middleware-server.ts`:
  - **Strictly 12 tools** (zero legacy personal-app bloat — no netdisk, shopping, voiceprint, or `cdp_*` tools).
  - **Clean read/write split**: 6 pure read-only tools (`readOnlyHint: true, destructiveHint: false`) and 6 explicit write/mutation tools (`readOnlyHint: false`).
  - **Strict `snake_case` schema contract**: every input parameter (including nested filter properties) and response field uses single canonical `snake_case` naming with zero duplicated `camelCase` aliases.
  - **Zero `process.env` reads** in the new modules (`src/engine/no-process-env.guard.test.ts` green).
- **Backward-compatible HTTP mount** in `src/http/mcp-mount.ts`:
  - Mounts `ALL /api/mcp/v1` directly to `createMiddlewareMcpServer(extras)` under the existing `/api/*` access guard and CORS middleware.
  - Routes `ALL /api/mcp?profile=middleware` to the same clean 12-tool `stream-middleware` server while preserving legacy `ALL /api/mcp` unchanged for existing callers.
- **Official `SKILL.md` & shipped skill registration**:
  - Added repo-root `SKILL.md` (compatible with `npx skills add JaggerH/stream`) and `.claude/skills/stream-middleware/SKILL.md`.
  - Registered `stream-middleware` in `src/skills/shipped.ts` and the server/CLI build manifests (`scripts/build-server.mjs`, `scripts/build-cli.mjs`) so `stream install-skills` and release bundles ship it automatically.

Zero new npm dependencies were added; `package.json` and `pnpm-lock.yaml` are untouched.

## 2. Files Added / Modified

| File | Change |
|---|---|
| `src/mcp/v1-middleware-tools.ts` | Defines the 12 split read/write `snake_case` middleware tools with Zod input validation, SSRF caller-fetch guard on `stream_read_url`, and clean `snake_case` response projections |
| `src/mcp/v1-middleware-server.ts` | Exports `createMiddlewareMcpServer` (`name: "stream-middleware"`) and `startMiddlewareStdio` |
| `src/http/mcp-mount.ts` | Mounts `ALL /api/mcp/v1` and `ALL /api/mcp?profile=middleware` to `createMiddlewareMcpServer`, keeping legacy `/api/mcp` backward-compatible |
| `src/mcp/v1-middleware-tools.test.ts` | End-to-end HTTP MCP tests covering tool count, `readOnlyHint` annotations, strict `snake_case` parameter guard, `?profile=middleware` + legacy `/api/mcp` compatibility, and full lifecycles across all 12 tools |
| `SKILL.md` | Repo-root official Headless Data Middleware skill (`npx skills add JaggerH/stream`) |
| `.claude/skills/stream-middleware/SKILL.md` | Shipped middleware skill for `stream install-skills` |
| `src/skills/shipped.ts` | Registers `stream-middleware` in `SHIPPED_SKILLS` |
| `scripts/build-server.mjs` | Includes `.claude/skills/stream-middleware` in server bundle skill copy list |
| `scripts/build-cli.mjs` | Includes `.claude/skills/stream-middleware` in CLI `SHIP` manifest |
| `docs/changes/stream-m4a-clean-mcp-skill.md` | This change record |

## 3. Clean 12-Tool Surface (`/api/mcp/v1`)

### Read-Only Tools (6) — `annotations: { readOnlyHint: true, destructiveHint: false }`

1. `stream_read_url` — M1 Readability + boilerplate-guarded article extraction (`url`, `max_chars?`), returning `{ url, title, text, chars, truncated, published_at }` or `{ url, error, hint }` directing paywalled/logged-in/dynamic pages to `any-use`.
2. `stream_list_schemas` — Lists all registered custom JSON Schemas.
3. `stream_query_records` — Queries custom schema records (`schema_id`, `where?`, `sort_by?`, `sort_dir?`, `since?`, `limit?`, `offset?`, `include_history?`).
4. `stream_query_graph` — Queries the bi-temporal Graphiti-style belief graph (`namespace?`, `entity_id?`, `entity_query?`, `camp_tag?`, `as_of_valid_at?`, `as_of_recorded_at?`, `include_superseded?`, `include_archived?`, `include_retracted?`, `min_activation?`, `limit?`, `format?: "json" | "markdown"`).
5. `stream_source_health` — Reads L5 Bayesian Beta(α, β) source reputation, adaptive polling cadence, metabolism report, and 7–14d sandbox candidates (`source_id?`, `status?`, `sandbox_stage?`, `top_n?`).
6. `stream_list_webhooks` — Lists signed webhook subscriptions (secrets always masked) and optional delivery audit rows (`subscription_id?`, `include_deliveries?`, `status?`, `limit?`).

### Write / Mutation Tools (6) — `annotations: { readOnlyHint: false }`

7. `stream_import_sources` — Normalizes `horizon`, `opml`, `substack`, or `osint` catalogs (`format`, `content?`, `categories?`, `substack_options?`).
8. `stream_register_schema` — Registers or updates a custom JSON Schema (`schema_id`, `name`, `description?`, `primary_key`, `dedup_key?`, `update_policy`, `json_schema`).
9. `stream_write_records` — Writes/upserts/versions structured records with optional `dispatch_webhooks: true` (`schema_id`, `records`, `source_id?`, `signal_id?`, `observed_at?`, `dispatch_webhooks?`).
10. `stream_mutate_graph` — Mutates the bi-temporal belief graph via `action: "insert" | "supersede" | "reinforce"` with optional `dispatch_webhooks`.
11. `stream_manage_webhook` — Creates, updates, or deletes signed one-way webhook subscriptions (`action: "create" | "update" | "delete"`); `create` returns the one-time raw `signing_secret`.
12. `stream_record_feedback` — Records strictly anonymized L5 quality feedback (`source_id`, `signal_id?`, `action: "engage" | "save" | "cite" | "quick_skip" | "false_positive"`, `recorded_at?`).

## 4. Verification

```bash
pnpm typecheck
pnpm exec vitest run \
  src/mcp/ \
  src/skills/ \
  src/capability-names.guard.test.ts \
  src/engine/no-process-env.guard.test.ts \
  src/serve.routes.test.ts \
  src/http/mcp-mount.test.ts
```

- `pnpm typecheck`: 0 errors.
- Vitest: 49 test files, 673 tests passed (0 failed, 0 skipped).

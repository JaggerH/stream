# Stream M2 Wave 2 — Wire L1 Importers & L3 Dual Storage into Headless HTTP CaaS API and MCP Tools

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m2-wave2-api-mcp`

## 1. Summary

Wired both merged Stream M2 foundation tracks — the L1 importers / changedetection adapter
under `src/middleware/**` and the L3 dual-engine structured store under `src/knowledge/**` —
into the headless Stream backend and MCP server:

- A `knowledgePlugin` domain in `src/kernel/plugins/knowledge.ts` opens
  `<dataDir>/knowledge.db` (SQLite, WAL for file-backed DBs, `:memory:` supported in tests),
  constructs `KnowledgeMiddlewareStore`, provides `ctx.knowledge`, and closes the handle
  through a kernel `effect` on shutdown.
- `src/bootstrap.ts` mounts the plugin alongside the storage domain.
- `src/http/middleware-routes.ts` exposes the `/api/v1/*` JSON CaaS API and is mounted in
  `src/engine/routes.ts` (so it inherits the existing `/api/*` access gate and CORS).
- `src/mcp/middleware-tools.ts` adds four MCP tool entries (`stream_source_import`,
  `stream_schema_register`, `stream_query_records`, `stream_query_graph`), exposed by
  `toolCatalog` whenever `extras.knowledge` is present. Production `mcpExtras` forwards
  `ctx.knowledge`; disk-mode `guardExtras` keeps reads live and rejects mutating operations
  with `NeedsBackendError`.

No new npm dependencies were added. No files outside the paths listed below were modified.

## 2. Files added / modified

| File | Change |
|---|---|
| `src/kernel/plugins/knowledge.ts` | New kernel domain: opens SQLite, provides `ctx.knowledge`, closes DB on dispose |
| `src/kernel/plugins/knowledge.test.ts` | In-memory close test + file persistence across restarts |
| `src/bootstrap.ts` | Mounts `knowledgePlugin` with `<dataDir>/knowledge.db` |
| `src/http/middleware-routes.ts` | New `/api/v1/*` Hono route module |
| `src/http/middleware-routes.test.ts` | End-to-end HTTP integration tests |
| `src/engine/routes.ts` | Mounts `mountMiddlewareRoutes(app, { knowledge: kernel.knowledge })` |
| `src/mcp/middleware-tools.ts` | New MCP tool entries for the 4 middleware primitives |
| `src/mcp/middleware-tools.test.ts` | MCP protocol-level tests over `InMemoryTransport` |
| `src/mcp/tool-catalog.ts` | Adds optional `McpExtras.knowledge`; appends middleware tools when present |
| `src/mcp/mcp-extras.ts` | Forwards `knowledge` into `McpExtras` |
| `src/mcp/disk-service.ts` | Guards mutating knowledge operations in disk mode |
| `src/kernel/plugins/agent.ts` | Injects `knowledge`, forwards it, dep count 53 → 54 |
| `src/kernel/plugins/agent.test.ts` | Mounts `knowledgePlugin`, asserts dep count 54 and forwarding |

## 3. HTTP CaaS API (`/api/v1/*`)

All success responses use `{ ok: true, data: ... }`; malformed JSON / invalid parameters
return structured `400` JSON, unknown schemas / missing beliefs return `404`, and handlers
never leak unhandled exceptions.

- `POST /api/v1/sources/import` — `{ format: "horizon" | "opml" | "substack" | "osint",
  content?, categories?, substackOptions? }` → `importSources(...)` → `{ ok: true, data: ImportResult }`.
- `POST /api/v1/ingest/changedetection` — accepts a changedetection.io webhook payload
  (raw object or `{ payload, ... }` envelope) and optional query/body `targetSchema`,
  `namespace`, `sourceId`, `ingestedAt`, `campTag`, `credibilityTier`, `persist`, `record`.
  Calls `parseChangeDetectionWebhook(...)`, returns the normalized `RawSignal` in `data`,
  and persists to a registered schema and/or graph belief when those targets are supplied.
- `POST /api/v1/schemas` — registers/updates a custom JSON Schema via
  `knowledge.schemas.registerSchema(...)`; validation failures are 400 with field `errors`.
- `GET /api/v1/schemas` — lists registered schemas via `knowledge.schemas.listSchemas()`.
- `POST /api/v1/schemas/:schemaId/records` — writes records via
  `knowledge.schemas.writeRecords(...)`, returning `{ inserted, updated, unchanged, skipped,
  versioned, errors, rows }`; 400 on validation errors, 404 on unknown schema.
- `GET /api/v1/schemas/:schemaId/records` — queries records with `since`, `sortBy`, `sortDir`,
  `limit`, `offset`, `includeHistory`, and JSON `where` via `knowledge.schemas.queryRecords(...)`.
- `POST /api/v1/graph/beliefs` — `action: "insert" | "supersede" | "reinforce"` over
  `knowledge.beliefs` (supersede is the store's single transaction).
- `GET /api/v1/graph/beliefs` — queries the bi-temporal graph with `namespace`, `entityId`,
  `entityQuery`, `campTag`, `asOfValidAt`, `asOfRecordedAt`, `includeSuperseded`,
  `includeArchived`, `includeRetracted`, `minActivation`, `limit`, and `format=json|markdown`.
  Markdown mode returns only `renderForInjection(...)` output, which leaks zero internal IDs.
- `POST /api/v1/graph/decay` — runs `knowledge.beliefs.runDecay(nowIso?)` and returns the
  transition counts.

## 4. MCP tools

Enabled when the host provides `extras.knowledge` (production `ctx.knowledge`; disk-mode
stdio receives the same extras with mutating calls guarded):

1. `stream_source_import` — imports Horizon / OPML / Substack / OSINT presets via
   `importSources({ format, content, categories, substackOptions })`.
2. `stream_schema_register` — `action: "register" | "list"` (or registers directly when
   `schema_id`/`schemaId` is supplied) over `knowledge.schemas`.
3. `stream_query_records` — `action: "query" | "write"` over `knowledge.schemas`, supporting
   `where`, sorting, pagination, and `since` incremental diffs.
4. `stream_query_graph` — `action: "query" | "insert" | "supersede" | "reinforce"` over
   `knowledge.beliefs`; query/update responses include structured results alongside clean
   ID-free `markdown`/`context` rendered through `renderForInjection`.

All four tools declare explicit non-read-only annotations (query actions are mixed with
writes in the same primitives), so the existing read-only tool-name guard stays unchanged.

## 5. Verification

```
$ pnpm typecheck
$ tsc --noEmit
(exit 0)

$ pnpm exec vitest run src/http/middleware-routes.test.ts src/mcp/ \
    src/serve.routes.test.ts src/capability-names.guard.test.ts \
    src/engine/no-process-env.guard.test.ts src/middleware/ src/knowledge/
 Test Files  57 passed (57)
      Tests  706 passed (706)

$ pnpm exec vitest run src/engine/ src/kernel/ \
    src/no-facility-names.guard.test.ts src/hosts-boundary.guard.test.ts \
    src/http/route-collisions.test.ts
 Test Files  37 passed (37)
      Tests  356 passed (356)
```

`pnpm-lock.yaml` and `package.json` are untouched. Working tree is clean after commit.

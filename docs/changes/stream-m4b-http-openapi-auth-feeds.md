# Stream M4-B — OpenAPI 3.1, `/llms.txt`, `STREAM_API_TOKEN`, `import --apply` Persistence, and Read-Only RSS/JSON Feeds

## Summary

Track M4-B closes four HTTP/API DX gaps in `JaggerH/stream`'s headless middleware surface without adding any npm dependencies:

1. **OpenAPI 3.1 & `/llms.txt` discovery** (`src/http/openapi.ts`, `src/http/app.ts`)
   - Added `buildMiddlewareOpenApiSpec({ baseUrl? })` emitting a valid OpenAPI `3.1.0` JSON document covering every `/api/v1/*` endpoint, `GET /api/health`, `GET /llms.txt`, and `bearerAuth` (`STREAM_API_TOKEN`).
   - Added `buildLlmsTxt({ baseUrl? })` emitting a concise Markdown AI-agent discovery directory pointing directly to `/api/mcp/v1`, `/api/v1/openapi.json`, `/api/health`, `/api/v1/feeds/:schemaId.json`, `/api/v1/feeds/:schemaId.rss`, and `SKILL.md`.
   - Mounted `GET /api/v1/openapi.json` (after CORS, ahead of the access guard) and `GET /llms.txt` (`text/markdown; charset=utf-8`) as public read-only discovery endpoints leaking zero secrets, and surfaced `openapi` / `llms` paths in `GET /`.

2. **Server `STREAM_API_TOKEN` support & fixed 401 guidance** (`src/http/secrets.ts`, `src/http/access-guard.ts`, `src/http/app.ts`, `src/bootstrap.ts`, `src/engine/index.ts`)
   - Added `resolveApiToken(dir, { envToken?, configToken? })` in `src/http/secrets.ts` without ambient `process.env` reads (preserving `src/engine/no-process-env.guard.test.ts`).
   - Wired strict precedence `STREAM_API_TOKEN` env > `config.api_token` > auto-generated `<dataDir>/api-token` across `readConfig()` and `createStream()`.
   - Replaced the stale 401 message referencing the deleted Web UI settings page with `UNAUTHORIZED_REMOTE_MESSAGE`:
     `"Unauthorized: remote requests require Authorization: Bearer <token> (set STREAM_API_TOKEN or read <dataDir>/api-token)."`

3. **`POST /api/v1/sources/import` `apply: true` persistence + CRUD** (`src/knowledge/sqlite-schema.ts`, `src/knowledge/imported-sources-store.ts`, `src/knowledge/index.ts`, `src/http/middleware-routes.ts`)
   - Added idempotent SQLite table `imported_sources` and `ImportedSourcesStore` in `knowledge.db` (`knowledge.importedSources`).
   - Kept `POST /api/v1/sources/import` dry-run by default (`apply` omitted or `false`) and added `apply: true` persistence returning `{ ...importResult, applied: true, persistedCount, updatedCount }` (preserving `importedAt` and `enabled` across idempotent re-imports).
   - Added `GET /api/v1/sources/imported` (`?format=...&kind=...&enabled=...`) and `DELETE /api/v1/sources/imported/:sourceId`.

4. **Read-only RSS 2.0 & JSON Feed 1.1 outbound feeds** (`src/http/feeds.ts`, `src/http/middleware-routes.ts`)
   - Mounted `GET /api/v1/feeds/:schemaId.json` (`application/feed+json; charset=utf-8`, JSON Feed 1.1 with `_stream` structured record extension) and `GET /api/v1/feeds/:schemaId.rss` (`application/rss+xml; charset=utf-8`, RSS 2.0 XML with control-char stripping and XML entity escaping).
   - Both endpoints sort newest-first, support `?limit=50&since=<ISO>`, return clean `404` JSON for unknown schemas or unsupported extensions, and return `400` JSON for invalid query parameters.

5. **API documentation** (`docs/API.md`)
   - Added a top-level **`/api/v1/*` Headless Middleware API** section documenting public discovery routes, `STREAM_API_TOKEN` auth precedence, all `/api/v1/*` endpoints, RSS/JSON Feed usage examples, and HMAC-SHA256 webhook signature verification (`X-Stream-Timestamp` + `X-Stream-Signature`).

## Modified & Added Files

| File | Role |
|---|---|
| `src/http/openapi.ts` | OpenAPI 3.1.0 spec builder, `/llms.txt` builder, `requestBaseUrl` helper |
| `src/http/openapi.test.ts` | Unit + HTTP access-guard discovery tests for OpenAPI 3.1 and `/llms.txt` |
| `src/http/feeds.ts` | JSON Feed 1.1 & RSS 2.0 XML renderers (`escapeXml`, `buildJsonFeed`, `buildRssFeed`, `mountFeedRoutes`) |
| `src/http/feeds.test.ts` | Unit + HTTP tests for `.json` / `.rss` feeds, XML escaping, `limit`/`since`, and 404/400 handling |
| `src/http/secrets.ts` | Added `resolveApiToken` implementing `STREAM_API_TOKEN` > `config.api_token` > `<dataDir>/api-token` |
| `src/http/secrets.test.ts` | Added `resolveApiToken` precedence tests |
| `src/http/access-guard.ts` | Exported `UNAUTHORIZED_REMOTE_MESSAGE` |
| `src/http/access-guard.app.test.ts` | Verified new 401 guidance and public `/api/v1/openapi.json` & `/llms.txt` exemption |
| `src/http/app.ts` | Mounted public `/llms.txt` and `/api/v1/openapi.json`, updated `GET /`, wired `UNAUTHORIZED_REMOTE_MESSAGE` |
| `src/bootstrap.ts` | Wired `env.STREAM_API_TOKEN` precedence in `readConfig()` |
| `src/engine/index.ts` | Wired `resolveApiToken()` in `createStream()` |
| `src/load-config.test.ts` | Added `STREAM_API_TOKEN` > `config.yaml` `api_token` tests |
| `src/knowledge/sqlite-schema.ts` | Added idempotent `imported_sources` table and index |
| `src/knowledge/imported-sources-store.ts` | Added `ImportedSourcesStore` (`upsertBatch`, `get`, `list`, `setEnabled`, `delete`) |
| `src/knowledge/imported-sources-store.test.ts` | Unit tests for `ImportedSourcesStore` |
| `src/knowledge/index.ts` | Exported `ImportedSourcesStore` and wired `knowledge.importedSources` |
| `src/http/middleware-routes.ts` | Added `apply: true` persistence, `GET /api/v1/sources/imported`, `DELETE /api/v1/sources/imported/:sourceId`, and `mountFeedRoutes` |
| `src/http/middleware-routes.test.ts` | Integration tests for `import --apply` persistence, imported sources CRUD, and feeds |
| `docs/API.md` | Added `/api/v1/*` Headless Middleware API section and updated token precedence docs |

## Verification

- `pnpm typecheck` (`tsc --noEmit`): **0 errors** (exit 0).
- Targeted verification suite (`pnpm exec vitest run src/http/openapi.test.ts src/http/feeds.test.ts src/http/middleware-routes.test.ts src/http/access-guard.app.test.ts src/http/secrets.test.ts src/http/route-collisions.test.ts src/knowledge/ src/load-config.test.ts src/engine/no-process-env.guard.test.ts src/no-facility-names.guard.test.ts src/hosts-boundary.guard.test.ts src/serve.routes.test.ts`): **14/14 test files passed, 240/240 tests passed**.
- Full HTTP/knowledge suite (`pnpm exec vitest run src/http/ src/knowledge/ src/serve.routes.test.ts src/engine/no-process-env.guard.test.ts src/load-config.test.ts src/no-facility-names.guard.test.ts src/hosts-boundary.guard.test.ts`): **117/118 test files passed (1543/1544 tests passed)**; the single failure is `src/http/audio-archive.test.ts` (`spawn ffmpeg ENOENT` because `ffmpeg` is not installed in this host environment, unrelated to M4-B).
- Zero new npm dependencies (`package.json` and `pnpm-lock.yaml` untouched).

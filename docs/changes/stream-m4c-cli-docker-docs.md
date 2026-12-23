# Stream M4-C — Unified Middleware CLI, `docker-compose.yml`, Headless `config.example.yaml`, and Ghost-Doc Cleanup

Date: 2026-12-23
Branch: `JaggerH/feat-stream-m4c-cli-docker-docs`

## 1. Summary

Rebuilt Stream's CLI entrypoint, starter configuration, container deployment, and public READMEs to
match the pure Headless AI Agent Data Middleware (L1–L5) architecture, removing every stale
reference to the deleted Web UI, Settings page, Chrome extension relay, and `/api/browser-capability`:

- **Unified Middleware CLI** (`src/install/cli.ts`, `src/install/cli-entry.ts`,
  `src/install/init-command.ts`, `src/install/middleware-cli.ts`, `src/install/mcp-command.ts`):
  added `init --preset`, `serve`, `mcp --profile`, `import [--apply]`, `read`, `query`, `doctor`,
  and `skills install`, while preserving all existing subcommands (`add`, `remove`, `update`,
  `restart`, `recipe run`, `recipe contribute`, `cdp-bind`).
- **Docker Compose & Headless Starter Config** (`docker-compose.yml`, `config.example.yaml`):
  added single-service root `docker-compose.yml` (`build: .`, port `8900:8900`, `STREAM_HOST=::`,
  `STREAM_API_TOKEN`, `ANY_USE_RELAYS`, `stream-data:/data` volume, `/api/health` healthcheck) and
  replaced `config.example.yaml` with a clean headless YAML free of Obsidian/NAS/extension paths.
- **Ghost-Doc Cleanup** (`README.md`, `README.zh-CN.md`, `cli/README.md`, `cli/README.zh-CN.md`,
  `HELP` in `src/install/cli.ts`): removed all references to opening `http://127.0.0.1:8900` Web
  UI, loading a Chrome extension, `/api/browser-capability`, and phantom commands; documented the
  3-repo ecosystem (`any-use` L0 → `Stream` L1–L5 → `StreamLine` / Any Agent L6) and verified
  benchmarks (`AEB 181 F1 0.9517`, `34.1ms` median; `Community Notes Precision 1.00`;
  zero-dependency SQLite `knowledge.db`).
- **`package.json`**: updated `description` to Headless AI Agent Data Middleware and added
  `"stream": "tsx src/install/cli.ts"` script with zero dependency changes (`pnpm-lock.yaml`
  untouched).

## 2. Files Added / Modified

| File | Change |
|---|---|
| `src/install/init-command.ts` | New `stream init [--preset ai-investing\|osint-core\|security-bounty] [--dir <path>] [--force]` generating headless `config.yaml`, 64-hex `0600` `api-token`, optional `starter-pack.json` (`ai_investing_signal`, `osint_event`, `bounty_program`), and ready-to-paste `STREAM_API_TOKEN` + Claude Code / Codex / Cursor MCP snippets |
| `src/install/middleware-cli.ts` | New implementations for `stream import` (offline local dry-run via `importSources` + `--apply` via `POST /api/v1/sources/import`), `stream read <url>` (`@mozilla/readability` + `boilerplate-guard`), `stream query <graph\|records>` (`GET /api/v1/graph/beliefs` & `GET /api/v1/schemas/:id/records`), `stream doctor` (Node 20+, `/api/health` `browserBackend`, `knowledge.db`, `api-token`, `any-use` relay reachability), and `stream skills install` (`POST /api/skills/install` with local `materializeSkills` + `installSkills` fallback) |
| `src/install/mcp-command.ts` | Added `--profile middleware\|legacy`: `middleware` (default) targets `/api/mcp/v1` with automatic 404 fallback to `/api/mcp` for older daemons; `legacy` targets `/api/mcp`; forwards `Authorization: Bearer` when `STREAM_API_TOKEN` is set |
| `src/install/cli.ts` | Wired argument parsing, `envForServer` (`STREAM_HOST`), direct `tsx src/install/cli.ts` execution hook, and rewritten headless `HELP` |
| `src/install/cli-entry.ts` | Dispatched all new subcommands and `stream serve` (supporting both packaged `resources/server.mjs` and source `src/serve.ts`) |
| `docker-compose.yml` | New single-service headless `stream` compose file with `stream-data:/data` volume and Node `fetch` `/api/health` healthcheck |
| `config.example.yaml` | Clean minimal headless configuration (`vault_enabled: false`, `item_db`, `dedup_db`, commented `trusted_hosts`, `api_token`, `ad_filter`, `caller_fetch_guard`, and `any-use` relay env guidance) |
| `package.json` | Updated `description` and added `"stream": "tsx src/install/cli.ts"` (zero dependency changes) |
| `README.md`, `README.zh-CN.md`, `cli/README.md`, `cli/README.zh-CN.md` | Full rewrite for Headless AI Agent Data Middleware (L1–L5) with verified commands, benchmarks, Docker Compose, MCP `/api/mcp/v1`, and zero ghost Web UI / Chrome extension references |
| `src/install/init-command.test.ts`, `src/install/middleware-cli.test.ts`, `src/install/mcp-command.test.ts`, `src/install/cli.test.ts`, `src/install/user-facing-docs.test.ts` | Unit tests covering all new CLI subcommands, MCP profile fallback, `config.example.yaml` loading, and ghost-doc guards |

## 3. Verification

```sh
pnpm typecheck
# → tsc --noEmit (exit 0)

pnpm exec vitest run src/install/ src/load-config.test.ts src/engine/no-process-env.guard.test.ts
# → Test Files  10 passed (10)
# → Tests       214 passed (214)

pnpm stream --help
pnpm stream import osint --json
```

All ownership boundaries were respected (`src/mcp/**`, `src/http/**`, `src/knowledge/**`, `SKILL.md`,
`src/skills/**`, `docs/API.md`, and `pnpm-lock.yaml` were not modified).

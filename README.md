# Stream

**English** | [简体中文](README.zh-CN.md)

**Stream — Headless Data & Knowledge Middleware for AI Agents (L1–L5).**

> *Horizon sends you daily briefings. WorldMonitor gives you a geopolitical wallboard. TrendRadar pushes
> hot-list alerts. Stream drops all human-facing timelines, tabs, and dashboards — it is a pure headless
> ingestion, cleaning, and structured knowledge middleware built strictly for AI agents.*

Stream ingests public feeds and login-gated sources, cleans and attributes them, and persists structured
knowledge in a single zero-dependency SQLite database (`knowledge.db`) for downstream agents to query
over MCP, HTTP CaaS API (`/api/v1/*`), or the unified `stream` CLI. Harvest routes are frozen into
executable **recipes** — data, not prompts — and replayed on schedule with zero LLM tokens in the loop.

## The three-repo ecosystem

| Layer | Project | Role |
|---|---|---|
| Device execution (L0) | **[`any-use`](https://github.com/JaggerH/any-use)** | Native browser / desktop / Android / iOS execution hands — zero recipes, zero data |
| Data middleware (L1–L5) | **`Stream`** (this repo) | Headless ingestion, L0–L2 cleaning & primary-source attribution, L3 dual storage (bi-temporal graph + custom JSON Schema tables), L4 guarded anti-bubble & blindspot radar, L5 Bayesian source reputation & sandbox expansion, signed webhooks, MCP & HTTP CaaS API |
| Consumer agents (L6) | **`StreamLine`**, **Orca Bots**, **Any Agent** (Claude Code / Codex / Cursor / shell agents) | Personal agents and vertical bots that subscribe to and query Stream |

```mermaid
flowchart LR
    AU["any-use (L0)\nBrowser / Desktop / Android / iOS"] -->|login-gated capture| L1
    subgraph Stream["Stream · Headless Data Middleware (L1–L5)"]
        L1["L1 Ingestion\nHorizon / OPML / Substack / OSINT + any-use recipes"] --> L2["L2 Cleaning & Provenance\nReadability + boilerplate-guard → first-source attribution"] --> L3["L3 Dual Storage (SQLite)\nBi-temporal graph + custom JSON Schema"] --> L4["L4 Perspective\nGuarded bridging · blindspot radar"] --> L5["L5 Evolution\nBeta(α,β) reputation · 7–14d sandbox"] --> API["MCP (/api/mcp/v1) · HTTP (/api/v1/*) · Webhooks · CLI"]
    end
    API --> APP["StreamLine · Orca Bots · Any Agent (L6)"]
    APP -.->|anonymized feedback| L5
```

Full architecture and L1–L5 contracts: **[docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)**.

## Verified benchmarks

| Capability | Verified metric | Notes |
|---|---|---|
| **Article extraction (M1-A)** | **AEB 181 F1 `0.9517`** (`± 0.0045`), Recall `0.9880`, Precision `0.9179`, **`34.1ms` median** | Pure-Node `@mozilla/readability` + `linkedom` + `boilerplate-guard` (0 / 181 false rejections; down from 378ms Defuddle; optional Python `trafilatura` hook) |
| **Anti-bubble bridging (M3-A)** | **Community Notes guarded Precision `1.00`** | Declared camps & bridging pairs receive cross-camp boost (`1.15×` / `1.35×`); low-sample brigades & undeclared pools stay neutral (`1.0×`, zero false positives) |
| **Dual knowledge storage (L3)** | **Single-file zero-dependency SQLite (`knowledge.db`)** | Bi-temporal belief graph (`valid_from`/`valid_to`, `recorded_at`, `superseded_by`, decay half-lives) + custom JSON Schema tables + L5 reputation/sandbox + signed webhooks — no Neo4j or external graph cluster required |

## Why Stream is different

| Aspect | **Stream** | **Horizon** | **WorldMonitor** | **TrendRadar** | **Graphiti** |
|---|---|---|---|---|---|
| **First-class user** | **AI agents** (multi-bot headless middleware) | Human reader (daily briefing) | Human analyst (3D wallboard) | Human operator (hot-list alerts) | Developers' memory SDK |
| **Surface** | **Pure Headless** — MCP (`/api/mcp/v1`), HTTP (`/api/v1/*`), signed webhooks, CLI | Static Markdown / Pages / email | Tauri + WebGL globe + Redis | Web + chat pushes | SDK only |
| **Storage runtime** | **Zero-dependency SQLite** (`knowledge.db`) | Stateless daily files | Redis cache + fixed fields | Snapshot tables | Requires Neo4j / graph DB + Docker |
| **Login-gated / dynamic sites** | **Yes** — `any-use` recipes replay zero-token on schedule | Public sources + paid scraping | Public RSS / OSINT APIs | Public hot-list APIs | None |
| **Anti-bubble (L4)** | Guarded cross-camp bridging (Precision `1.00`) + blindspot radar | None | Official-media tags | None | None |
| **Source evolution (L5)** | `Beta(α,β)` reputation + adaptive polling + 7–14d sandbox | Manual `config.json` | Manual PRs | Manual platform list | None |
| **License posture** | Apache-2.0 clean-room interop (zero AGPL/GPL source) | MIT | AGPL-3.0 (protocol interop only) | GPL-3.0 (protocol interop only) | Apache-2.0 |

## Quick start

### 1. Initialize & run locally (Node 20+)

```bash
npm i -g @streamapp/stream
stream init --preset ai-investing        # writes config.yaml, 0600 api-token, starter-pack.json & MCP snippets
stream serve                             # starts headless HTTP CaaS API (/api/v1/*) & MCP (/api/mcp/v1) on :8900
stream doctor                            # verifies Node 20+, /api/health, knowledge.db, api-token & any-use relay
```

Starter presets for `stream init --preset`: `ai-investing` (`ai_investing_signal`), `osint-core`
(`osint_event`), and `security-bounty` (`bounty_program`).

### 2. Or run with Docker Compose

```bash
export STREAM_API_TOKEN="$(openssl rand -hex 32)"
docker compose up -d
curl -s http://127.0.0.1:8900/api/health
# → {"ok":true,...,"browserBackend":"any-use"}
```

`docker-compose.yml` builds a single headless container on port `8900`, binds `STREAM_HOST=::`,
persists state in the `stream-data` volume (`/data`), forwards `STREAM_API_TOKEN` and
`ANY_USE_RELAYS`, and includes a built-in `/api/health` healthcheck.

### 3. Connect your AI agent (MCP + Skills)

**Claude Code**
```bash
# HTTP middleware profile (when daemon is running)
claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1

# Stdio shim (auto-starts backend if offline; defaults to /api/mcp/v1 with 404 fallback to /api/mcp)
claude mcp add stream -- stream mcp

# Install Stream agent skills into ~/.claude/skills/ and ~/.agents/skills/
stream skills install
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.stream]
command = "stream"
args = ["mcp"]
```

**Cursor** (`.cursor/mcp.json`) / **Gemini CLI** (`~/.gemini/settings.json`)
```json
{
  "mcpServers": {
    "stream": {
      "url": "http://127.0.0.1:8900/api/mcp/v1"
    }
  }
}
```

- Pass `--header "Authorization: Bearer $STREAM_API_TOKEN"` (or `"headers": { "Authorization": "Bearer ..." }`) when connecting from a non-loopback host.
- Need the legacy tool surface? Run `stream mcp --profile legacy` (targets `/api/mcp`).

## Unified Middleware CLI

Every command below is built into `stream` (or `pnpm stream <cmd>` from a source checkout):

```bash
# Scaffold config.yaml + 0600 api-token + optional starter-pack.json
stream init --preset ai-investing [--dir ~/.stream] [--force]

# Start the headless middleware server
stream serve [--port 8900] [--host ::] [--data ~/.stream]

# Stdio MCP forwarder (--profile middleware default → /api/mcp/v1; --profile legacy → /api/mcp)
stream mcp [--profile middleware|legacy]

# Import sources (offline dry-run by default; pass --apply to POST /api/v1/sources/import)
stream import horizon ./horizon-config.json
stream import horizon ./horizon-config.json --apply
stream import opml ./feeds.opml --apply
stream import substack stratechery --apply
stream import osint --apply

# Direct 1-line article extraction (AEB 181 F1 0.9517, 34.1ms median, pure Node)
stream read https://example.com/post --format markdown
stream read https://example.com/post --format json

# Shell-friendly knowledge queries (zero MCP setup required)
stream query graph --entity nvidia --as-of 2026-06-01T00:00:00Z --format markdown
stream query records --schema ai_investing_signal --since 2026-06-01T00:00:00Z --json

# Environment, daemon, DB, token & any-use relay diagnostics
stream doctor [--json]

# Install Stream skills into Claude Code / Codex
stream skills install

# Package & recipe operations
stream add @streamapp/netdisk
stream remove @streamapp/netdisk
stream update [--yes]
stream restart [--force]
stream recipe run <id> --param key=value --yes
stream recipe contribute <id>
```

## Source compatibility

Every source normalizes into the L1 `RawSignal` contract so L2–L5 and storage remain source-agnostic:

| Ecosystem / source type | How it connects | Execution path |
|---|---|---|
| **Horizon** | `stream import horizon <config.json> --apply` | Native HTTP / RSS connectors |
| **OPML & RSSHub** | `stream import opml <file.opml> --apply` | Native HTTP / RSS connectors |
| **Substack & podcasts** | `stream import substack <url-or-slug> --apply` | Native RSS + transcription gate |
| **Public OSINT / macro** (clean-room) | `stream import osint --apply` | Native HTTP / JSON / RSS connectors |
| **SEC EDGAR, VC portfolios, IR & macro credit** | Mode B schemas + scheduled connectors | Native HTTP / JSON + `any-use` fallback |
| **Login-gated / dynamic sites** (X.com, Xiaohongshu, Douyin, WeChat, Vulbox, internal portals) | Harvest Recipes via [`any-use`](https://github.com/JaggerH/any-use) | **`any-use` relay** (`ANY_USE_RELAYS` or `~/.config/any-use/relays.json`) |

### Configuring `any-use` for login-gated sources

Public feeds and `stream read <url>` need no browser relay. For login-gated or JS-heavy sites,
point Stream at your [`any-use`](https://github.com/JaggerH/any-use) relay (Stream ships no browser and stores no passwords):

```bash
export ANY_USE_RELAYS='{"default":{"url":"http://127.0.0.1:8766","token":"<relay-token>"}}'
# Or save the same JSON map to ~/.config/any-use/relays.json
stream doctor   # verifies daemon browserBackend=any-use and relay reachability
```

## Dual storage engine (L3)

Both engines live inside `<dataDir>/knowledge.db`:

- **Mode A (default) — Bi-temporal knowledge graph (`/api/v1/graph/beliefs`).** Separates valid time
  (`valid_from` / `valid_to`) from recorded time (`recorded_at` / `last_verified_at`), preserves
  contradiction chains via `superseded_by`, and applies decay half-lives (`ephemeral` 3d,
  `tactical` 60d, `structural` 365d).
- **Mode B (on-demand) — User-defined JSON Schema tables (`/api/v1/schemas`, `/api/v1/schemas/:id/records`).**
  Register a schema (`primaryKey`, `dedupKey`, `updatePolicy: upsert | append | versioned`,
  `jsonSchema`) to get strict validation, incremental `--since` diffs, signed webhook pushes, and
  MCP/CLI queries automatically.

## From source

Requires **Node 20+** and **pnpm 10+**:

```bash
git clone https://github.com/JaggerH/stream.git && cd stream
pnpm install
pnpm stream init --preset ai-investing --dir ./data
pnpm typecheck && pnpm test
pnpm stream serve --data ./data
pnpm stream doctor --data ./data
```

## Documentation

| Document | What it covers |
|---|---|
| [docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md) | Headless data-middleware architecture (L1–L5) and roadmap |
| [cli/README.md](cli/README.md) | Complete CLI user guide (published on npm) |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Internal domain model, scheduling, storage, and embedding API |
| [docs/API.md](docs/API.md) | HTTP CaaS API reference (`/api/v1/*`, webhooks, access control) |
| [docs/PACKAGE.md](docs/PACKAGE.md) | Authoring capability packages and harvest recipes |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Running from source and operational guides |

## License

[Apache License 2.0](LICENSE). All data stays on your own infrastructure.

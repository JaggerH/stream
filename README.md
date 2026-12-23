# Stream

**English** | [简体中文](README.zh-CN.md)

**Stream — Headless Data & Knowledge Middleware for AI Agents (L1–L5).**

> *Horizon sends you daily briefings. WorldMonitor gives you a geopolitical wallboard. TrendRadar pushes
> hot-list alerts. Stream drops all human-facing timelines, tabs, and dashboards — it is a headless
> ingestion, cleaning, and structured knowledge middleware built strictly for AI agents.*

Stream ingests public feeds and login-gated sources, cleans and traces them, and persists structured
knowledge for downstream agents to query over MCP or HTTP. Harvest routes are frozen into executable
**recipes** — data, not prompts — and replayed on schedule with no model in the loop, while the AI is
called back only when a route breaks.

## The three-repo ecosystem

| Layer | Project | Role |
|---|---|---|
| Device execution (L0) | **[`any-use`](https://github.com/JaggerH/any-use)** | Native browser / desktop / Android / iOS execution hands — zero recipes, zero data |
| Data middleware (L1–L5) | **`Stream`** (this repo) | Headless ingestion, L0–L3 cleaning & provenance funnel, Graphiti bi-temporal graph + custom JSON Schema storage, L4 anti-bubble / blindspot tagging, L5 Bayesian source reputation & sandbox expansion, and an MCP / HTTP CaaS API |
| Consumer agents (L6) | **`StreamLine`**, **Orca vertical Bots**, external agents | Personal agents and vertical bots that subscribe to and query Stream |

```mermaid
flowchart LR
    AU["any-use\nBrowser / Desktop / Android / iOS"] -->|login-gated capture| L1
    subgraph Stream["Stream · Headless Data Middleware (L1–L5)"]
        L1["L1 Ingestion\nPublic compatibility + any-use recipes"] --> L2["L2 Cleaning & Provenance\nL0 filter → 72h clustering → first-source tracing"] --> L3["L3 Dual Storage\nBi-temporal graph + custom Schema"] --> L4["L4 Perspective\nCamp tags · bridges · blindspots"] --> L5["L5 Evolution\nBeta(α,β) reputation · sandbox"] --> API["MCP Server + HTTP CaaS API"]
    end
    API --> APP["StreamLine · Orca Bots · External Agents"]
    APP -.->|feedback| L5
```

Full design, including the L1–L5 contracts and migration roadmap:
**[docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)**.

## Why Stream is different

| Aspect | **Stream** | **Horizon** | **WorldMonitor** | **TrendRadar** | **RSSHub / FreshRSS** | **Graphiti** |
|---|---|---|---|---|---|---|
| **First-class user** | **AI agents** (shared multi-bot / multi-tenant middleware) | Human reader (daily briefing) | Human analyst (3D wallboard) | Human operator (hot-list alerts) | Human RSS reader | Developers' memory SDK |
| **Surface** | **Headless** — MCP + HTTP CaaS API, zero consumer UI | Static Markdown / Pages / email | Tauri + WebGL globe + Redis | Web + chat-bot pushes | XML / Web UI | SDK only |
| **Login-gated / dynamic sites** | **Yes** — `any-use` recipes replay zero-token on a schedule | Public sources + paid scraping (Apify) | Public RSS / OSINT APIs | Public hot-list APIs | Fragile cookie routes | None |
| **Storage model** | **Dual engine**: Graphiti-style bi-temporal graph **+** user-defined Schema tables | Stateless daily files | Redis cache + fixed geo/macro fields | Snapshot tables | Flat article list | Bi-temporal graph (no ingestion) |
| **Cleaning & provenance (L2)** | L0 deterministic filter + 72h cross-day event clustering + first-source tracing / echo folding | Per-day URL/topic dedupe + LLM scoring | Tier 1–4 tags + geo clustering | Keyword matching | None | Entity merges only |
| **Anti-bubble (L4)** | Cross-camp bridge score + blindspot radar | None (per-user rubric) | Official-media / propaganda tags | None | None | None |
| **Source evolution (L5)** | `Beta(α,β)` reputation + adaptive polling + 7–14 day sandbox expansion | Manual `config.json` | Manual community PRs | Manually maintained platforms | Manual subscriptions | None |
| **License posture** | Business-friendly clean-room interop (no AGPL/GPL source) | MIT | **AGPL-3.0** (clean-room interop only) | **GPL-3.0** (clean-room interop only) | MIT / AGPL | Apache-2.0 |

Stream reuses Horizon's source config format (MIT) directly, and interoperates with WorldMonitor's
public OSINT feeds and TrendRadar's public hot-list coverage through **clean-room protocol
compatibility only** — no source code from AGPL-3.0 or GPL-3.0 projects is copied.

## Source compatibility

Every source enters Stream through the L1 `RawSignal` contract, so L2–L5 and storage stay
source-agnostic.

| Ecosystem / source type | How it connects | Typical sources | Execution path |
|---|---|---|---|
| **Horizon** | `stream import horizon <config.json>` | `rss`, `github` (releases / user_events), `hackernews`, `reddit`, `telegram`, `twitter` and profile rules | Native HTTP / RSS connectors |
| **WorldMonitor public feeds** (clean-room) | `stream import opml` + built-in public OSINT/macro adapters | Tier 1–4 wire RSS, GDELT, USGS, FRED / central-bank open data, CoinGecko, CelesTrak / ADS-B | Native HTTP / JSON / RSS connectors |
| **Substack / podcasts / columns** | Subscribe `<domain>/feed` + podcast transcription gate | Substack newsletters, Apple/Spotify public podcast RSS | Native RSS + transcription |
| **RSSHub / standard OPML** | Mount RSSHub routes or import any `.opml` | Thousands of community routes, blogs, journals | Native HTTP / RSS connectors |
| **Public hot-lists** (TrendRadar-style clean-room) | Public hot-list connector templates | WallstreetCN, Cailianpress, Zhihu, Bilibili, Weibo public rankings (strong L0/L2 denoising) | Native HTTP connector |
| **US regulatory & filings** | SEC EDGAR APIs + optional pluggable `local-duckdb` / `warehouse` read-only connector | `data.sec.gov` companyfacts / submissions (10-Q, 10-K, 8-K, 12b-25, 13F-HR, 13D/G, Form 4, Form D, N-PORT), IAPD ADV, optional local analytics store | Native HTTP / JSON + pluggable local/warehouse connector |
| **Primary-market VC & corporate venture portfolios** | Public JSON / WP REST / sitemaps + `any-use` for JS-rendered pages | NVentures, M12, a16z, Sequoia, Founders Fund, Lightspeed, GV, CapitalG, AWS, Meta, SoftBank Vision Fund, Coatue (weekly `is_first_seen` diff) | Native HTTP / JSON / RSS + `any-use` |
| **AI supply chain, big-tech IR & buy-side / macro credit** | Official IR / research pages, RSS + `any-use` fallback | OpenAI, Anthropic, NVIDIA IR, TSMC monthly revenue & calls, Microsoft IR; SemiAnalysis, Stratechery, Fabricated Knowledge, Dwarkesh; Oaktree, Bridgewater, AQR, GMO, BVP; Fed, Commerce BIS, rating agencies, Google News RSS fallback | Native HTTP / RSS + `any-use` |
| **X.com logged-in monitoring** | Harvest Recipes via `any-use` + public `api.fxtwitter.com` enrichment | `x.com/home`, bilingual keyword search rotation, watchlist accounts, own timeline & replies; single-post text / quote / engagement metrics via fxtwitter | **`any-use` zero-token replay** + native HTTP helper |
| **Audio / video transcripts** | Podcast / YouTube RSS + logged-in share-video recipes + subtitle / transcription pipeline | Public long-form podcasts and YouTube interviews (Dwarkesh, etc.); Douyin / Bilibili shared videos via `any-use` | Native RSS / transcription gate + `any-use` |
| **Login-gated / dynamic / private sites** | **Harvest Recipes** | Xiaohongshu, Douyin, WeChat Official Accounts, Xueqiu, Xianyu, Vulbox, enterprise portals | **`any-use` native execution** (AI explores once → zero-token scheduled replay) |

## Dual storage engine (L3)

- **Mode A (default) — Graphiti-style bi-temporal knowledge graph.** Separates valid time
  (`valid_from` / `valid_to`) from recorded time (`recorded_at` / `last_verified_at`), keeps a
  `superseded_by` contradiction chain instead of silently deleting facts, and applies three decay
  half-lives (`ephemeral` 3d, `tactical` 60d, `structural` 365d) with `0.25` / `0.10` activation
  thresholds.
- **Mode B (on-demand) — user-defined JSON Schema tables.** Register a schema (primary key, dedupe
  key, field types, `upsert | append | versioned` policy) and Stream validates and writes matching
  records. Suited to vertical workflows such as bug-bounty project diffs, macro / filing signals,
  and e-commerce price snapshots. Production schema examples include `sec_filing_event` (SEC EDGAR /
  IAPD / 13F / Form 4 / Form D / N-PORT), `primary_investment` (VC / corporate-venture portfolio
  deltas), `industry_supply_signal` / `macro_credit_doc` (AI supply chain, big-tech IR, buy-side and
  macro credit), `x_social_signal` (X.com logged-in monitoring + fxtwitter), and
  `media_transcript` (podcast / video transcription). Every schema automatically gets filtered
  queries, incremental diffs (`since`), and MCP tools. Field-level definitions are in
  [docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md).

## Architecture evolution

Stream is now a **pure headless middleware**. In M1-B the legacy Web timeline UI (`app/`) and the
built-in Chrome extension relay (`extension/`) were removed; browser and dynamic-page capture uses
[`any-use`](https://github.com/JaggerH/any-use) (the default Harvest Recipe backend), while human-facing interaction and approvals live in
`StreamLine` / Orca. See **[docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)**
for the target architecture and milestones.

## Architecture in one paragraph

Currently, you subscribe to **Channels** (Timeline / Search / Audio). A Channel aggregates
**Streams** — scheduled feed members that pull from one or more **Sources** (`strategy: fanout`
merges them all; `strategy: exclusive` takes the first healthy one). Every Source belongs to exactly
one **Plugin** (adapter + presenter + optional managed backend container), which is how it actually
executes. Stateless on-demand capabilities (search, audio download) are **Providers** — global,
parameterized, internally exclusive over their Sources. Authoritative definitions, invariants,
and data flow: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## Quick start

```bash
npx @streamapp/stream                    # try it
npm i -g @streamapp/stream && stream     # keep it
```

Requires **Node 20+** and nothing else — no git, no Docker, no compiler. Then open
<http://127.0.0.1:8900>; that one port is the web UI, `/api/*`, `/ws`, and MCP. All data lives in
`~/.stream` (uninstall = delete it + `npm rm -g @streamapp/stream`).

**Already using Claude Code / Codex / OpenClaw?** Paste this to it and it installs and connects
itself:

```text
Install Stream with `npm i -g @streamapp/stream`, start it with `stream`, verify
`curl -s 127.0.0.1:8900/api/health` returns ok:true, then register it as an MCP server
(`claude mcp add stream -- stream mcp`, or the equivalent one line for this host) and install its
skills with `curl -s -X POST 127.0.0.1:8900/api/skills/install`. If the browser extension is not
connected (`/api/browser-capability` is not "ready"), walk me through loading it.
```

Every failure mode on the way from “installed” to “actually working for me” is silent, so check by
side effect, in this order:

| Question | Command | What green looks like |
|---|---|---|
| Is the backend alive? | `curl -s 127.0.0.1:8900/api/health` | `{"ok":true}` |
| Is the browser backend configured? | `curl -s 127.0.0.1:8900/api/health` | `"browserBackend":"any-use"` |
| Is my stream scheduled? | `curl -s 127.0.0.1:8900/api/streams` | the id you created is listed |
| Did it actually harvest anything? | `POST /api/streams/<id>/refresh` | `fetched > 0` **and** `written > 0` |
| Is this capability usable now? | `curl -s 127.0.0.1:8900/api/conversion-kinds` | its `available` / `branches.*` is true |

- **Without a configured `any-use` relay, login-gated sites return guest-level content — with no error.**
  Harvesting borrows the login state of your own browser through [`any-use`](https://github.com/JaggerH/any-use); Stream ships no browser
  and stores no passwords.
- **Create a stream with `channel_id`.** A stream that belongs to no channel runs this session and
  is gone after a restart.
- **`fetched: 0` does not mean “nothing new”** — more often the source does not resolve, the
  parameters are wrong, or login state is missing.

**The full step-by-step guide** — installing the extension, subscribing the first stream, turning
on transcription, connecting a chat host, installing skills, running a recipe from the command
line — is **[cli/README.md](cli/README.md)** (the same page npm shows).

## MCP usage

Stream exposes the **same tool set over two transports** — pick per client:

| Transport | Available in | Use when | Needs a standing backend? |
|---|---|---|---|
| **stdio** — `stream mcp` | every npm install | the default. One line, and it works whether or not the backend is up | **No** — it starts one for you |
| **HTTP** (streamable) — `http://127.0.0.1:8900/api/mcp` | every install | you already keep a backend running and would rather point the client straight at it | **Yes** |
| **stdio** — `src/mcp/stdio-entry.ts` | source checkouts only | you are working in the repo and want read tools to keep answering with no backend at all | **No** |

**Claude Code**
```bash
claude mcp add stream -- stream mcp                                     # stdio — the normal install
claude mcp add --transport http stream http://localhost:8900/api/mcp    # HTTP — backend already running
# source checkout, read tools with no backend at all
claude mcp add stream --env STREAM_DATA_DIR=<abs>/stream/data \
  -- npx tsx --tsconfig <abs>/stream/tsconfig.json <abs>/stream/src/mcp/stdio-entry.ts
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.stream]
command = "stream"
args = ["mcp"]
# HTTP form (backend up): set `url = "http://localhost:8900/api/mcp"` instead of command/args,
# if your Codex build supports streamable-HTTP MCP servers.
```

**antigravity / Gemini CLI** (`~/.gemini/settings.json`) and **Claude Desktop** (same shape)
```json
{ "mcpServers": { "stream": { "command": "stream", "args": ["mcp"] } } }
```
For the HTTP form use `"httpUrl": "http://localhost:8900/api/mcp"` in place of `command`/`args`.

- Add `Authorization: Bearer <api_token>` to the HTTP form only if you set `api_token`.
- In the source-checkout form, **keep the `--tsconfig`**: tsx reads the `tsconfig.json` of the
  client's *working directory*, not Stream's, and a tsconfig it cannot parse kills the server on
  start with only `CONNECTION_CLOSED` to show for it.
- **Tool-list changes are server-side.** When the served tools change, nothing needs reinstalling —
  each client reconnects/restarts to re-pull `tools/list`.

How the transports work (probe rule, what degrades without a backend, env vars):
[docs/ARCHITECTURE.md → *MCP over stdio*](docs/ARCHITECTURE.md).

## Login state

Cookie-protected sources (Bilibili, Weibo, Xiaohongshu, Quark, …) need your browser's login state.
**There is nothing to configure, and no container involved**: install the extension, and the
backend pulls the cookies it needs from your Chrome when it needs them — which domains is derived
from what you have installed and subscribed to. They land in `data/cookies/<device>.json` (this machine's are `data/cookies/local.json`), mode 0600.
Plugin backend containers never hold credentials. Details: [docs/PACKAGE.md](docs/PACKAGE.md) §5.

## Current limitations

- Linux has no Stream Desktop binary. Sources that need a logged-in browser can
  still run there, but only see guest-visible content and may not report that
  limitation as an error.
- Native desktop control is available on Windows. macOS supports the browser
  pairing portion only; it does not control arbitrary desktop windows.
- The recipe-authoring loop is not yet end-to-end: recording, reviewing, and
  publishing a robust recipe still needs manual development work.
- Action recipes protect their steps with drift checks, but a changed UI can
  still leave an action partly completed; retrying without checking the target
  can repeat a side effect.
- Upgrading a very old local data store may require manual recovery rather than
  an automatic migration.
- Built-in packages that require a managed container are installed with the
  main release and cannot currently be added later with `stream add`.

## From source

For changing the code or authoring RSSHub routes. Needs Node 20+ and pnpm 10+.

```bash
git clone <this-repo-url> stream && cd stream
pnpm install
cp config.example.yaml config.yaml           # edit paths
pnpm test && pnpm typecheck
pnpm dev                                     # backend on :8900
curl -s http://127.0.0.1:8900/api/health     # {"ok":true} when up
```

Plugin backends (pansou, AList, Douyin, …) are optional containers, started separately with
`pnpm plugins compose > docker-compose.yml && docker compose up -d`. Prerequisites in full, the
optional RSSHub clone, upgrading an old data store, logs, and the self-hosted all-in-one container
form: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Contribution workflow:
[CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

| Document | What it answers |
|---|---|
| [docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md) | Target headless data-middleware positioning, L1–L5 design, comparison with Horizon / WorldMonitor / TrendRadar / RSSHub / Graphiti, and roadmap |
| [cli/README.md](cli/README.md) | The full user guide: install, first stream, capabilities, connecting an agent |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The model (Channel / Stream / Source / Plugin / Provider), configuration layers, scheduling, serving, ad filtering, where things live in the code |
| [docs/PACKAGE.md](docs/PACKAGE.md) | Adding a source or a plugin: manifest, recipe, code, container, and credential slots |
| [docs/API.md](docs/API.md) | HTTP API: streams, channels, conversions, packages, access control |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Running from source, day-to-day ops, release shapes |
| [docs/GATEWAY.md](docs/GATEWAY.md) | Plugin gateway and port rules |
| [docs/AGENT-TOOLING.md](docs/AGENT-TOOLING.md) | Adding tools for chat agents and verifying they are really used |
| [docs/changes/stream-m1b-headless-omni.md](docs/changes/stream-m1b-headless-omni.md) | M1-B headless de-shelling & omni-use migration report |

## Status

Dogfooding daily. Stream is licensed under the [Apache License 2.0](LICENSE).

## Embedding

The backend can run inside another process: `createRuntime()` +
`createStream()` from `src/engine/` give you a full instance per data
directory (HTTP surface optional), sharing one process-level RSSHub worker.
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) → "Using Stream as a library".

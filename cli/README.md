# Stream (`@streamapp/stream`)

**English** | [简体中文](https://github.com/JaggerH/stream/blob/main/cli/README.zh-CN.md)

**Stream — Headless AI Agent Data Middleware (L1–L5).**

Stream ingests public feeds and login-gated sources, extracts and cleans content (`AEB 181 F1 0.9517`,
`34.1ms` median), and persists structured knowledge inside a single zero-dependency SQLite database
(`knowledge.db`) — bi-temporal belief graph + custom JSON Schema tables + guarded L4 anti-bubble
(`Community Notes Precision 1.00`) + L5 Bayesian source reputation — exposed over MCP (`/api/mcp/v1`),
HTTP CaaS API (`/api/v1/*`), signed webhooks, and the unified `stream` CLI.

- **L0 Device Execution**: [`any-use`](https://github.com/JaggerH/any-use) (browser / desktop / Android / iOS hands for login-gated capture)
- **L1–L5 Data Middleware**: `Stream` (this package — pure headless, zero consumer Web UI)
- **L6 Consumer Agents**: `StreamLine`, Orca Bots, Claude Code, Codex, Cursor, or any shell agent

---

## Install & quick start

Requires **Node 20+** (`node -v`). No external graph database (no Neo4j), no compiler required.

```bash
npm i -g @streamapp/stream
stream init --preset ai-investing        # scaffolds config.yaml, 0600 api-token, starter-pack.json & MCP snippets
stream serve                             # starts headless HTTP (/api/v1/*) & MCP (/api/mcp/v1) on :8900
stream doctor                            # checks Node 20+, /api/health, knowledge.db, api-token & any-use relay
```

Or with Docker Compose (from the [repository](https://github.com/JaggerH/stream)):

```bash
export STREAM_API_TOKEN="$(openssl rand -hex 32)"
docker compose up -d
```

**Already using Claude Code / Codex?** Paste this prompt to let your agent set up Stream:

```text
Install Stream with `npm i -g @streamapp/stream`, run `stream init --preset ai-investing`, start it
with `stream serve`, verify `stream doctor` passes (`/api/health` returns ok:true and
browserBackend:"any-use"), connect MCP via
`claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1` (or `stream mcp` over stdio),
and run `stream skills install`.
```

---

## CLI reference

```text
stream init [--preset ai-investing|osint-core|security-bounty] [--dir <path>] [--force]
stream serve [--port <n>] [--host <addr>] [--data <dir>]
stream mcp [--profile middleware|legacy]
stream import <horizon|opml|substack|osint> [fileOrSlug] [--apply] [--url <baseUrl>] [--token <tok>] [--json]
stream read <url> [--format markdown|json]
stream query <graph|records> [options] [--url <baseUrl>] [--token <tok>] [--json]
stream doctor [--url <baseUrl>] [--token <tok>] [--json]
stream skills install [--url <baseUrl>] [--token <tok>] [--hosts claude-code,codex] [--json]
stream add <pkg>[@<ver>] [--restart|--no-restart]
stream remove <pkg> [--restart|--no-restart]
stream update [<pkg>…] [--yes] [--restart|--no-restart]
stream restart [--force]
stream recipe run <id> [--param k=v]… [--yes] [--json]
stream recipe contribute <id> [--step <label> | --area <name>]
stream cdp-bind --server <url> --state <file> [--cdp <url>]
```

- Bare `stream` is an alias for `stream serve`.
- All writable state lives under `--data` (default `~/.stream`: `config.yaml`, `api-token`, `knowledge.db`, `data/items.db`, `recipes/`, `skills/`). Delete it to reset; uninstall with `npm rm -g @streamapp/stream`.

---

## Step-by-step verification

Check every stage by side effect rather than assuming success:

### 1. Initialize & verify daemon health

```bash
stream init --preset ai-investing
stream serve
stream doctor
```

Manual check:

```bash
curl -s 127.0.0.1:8900/api/health
# → {"ok":true,...,"browserBackend":"any-use"}
```

### 2. Configure `any-use` relay (only needed for login-gated / JS sites)

Public feeds and `stream read <url>` work out of the box without any browser relay. For login-gated
sites (X.com, Xiaohongshu, Douyin, WeChat, Vulbox), configure an [`any-use`](https://github.com/JaggerH/any-use) relay so
Stream can replay Harvest Recipes through your own browser session (Stream ships no browser and
stores no passwords):

```bash
export ANY_USE_RELAYS='{"default":{"url":"http://127.0.0.1:8766","token":"<relay-token>"}}'
# Or save the same JSON map to ~/.config/any-use/relays.json
# (legacy OMNI_USE_* env vars and ~/.config/omni-use/relays.json are also supported as fallback)
stream doctor
```

### 3. Import sources or subscribe to a scheduled stream

Import from Horizon, OPML, Substack, or built-in OSINT presets (offline dry-run by default; add
`--apply` to send to `POST /api/v1/sources/import`):

```bash
stream import horizon ./horizon-config.json --apply
stream import opml ./feeds.opml --apply
stream import substack stratechery --apply
stream import osint --apply
```

When creating a scheduled stream directly via HTTP, **always include `channel_id`** in the creation
payload (a stream without `channel_id` runs only for the current session and is not reloaded after
restart):

```bash
curl -s -X POST 127.0.0.1:8900/api/streams -H 'content-type: application/json' -d '{
  "id": "my-feed",
  "label": "My Feed",
  "strategy": "fanout",
  "cadence_seconds": 3600,
  "options": {},
  "channel_id": "default-timeline",
  "members": [{ "plugin": "rsshub", "source": "<source-id>", "params": {} }]
}'
curl -s -X POST 127.0.0.1:8900/api/streams/my-feed/refresh   # → {"fetched":...,"written":...}
```

### 4. Read URLs & query structured knowledge from the shell

```bash
# 1-line article extraction (Readability + boilerplate-guard)
stream read https://example.com/article --format markdown

# Query Mode A bi-temporal belief graph (GET /api/v1/graph/beliefs)
stream query graph --entity nvidia --as-of 2026-06-01T00:00:00Z --format markdown

# Query Mode B custom JSON Schema records (GET /api/v1/schemas/:id/records)
stream query records --schema ai_investing_signal --since 2026-06-01T00:00:00Z --json
```

### 5. Connect MCP & install agent skills

**HTTP MCP (recommended when `stream serve` is running):**

```bash
claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1
```

**Stdio MCP shim (auto-starts backend when offline):**

```bash
claude mcp add stream -- stream mcp                   # default middleware profile (/api/mcp/v1, 404 → /api/mcp)
claude mcp add stream -- stream mcp --profile legacy  # explicit legacy profile (/api/mcp)
```

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.stream]
command = "stream"
args = ["mcp"]
```

**Install skills into Claude Code (`~/.claude/skills/`) & Codex (`~/.agents/skills/`):**

```bash
stream skills install
curl -s 127.0.0.1:8900/api/skills   # verifies hosts[].landings[].mode
```

### 6. Run action recipes & manage capability packages

```bash
stream add @streamapp/netdisk
stream update --yes --restart
stream recipe run <recipe-id> --param key=value        # dry-run preview (exit 2)
stream recipe run <recipe-id> --param key=value --yes  # execute with receipt
```

---

## Troubleshooting checks

| Question | Command | Expected green output |
|---|---|---|
| Full environment check | `stream doctor` | Exit 0 (`node_version`, `daemon_health`, `knowledge_db`, `api_token`, `any_use_relay`) |
| Is the daemon alive? | `curl -s 127.0.0.1:8900/api/health` | `{"ok":true,...,"browserBackend":"any-use"}` |
| Did a stream harvest items? | `curl -s -X POST 127.0.0.1:8900/api/streams/<id>/refresh` | `fetched > 0` and `written > 0` |
| Are conversions configured? | `curl -s 127.0.0.1:8900/api/conversion-kinds` | target `available` / `branches.*` is `true` |
| Are agent skills installed? | `curl -s 127.0.0.1:8900/api/skills` | `hosts[].landings[].mode` is `"link"` (or `"copy"`) |

Full repository & API docs: <https://github.com/JaggerH/stream>.

Apache-2.0 · All data stays on your machine.

---
name: stream-middleware
description: Operate Stream's L1–L5 Headless Data Middleware through its clean 12-tool MCP surface (/api/mcp/v1). Use for pure-Node article extraction, Horizon/OPML/Substack/OSINT source catalog imports, custom JSON Schema record storage with incremental since diffs, bi-temporal Graphiti-style knowledge graphs, signed one-way webhooks, and Bayesian L5 source reputation feedback. Escalate paywalled, logged-in, or JS-rendered pages to any-use.
---

# Stream — Headless Data Middleware Playbook

Clean, stateless **L1–L5 Headless Data Middleware** for AI agents: extract articles, import source catalogs, persist structured records under custom JSON Schemas, maintain a bi-temporal knowledge graph, deliver signed one-way webhooks, and close the L5 reputation loop — all through **12 split read/write `snake_case` MCP tools**.

## When to use `stream` vs `any-use`

| Layer | Tool | Use when |
| --- | --- | --- |
| **L1–L5 Data Middleware** | **`stream`** (`/api/mcp/v1`) | Public article extraction (`stream_read_url`), importing Horizon/OPML/Substack/OSINT catalogs, validating & querying structured JSON Schema records (with `since` incremental diffs), bi-temporal belief graph (`valid_from`/`valid_to` + `recorded_at`), HMAC-SHA256 one-way webhooks, and anonymized L5 source reputation. |
| **L0 4-Surface Execution** | **[`any-use`](https://github.com/JaggerH/any-use)** | Paywalled, login-gated, JS-only SPA, anti-bot, or interactive GUI pages across Browser, Desktop, Android, and iOS. Whenever `stream_read_url` declines a URL with an `any-use` hint, switch to `any-use` immediately instead of retrying. |

## Quick setup

- **Streamable HTTP (recommended):**
  - Endpoint: `http://127.0.0.1:8900/api/mcp/v1` (alias: `http://127.0.0.1:8900/api/mcp?profile=middleware`)
  - Remote / LAN access: pass `Authorization: Bearer $STREAM_API_TOKEN` (loopback is tokenless; non-loopback requires `STREAM_API_TOKEN`).
- **Stdio MCP:**
  ```bash
  stream mcp --profile middleware
  ```
- **Install this skill:**
  ```bash
  npx skills add JaggerH/stream
  # or from a local Stream install:
  stream install-skills
  ```

## MCP tools (exactly 12, strict `snake_case`)

### Read-Only Tools (6) — `readOnlyHint: true, destructiveHint: false`

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `stream_read_url` | M1 Readability + boilerplate-guarded article extraction. Returns `{ url, title, text, chars, truncated, published_at }` or `{ url, error, hint }` pointing to `any-use`. | `url`, `max_chars?` |
| `stream_list_schemas` | List all registered custom JSON Schemas in L3 storage. | *(none)* |
| `stream_query_records` | Query structured schema records with `where` operators (`eq`, `neq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `in`, `nin`), sorting, history, and `since` incremental diff. | `schema_id`, `where?`, `sort_by?`, `sort_dir?`, `since?`, `limit?`, `offset?`, `include_history?` |
| `stream_query_graph` | Query the bi-temporal belief graph with event-time (`as_of_valid_at`) and ingestion-time (`as_of_recorded_at`) travel. `format:"markdown"` returns clean ID-free prompt context. | `namespace?`, `entity_id?`, `entity_query?`, `camp_tag?`, `as_of_valid_at?`, `as_of_recorded_at?`, `include_superseded?`, `include_archived?`, `include_retracted?`, `min_activation?`, `limit?`, `format?` |
| `stream_source_health` | Read L5 Bayesian Beta(α, β) source reputation, adaptive polling cadence, metabolism report, and 7–14d sandbox candidates. | `source_id?`, `status?`, `sandbox_stage?`, `top_n?` |
| `stream_list_webhooks` | List signed webhook subscriptions (secrets always masked) and optional delivery audit rows. | `subscription_id?`, `include_deliveries?`, `status?`, `limit?` |

### Write / Mutation Tools (6) — `readOnlyHint: false`

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `stream_import_sources` | Normalize Horizon `config.json`, OPML 1.0/2.0, Substack publication URL/slug/domain, or public OSINT presets into Stream source specs. | `format` (`horizon\|opml\|substack\|osint`), `content?`, `categories?`, `substack_options?` |
| `stream_register_schema` | Register or update a custom JSON Schema (idempotent on identical spec; bumps `version` on change). | `schema_id`, `name`, `description?`, `primary_key`, `dedup_key?`, `update_policy` (`upsert\|append\|versioned`), `json_schema` |
| `stream_write_records` | Validate and write/upsert/version structured records. Optional `dispatch_webhooks: true` pushes `records.changed`. | `schema_id`, `records`, `source_id?`, `signal_id?`, `observed_at?`, `dispatch_webhooks?` |
| `stream_mutate_graph` | `insert` a belief, atomically `supersede` an old belief in a single transaction, or `reinforce` an existing belief. | `action` (`insert\|supersede\|reinforce`), `id?`, `old_id?`, `namespace?`, `entity_id?`, `entity_name?`, `relation?`, `claim_text?`, `tier?`, `confidence?`, `valid_from?`, `valid_at?`, `verified_at?`, `signal_id?`, `boost_confidence?`, `camp_tag?`, `dispatch_webhooks?` |
| `stream_manage_webhook` | `create`, `update`, or `delete` a signed one-way webhook subscription (`stream.webhook.delivery.v1`). `create` returns the one-time raw `signing_secret`. | `action` (`create\|update\|delete`), `subscription_id?`, `name?`, `webhook_url?`, `signing_secret?`, `enabled?`, `filter?` |
| `stream_record_feedback` | Record strictly anonymized L5 quality feedback into Beta(α, β) reputation. | `source_id`, `signal_id?`, `action` (`engage\|save\|cite\|quick_skip\|false_positive`), `recorded_at?` |

## Recipes

### 1. Import source catalogs & extract clean article text

```json
// Import public OSINT macro feeds (or format: "horizon" | "opml" | "substack")
stream_import_sources({
  "format": "osint",
  "categories": ["macro"]
})

// Extract a public article via M1 Readability + boilerplate guard
stream_read_url({
  "url": "https://example.com/posts/q4-report"
})
// If response contains { "error": ..., "hint": "... any-use ..." }, switch to any-use.
```

### 2. Custom business schema + incremental `since` diff

```json
// Step 1: Register schema (upsert | append | versioned)
stream_register_schema({
  "schema_id": "vulbox_project",
  "name": "Vulbox Bounty Project",
  "primary_key": "project_id",
  "update_policy": "versioned",
  "json_schema": {
    "type": "object",
    "required": ["project_id", "name", "min_bounty", "status"],
    "properties": {
      "project_id": { "type": "string" },
      "name": { "type": "string" },
      "min_bounty": { "type": "number", "minimum": 0 },
      "status": { "type": "string", "enum": ["open", "paused", "closed"] }
    },
    "additionalProperties": false
  }
})

// Step 2: Write structured snapshots (optionally firing records.changed webhooks)
stream_write_records({
  "schema_id": "vulbox_project",
  "source_id": "src:vulbox",
  "dispatch_webhooks": true,
  "records": [
    { "project_id": "vb-101", "name": "Acme Cloud", "min_bounty": 1500, "status": "open" }
  ]
})

// Step 3: Query open high-bounty rows or incremental changes since last watermark
stream_query_records({
  "schema_id": "vulbox_project",
  "where": { "status": "open", "min_bounty": { "gte": 1000 } },
  "sort_by": "min_bounty",
  "sort_dir": "desc",
  "since": "2026-12-22T00:00:00.000Z",
  "limit": 20
})
```

For price/catalog tracking (e.g. `product_snapshot`), use `update_policy: "versioned"` and pass `include_history: true` to inspect prior versions.

### 3. Bi-temporal knowledge graph (insert → supersede → time-travel)

```json
// Step 1: Check existing beliefs first to avoid duplicate claims
stream_query_graph({ "namespace": "markets", "entity_id": "org:acme" })

// Step 2: Insert initial belief
stream_mutate_graph({
  "action": "insert",
  "namespace": "markets",
  "entity_id": "org:acme",
  "entity_name": "Acme Corp",
  "relation": "pricing_tier",
  "claim_text": "Acme Pro costs $29/mo",
  "confidence": 0.85,
  "valid_from": "2026-01-01T00:00:00.000Z"
})

// Step 3: Fact changes — supersede atomically instead of overwriting
stream_mutate_graph({
  "action": "supersede",
  "old_id": "<belief_id_from_step_2>",
  "claim_text": "Acme Pro costs $39/mo",
  "confidence": 0.92,
  "valid_at": "2026-06-01T00:00:00.000Z"
})

// Step 4: Time-travel query ("what was true on March 1?") or ID-free Markdown injection
stream_query_graph({
  "namespace": "markets",
  "entity_id": "org:acme",
  "as_of_valid_at": "2026-03-01T00:00:00.000Z",
  "format": "markdown"
})
```

### 4. Signed one-way webhooks & anonymized L5 feedback

```json
// Subscribe consumer to schema changes (envelope: stream.webhook.delivery.v1)
// Deliveries include X-Stream-Signature: sha256=HMAC(secret, `${X-Stream-Timestamp}.${rawBody}`)
stream_manage_webhook({
  "action": "create",
  "name": "bounty-watcher",
  "webhook_url": "https://consumer.example/hooks/stream",
  "filter": {
    "schema_id": "vulbox_project",
    "event_types": ["records.changed"]
  }
})
// Save signing_secret from this response immediately; stream_list_webhooks masks it.

// Inspect delivery audit log
stream_list_webhooks({
  "subscription_id": "<subscription_id>",
  "include_deliveries": true,
  "limit": 20
})

// Close the L5 reputation loop (strictly anonymized — no user/account/device PII)
stream_record_feedback({
  "source_id": "src:vulbox",
  "signal_id": "sig:991",
  "action": "cite"
})

// Inspect Bayesian Beta(α, β) health, adaptive polling cadence, and metabolism report
stream_source_health({ "source_id": "src:vulbox" })
```

## Hard rules

- **Query before mutating:** call `stream_list_schemas` / `stream_query_graph` before registering schemas or inserting beliefs to prevent duplicates.
- **Never erase history:** when a belief changes, always call `stream_mutate_graph(action: "supersede")` with `old_id` and `valid_at` so bi-temporal time travel remains exact.
- **Inject ID-free context:** use `stream_query_graph(..., format: "markdown")` when injecting knowledge into downstream prompts so internal UUIDs and `entity_id` slugs never leak into model prose.
- **Respect `stream_read_url` declines:** never retry a declined paywall, login-wall, SPA, or anti-bot URL in a loop; hand it off to `any-use`.
- **Save webhook secrets once:** `stream_manage_webhook(action: "create")` is the only call that returns the raw `signing_secret`; verify every delivery with `X-Stream-Signature` and `X-Stream-Timestamp`.
- **Keep feedback strictly anonymized:** `stream_record_feedback` accepts only `source_id`, optional `signal_id`, `action`, and optional `recorded_at` — never attach user, account, or device identifiers.
